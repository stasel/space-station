import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  caddyErrorText,
  certErrorFrom,
  certFor,
  type OpenCertErrors,
  type StoredCert,
  storageName,
} from '#/caddy/certs.ts'
import { acmeIssuerKey, type RenderInput, renderCaddyConfig } from '#/caddy/render.ts'
import { tarFile } from '#/docker/archive.ts'

const base: RenderInput = {
  domains: [
    {
      id: 'd1',
      name: 'example.com',
      certMode: 'dns01',
      dnsProvider: { name: 'digitalocean', auth_token: 'dop_v1_secret' },
    },
    { id: 'd2', name: 'home.lan', certMode: 'internal', dnsProvider: null },
    { id: 'd3', name: 'plain.lan', certMode: 'http', dnsProvider: null },
  ],
  routes: [
    { hostname: 'panel.example.com', domainId: 'd1', upstream: 'panel:3000' },
    { hostname: 'shop.example.com', domainId: 'd1', upstream: 'shop-web-4:3000' },
    { hostname: 'www.example.com', domainId: 'd1', upstream: 'shop-web-4:3000' },
    { hostname: 'grafana.home.lan', domainId: 'd2', upstream: 'mon-grafana-2:3000' },
    { hostname: 'printer.plain.lan', domainId: 'd3', upstream: 'misc-cups-1:631' },
    { hostname: 'orphan.gone.com', domainId: 'd9', upstream: 'x-y-1:80' },
  ],
  acmeCa: null,
  publicHttpsPort: 443,
}

// biome-ignore lint/suspicious/noExplicitAny: walking the rendered JSON in assertions
type Json = Record<string, any>

describe('Caddy config', () => {
  const { config, certificateNames, warnings } = renderCaddyConfig(base)
  const apps = config.apps as Json

  it('keeps one wildcard certificate per TLS domain and no per-host certificates', () => {
    expect(certificateNames).toEqual(['*.example.com', '*.home.lan'])
    expect(apps.tls.certificates.automate).toEqual(['*.example.com', '*.home.lan'])
    expect(apps.http.servers.https.automatic_https).toEqual({ disable: true })
    expect(apps.http.servers.https.tls_connection_policies).toEqual([{}])
    expect(warnings).toEqual([])
  })

  it('uses the DNS provider with public resolvers for DNS-01, and the internal CA for internal domains', () => {
    const [acme, internal] = apps.tls.automation.policies as [Json, Json]
    expect(acme.subjects).toEqual(['*.example.com'])
    expect(acme.issuers[0]).toMatchObject({
      module: 'acme',
      challenges: { dns: { provider: { name: 'digitalocean', auth_token: 'dop_v1_secret' } } },
    })
    expect(acme.issuers[0].challenges.dns.resolvers.length).toBeGreaterThan(0)
    expect(acme.issuers[0].ca).toBeUndefined()
    // Let's Encrypt needs no contact address, and Space station no longer asks for one
    expect(acme.issuers[0].email).toBeUndefined()
    expect(internal).toEqual({ subjects: ['*.home.lan'], issuers: [{ module: 'internal' }] })
  })

  it('routes hostnames to upstreams, grouped, with a 404 catch-all last', () => {
    const routes = apps.http.servers.https.routes as Json[]
    const hosts = routes.map((r) => r.match?.[0].host ?? null)
    expect(hosts).toEqual([
      ['grafana.home.lan'],
      ['panel.example.com'],
      ['shop.example.com', 'www.example.com'],
      null,
    ])
    expect(routes[2]?.handle[0]).toMatchObject({
      handler: 'reverse_proxy',
      upstreams: [{ dial: 'shop-web-4:3000' }],
    })
    expect(routes.at(-1)?.handle[0]).toMatchObject({ handler: 'error', status_code: 404 })
    expect(JSON.stringify(config)).not.toContain('orphan.gone.com')
  })

  it('serves HTTP-only domains on :80 and redirects TLS domains to https', () => {
    const http = apps.http.servers.http as Json
    expect(http.listen).toEqual([':80'])
    expect(http.routes[0].match[0].host).toEqual(['printer.plain.lan'])
    const redirect = http.routes[1]
    expect(redirect.match[0].host).toEqual(['example.com', '*.example.com', 'home.lan', '*.home.lan'])
    expect(redirect.handle[0].headers.Location).toEqual(['https://{http.request.host}{http.request.uri}'])
    const dev = renderCaddyConfig({ ...base, publicHttpsPort: 8443 }).config.apps as Json
    expect(dev.http.servers.http.routes[1].handle[0].headers.Location).toEqual([
      'https://{http.request.host}:8443{http.request.uri}',
    ])
  })

  it('adds the bare domain certificate only when a route uses it', () => {
    const r = renderCaddyConfig({
      ...base,
      routes: [...base.routes, { hostname: 'example.com', domainId: 'd1', upstream: 'site-web-1:80' }],
    })
    expect(r.certificateNames).toEqual(['*.example.com', 'example.com', '*.home.lan'])
  })

  it("gives a nested domain's bare name a certificate only for its own routes", () => {
    const nested: RenderInput = {
      ...base,
      domains: [
        base.domains[0] as RenderInput['domains'][number],
        { id: 'd4', name: 'app.example.com', certMode: 'internal', dnsProvider: null },
      ],
      // the service 'app' of example.com: covered by the trusted *.example.com, not the nested domain's local CA
      routes: [{ hostname: 'app.example.com', domainId: 'd1', upstream: 'app-web-1:80' }],
    }
    const r = renderCaddyConfig(nested)
    const policies = (r.config.apps as Json).tls.automation.policies as Json[]
    expect(policies.map((p) => p.subjects)).toEqual([['*.app.example.com'], ['*.example.com']])
    expect(r.certificateNames).toEqual(['*.app.example.com', '*.example.com'])

    // a route of the nested domain itself on its bare name does
    const own = renderCaddyConfig({
      ...nested,
      routes: [{ hostname: 'app.example.com', domainId: 'd4', upstream: 'app-web-1:80' }],
    })
    const ownPolicies = (own.config.apps as Json).tls.automation.policies as Json[]
    expect(ownPolicies[0]).toEqual({
      subjects: ['*.app.example.com', 'app.example.com'],
      issuers: [{ module: 'internal' }],
    })
    expect(own.certificateNames).toEqual(['*.app.example.com', 'app.example.com', '*.example.com'])
  })

  it('tells every upstream the client address in X-Real-IP', () => {
    const routes = apps.http.servers.https.routes as Json[]
    for (const r of routes.slice(0, -1))
      expect(r.handle[0].headers).toEqual({
        request: { set: { 'X-Real-IP': ['{http.request.remote.host}'] } },
      })
  })

  it('dials an HTTPS upstream over TLS without verifying it, apart from plain routes to the same address', () => {
    const r = renderCaddyConfig({
      ...base,
      routes: [
        { hostname: 'unifi.example.com', domainId: 'd1', upstream: '10.0.1.20:8443', upstreamTls: true },
        { hostname: 'plain.example.com', domainId: 'd1', upstream: '10.0.1.20:8443' },
      ],
    })
    const routes = (r.config.apps as Json).http.servers.https.routes as Json[]
    const byHost = (h: string) => routes.find((x) => x.match?.[0].host.includes(h))?.handle[0]
    expect(byHost('unifi.example.com')).toMatchObject({
      upstreams: [{ dial: '10.0.1.20:8443' }],
      transport: { protocol: 'http', tls: { insecure_skip_verify: true } },
      // Caddy would send the upstream's address as Host, which fails the Origin check of a device's WebSockets
      headers: { request: { set: { Host: ['{http.request.hostport}'] } } },
    })
    expect(byHost('plain.example.com').transport).toBeUndefined()
    expect(byHost('plain.example.com').headers.request.set).not.toHaveProperty('Host')
    expect(routes).toHaveLength(3)
  })

  it('buffers request bodies and turns HTTP/3 off per hostname, apart from routes to the same upstream without', () => {
    const r = renderCaddyConfig({
      ...base,
      routes: [
        {
          hostname: 'speed.example.com',
          domainId: 'd1',
          upstream: 'net-speed-1:3000',
          bufferRequests: true,
          http3: false,
        },
        { hostname: 'speed2.example.com', domainId: 'd1', upstream: 'net-speed-1:3000' },
        { hostname: 'up.example.com', domainId: 'd1', upstream: 'net-speed-1:3000', bufferRequests: true },
        { hostname: 'speed.plain.lan', domainId: 'd3', upstream: 'net-speed-1:3000', http3: false },
      ],
    })
    const servers = (r.config.apps as Json).http.servers
    const routes = servers.https.routes as Json[]
    const byHost = (list: Json[], h: string) => list.find((x) => x.match?.[0].host.includes(h))?.handle
    // Alt-Svc: clear before the proxy, so error pages carry it too; the upstream's own would add to it
    expect(byHost(routes, 'speed.example.com')).toEqual([
      { handler: 'headers', response: { set: { 'Alt-Svc': ['clear'] } } },
      expect.objectContaining({
        handler: 'reverse_proxy',
        request_buffers: 64 * 1024 * 1024,
        headers: {
          request: { set: { 'X-Real-IP': ['{http.request.remote.host}'] } },
          response: { delete: ['Alt-Svc'] },
        },
      }),
    ])
    const [upload] = byHost(routes, 'up.example.com')
    expect(upload).toMatchObject({ handler: 'reverse_proxy', request_buffers: 64 * 1024 * 1024 })
    expect(upload.headers.response).toBeUndefined()
    const [plain] = byHost(routes, 'speed2.example.com')
    expect(plain.request_buffers).toBeUndefined()
    expect(routes).toHaveLength(4)
    // plain HTTP offers no HTTP/3, so there is nothing to clear
    const http = byHost(servers.http.routes as Json[], 'speed.plain.lan')
    expect(http).toHaveLength(1)
    expect(JSON.stringify(servers.http)).not.toContain('Alt-Svc')
  })

  it('keeps the first route for a hostname and warns about the rest', () => {
    const r = renderCaddyConfig({
      ...base,
      routes: [...base.routes, { hostname: 'SHOP.example.com', domainId: 'd1', upstream: 'other-app-1:80' }],
    })
    expect(r.warnings).toEqual(['shop.example.com is routed twice; other-app-1:80 was left out'])
    expect(JSON.stringify(r.config)).not.toContain('other-app-1')
  })

  it('skips DNS-01 domains whose key is missing, and honours a custom CA', () => {
    const domains = base.domains.map((d) => (d.id === 'd1' ? { ...d, dnsProvider: null } : d))
    const r = renderCaddyConfig({ ...base, domains })
    expect(r.certificateNames).toEqual(['*.home.lan'])
    expect(r.warnings[0]).toContain('example.com has no DNS API key')
    const staging = 'https://acme-staging-v02.api.letsencrypt.org/directory'
    const s = renderCaddyConfig({ ...base, acmeCa: staging }).config.apps as Json
    expect(s.tls.automation.policies[0].issuers[0].ca).toBe(staging)
  })

  it('needs no TLS app or https server without TLS domains', () => {
    const r = renderCaddyConfig({ ...base, domains: [base.domains[2] as RenderInput['domains'][number]] })
    const a = r.config.apps as Json
    expect(a.tls).toBeUndefined()
    expect(Object.keys(a.http.servers)).toEqual(['http'])
  })

  it('never echoes the request into error pages', () => {
    const body = (config.apps as Json).http.servers.https.errors.routes[0].handle[0].body as string
    expect(body).toContain('{http.error.status_code}')
    expect(body).not.toMatch(/\{http\.request\./)
    // braces other than placeholders would be read as placeholders by Caddy
    expect(body.replace(/\{http\.error\.status_(code|text)\}/g, '')).not.toMatch(/[{}]/)
  })

  it('is deterministic', () => {
    expect(JSON.stringify(renderCaddyConfig(base).config)).toBe(JSON.stringify(config))
  })
})

describe('certificate status', () => {
  it('derives certmagic storage names', () => {
    expect(storageName('*.Example.com')).toBe('wildcard_.example.com')
    expect(storageName(' a+b c/d..e ')).toBe('a_plus_b_cde')
    expect(acmeIssuerKey(null)).toBe('acme-v02.api.letsencrypt.org-directory')
    expect(acmeIssuerKey('https://acme-staging-v02.api.letsencrypt.org/directory')).toBe(
      'acme-staging-v02.api.letsencrypt.org-directory',
    )
    // the folder Caddy really uses: ':' made safe, a written :443 kept, everything lowercased
    expect(acmeIssuerKey('https://ca.internal:9000/acme/acme/directory')).toBe(
      'ca.internal-9000-acme-acme-directory',
    )
    expect(acmeIssuerKey('https://x.example:443/directory')).toBe('x.example-443-directory')
    expect(acmeIssuerKey('https://acme.zerossl.com/v2/DV90')).toBe('acme.zerossl.com-v2-dv90')
    expect(acmeIssuerKey('https://CA.Example/dir/?x=1')).toBe('ca.example-dir')
    expect(acmeIssuerKey('https://ca.example')).toBe('ca.example')
  })

  it('picks the newest certificate of the right issuer', () => {
    const cert = (issuerKey: string, names: string[], notAfter: number): StoredCert => ({
      path: '',
      issuerKey,
      names,
      notAfter,
      issuer: '',
    })
    const certs = [
      cert('local', ['*.example.com'], 9e12),
      cert('acme-v02.api.letsencrypt.org-directory', ['*.example.com'], 1e12),
      cert('acme-v02.api.letsencrypt.org-directory', ['*.example.com'], 2e12),
      cert('acme-v02.api.letsencrypt.org-directory', ['shop.example.com'], 3e12),
    ]
    expect(certFor(certs, '*.example.com', 'acme-v02.api.letsencrypt.org-directory')?.notAfter).toBe(2e12)
    expect(certFor(certs, '*.example.com', 'local')?.notAfter).toBe(9e12)
    expect(certFor(certs, '*.other.com', 'local')).toBeNull()
    // the bare name is a certificate of its own: the wildcard does not cover it
    expect(certFor(certs, 'example.com', 'local')).toBeNull()
    expect(certFor([...certs, cert('local', ['example.com'], 5e12)], 'Example.com', 'local')?.notAfter).toBe(
      5e12,
    )
  })

  it('finds the last unresolved obtain error in Caddy logs', () => {
    const line = (o: object) => JSON.stringify({ ts: 1_700_000_000.5, ...o })
    const fail = line({
      level: 'error',
      logger: 'tls.obtain',
      msg: 'could not get certificate from issuer',
      identifier: '*.example.com',
      error: 'presenting for challenge: 401 Unable to authenticate you',
    })
    const retry = line({
      level: 'error',
      logger: 'tls.obtain',
      msg: 'will retry',
      error: '[*.example.com] Obtain: solving challenges: timed out',
    })
    const ok = line({
      level: 'info',
      logger: 'tls.obtain',
      msg: 'certificate obtained successfully',
      identifier: '*.example.com',
    })
    const other = line({ level: 'error', logger: 'tls.obtain', msg: 'nope', identifier: '*.other.com' })
    const names = ['*.example.com', 'example.com']
    expect(certErrorFrom(['plain text', fail, other], names)).toEqual({
      at: 1_700_000_000_500,
      message:
        'could not get certificate from issuer: presenting for challenge: 401 Unable to authenticate you',
    })
    expect(certErrorFrom([fail, retry], names)?.message).toContain('timed out')
    expect(certErrorFrom([fail, ok], names)).toBeNull()
    expect(certErrorFrom([other], names)).toBeNull()
  })

  it('treats a renewal like an issue: its failure counts until a later success', () => {
    const line = (ts: number, o: object) => JSON.stringify({ ts, ...o })
    const failed = line(1_700_000_100, {
      level: 'error',
      logger: 'tls.renew',
      msg: 'could not get certificate from issuer',
      identifier: '*.example.com',
      error: 'presenting for challenge: 401 Unable to authenticate you',
    })
    const retry = line(1_700_000_101, {
      level: 'error',
      logger: 'tls.renew',
      msg: 'will retry',
      error: '[*.example.com] Renew: presenting for challenge: 401 Unable to authenticate you',
    })
    const renewed = line(1_700_000_200, {
      level: 'info',
      logger: 'tls.renew',
      msg: 'certificate renewed successfully',
      identifier: '*.example.com',
    })
    expect(certErrorFrom([failed, retry], ['*.example.com'])?.message).toBe(
      'will retry: [*.example.com] Renew: presenting for challenge: 401 Unable to authenticate you',
    )
    expect(certErrorFrom([failed, retry, renewed], ['*.example.com'])).toBeNull()
  })

  it('ignores errors logged before the cutoff, and those of names not asked for', () => {
    const at = (ts: number, name: string) =>
      JSON.stringify({
        ts,
        level: 'error',
        logger: 'tls.obtain',
        msg: 'could not get certificate from issuer',
        identifier: name,
        error: `failed at ${ts}`,
      })
    // key A failed; the domain switched to key B at 1_700_000_050 (ms below), whose attempt has not ended yet
    const keyA = at(1_700_000_000, '*.example.com')
    const since = 1_700_000_050_000
    expect(certErrorFrom([keyA], ['*.example.com'], since)).toBeNull()
    expect(certErrorFrom([keyA, at(1_700_000_060, '*.example.com')], ['*.example.com'], since)).toEqual({
      at: 1_700_000_060_000,
      message: 'could not get certificate from issuer: failed at 1700000060',
    })
    // the bare name counts only when asked for, and a success of the wildcard does not clear it
    const bare = at(1_700_000_070, 'example.com')
    const wildcardOk = JSON.stringify({
      ts: 1_700_000_080,
      level: 'info',
      logger: 'tls.obtain',
      msg: 'certificate obtained successfully',
      identifier: '*.example.com',
    })
    expect(certErrorFrom([bare, wildcardOk], ['*.example.com'])).toBeNull()
    expect(certErrorFrom([bare, wildcardOk], ['*.example.com', 'example.com'])?.message).toBe(
      'could not get certificate from issuer: failed at 1700000070',
    )
  })

  it('carries errors over to the next read of the log, for the names still asked for', () => {
    const line = (ts: number, name: string, o: object) =>
      JSON.stringify({ ts, logger: 'tls.obtain', identifier: name, ...o })
    const failed = (ts: number, name: string) =>
      line(ts, name, { level: 'error', msg: 'could not get certificate from issuer', error: `at ${ts}` })
    const ok = (ts: number, name: string) =>
      line(ts, name, { level: 'info', msg: 'certificate obtained successfully' })
    const names = ['*.example.com', 'example.com']
    const open: OpenCertErrors = new Map()
    certErrorFrom([failed(1, 'example.com'), failed(2, '*.example.com')], names, 0, open)
    // both lines are gone from the log by now
    expect(certErrorFrom([], names, 0, open)?.message).toContain('at 2')
    expect(certErrorFrom([ok(3, '*.example.com')], names, 0, open)?.message).toContain('at 1')
    expect(certErrorFrom([], ['*.example.com'], 0, open)).toBeNull()
    expect(certErrorFrom([], names, 0, open)).toBeNull()
  })

  it('pulls the useful line out of caddy validate output', () => {
    const out = [
      '{"level":"info","ts":1,"msg":"using config from file","file":"/config/space-station.next.json"}',
      'Error: loading http app module: provision http: server https: setting up route handlers: bad dial',
    ].join('\n')
    expect(caddyErrorText(out)).toBe(
      'loading http app module: provision http: server https: setting up route handlers: bad dial',
    )
    expect(caddyErrorText('{"level":"error","msg":"listen tcp :443","error":"address in use"}')).toBe(
      'listen tcp :443: address in use',
    )
  })

  it('parses a stored certificate', async (ctx) => {
    // a self-signed certificate made with the system openssl (OpenSSL or LibreSSL), when there is one
    const dir = mkdtempSync(join(tmpdir(), 'panel-cert-'))
    try {
      const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      writeFileSync(join(dir, 'key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }))
      try {
        execFileSync(
          'openssl',
          [
            'req',
            // LibreSSL and OpenSSL before 3.0 read a request from stdin without it
            '-new',
            '-x509',
            '-key',
            join(dir, 'key.pem'),
            '-out',
            join(dir, 'cert.pem'),
            '-days',
            '30',
            '-subj',
            '/CN=*.example.com',
            '-addext',
            'subjectAltName=DNS:*.example.com',
          ],
          { stdio: 'ignore' },
        )
      } catch (err) {
        // reported as skipped, not passed, so a broken command can't hide a regression
        ctx.skip(`openssl could not make a certificate: ${(err as Error).message}`)
      }
      const pem = readFileSync(join(dir, 'cert.pem'), 'utf8')
      const { parseStoredCert } = await import('#/caddy/certs.ts')
      const c = parseStoredCert(
        '/data/caddy/certificates/local/wildcard_.example.com/wildcard_.example.com.crt',
        pem,
      )
      expect(c?.issuerKey).toBe('local')
      expect(c?.names).toEqual(['*.example.com'])
      expect(c?.notAfter).toBe(new X509Certificate(pem).validToDate.getTime())
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('tar for putArchive', () => {
  it('is readable by tar, mode included', () => {
    const content = '{"apps":{}}\n'.repeat(100)
    const archive = tarFile('space-station.json', content, 0o600)
    expect(archive.length % 512).toBe(0)
    const dir = mkdtempSync(join(tmpdir(), 'panel-tar-'))
    try {
      writeFileSync(join(dir, 'a.tar'), archive)
      expect(
        execFileSync('tar', ['-xOf', join(dir, 'a.tar'), 'space-station.json'], { encoding: 'utf8' }),
      ).toBe(content)
      expect(execFileSync('tar', ['-tvf', join(dir, 'a.tar')], { encoding: 'utf8' })).toMatch(/^-rw-------/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses paths', () => {
    expect(() => tarFile('../etc/passwd', 'x')).toThrow()
  })
})
