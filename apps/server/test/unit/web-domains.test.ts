import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type HttpRoute, type ServiceSpec } from '@space-station/shared'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { dnsProvider, uncoveredDomains } from '#/dns/providers.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// the LAN DNS: does not answer until the test lets it
const lanDns = vi.hoisted(() => ({ waiting: [] as (() => void)[] }))
vi.mock('node:dns/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:dns/promises')>()
  const ask = () =>
    new Promise<string[]>((resolve) => {
      lanDns.waiting.push(() => resolve(['10.0.0.5']))
    })
  return {
    ...mod,
    Resolver: class {
      resolve4 = ask
      resolve6 = ask
    },
  }
})

// DNS key tests (a write probe and a zone check), live routes and the HTTPS-only rule of Space station's own address,
// against a throwaway database and a fake provider API in place of fetch. No network, no Docker.

const dir = mkdtempSync(join(tmpdir(), 'panel-web-domains-'))
const quiet = {
  info() {},
  warn() {},
  debug() {},
  trace() {},
  fatal() {},
  error() {},
  child() {
    return quiet
  },
}
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
const db = new Db(join(dir, 'space-station.db'))
const box = new SecretBox(randomBytes(32))
const caddy = { apply: vi.fn(async () => {}) }
const app = {
  cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443, allowedHosts: [] },
  log: quiet,
  db,
  box,
  bus: { change() {} },
  settings: new Settings(db),
  docker: { conn: null },
  allowedHosts: new Set<string>(),
  instanceId: 'web-domains',
  caddy,
} as unknown as App
const api = appRouter.createCaller({
  app,
  user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
  token: 't',
  ip: '127.0.0.1',
  userAgent: 'test',
  secure: false,
  reply: {} as never,
})

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A provider account behind a token: its zones, and whether the token may create and delete records. */
interface Account {
  zones: string[]
  create?: boolean
  remove?: boolean
}

interface Call {
  method: string
  url: string
  body: unknown
  aborted: boolean
}

let calls: Call[]
let accounts: Record<string, Account>
/**
 * Runs when a record is created, before the answer (e.g. to cancel the request). A request whose signal is aborted by
 * then loses the answer, as with a real fetch, although the record exists.
 */
let onCreate: () => void

const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status })

/** Just enough of the DigitalOcean and Cloudflare APIs. */
async function fakeFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input))
  const method = init.method ?? 'GET'
  const body = init.body ? JSON.parse(String(init.body)) : undefined
  calls.push({ method, url: url.toString(), body, aborted: !!init.signal?.aborted })
  const token = new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? ''
  const acct = accounts[token]
  if (url.host === 'api.digitalocean.com') {
    if (!acct) return json(401, { id: 'unauthorized', message: 'Unable to authenticate you' })
    if (method === 'GET' && url.pathname === '/v2/domains') {
      const per = Number(url.searchParams.get('per_page'))
      return json(200, {
        domains: acct.zones.slice(0, per).map((name) => ({ name })),
        meta: { total: acct.zones.length },
      })
    }
    if (method === 'POST') {
      if (!acct.create) return json(403, { id: 'forbidden', message: 'You do not have access' })
      onCreate()
      init.signal?.throwIfAborted()
      return json(201, { domain_record: { id: 4242, type: 'TXT', name: body.name } })
    }
    if (method === 'DELETE') return acct.remove ? json(204) : json(403, { id: 'forbidden', message: 'No' })
  }
  if (url.host === 'api.cloudflare.com') {
    if (!acct) return json(401, { success: false, errors: [{ code: 1000, message: 'Invalid API Token' }] })
    if (url.pathname === '/client/v4/user/tokens/verify')
      return json(200, { success: true, result: { status: 'active' } })
    if (method === 'GET' && url.pathname === '/client/v4/zones')
      return json(200, {
        success: true,
        result: acct.zones.map((name, i) => ({ id: `zone${i}`, name })),
        result_info: { total_count: acct.zones.length, total_pages: 1 },
      })
    const denied = json(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] })
    if (method === 'POST') {
      if (!acct.create) return denied
      onCreate()
      init.signal?.throwIfAborted()
      return json(200, { success: true, result: { id: 'rec1' } })
    }
    if (method === 'DELETE')
      return acct.remove ? json(200, { success: true, result: { id: 'rec1' } }) : denied
  }
  return json(404, { message: 'not faked' })
}

beforeEach(() => {
  calls = []
  accounts = {}
  onCreate = () => {}
  caddy.apply.mockClear()
  vi.stubGlobal('fetch', fakeFetch)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const writes = () => calls.filter((c) => c.method !== 'GET')

describe('DNS key test (write probe)', () => {
  it('fails a DigitalOcean token that can read domains but not create records', async () => {
    accounts['do-read-only-token'] = { zones: ['example.com'] }
    const r = await dnsProvider('digitalocean').test('do-read-only-token')
    expect(r.ok).toBe(false)
    expect(r.message).toContain('can read example.com but cannot create DNS records in it (403)')
    expect(writes().map((c) => c.method)).toEqual(['POST'])
  })

  it('passes a DigitalOcean token that creates and deletes a test record, and deletes the one it made', async () => {
    accounts['do-full-token'] = { zones: ['example.com'], create: true, remove: true }
    const r = await dnsProvider('digitalocean').test('do-full-token')
    expect(r).toEqual({
      ok: true,
      message: 'Token works; 1 domain in the account, records writable in example.com',
    })
    const [create, remove] = writes()
    expect(create?.url).toBe('https://api.digitalocean.com/v2/domains/example.com/records')
    expect(create?.body).toMatchObject({
      type: 'TXT',
      name: expect.stringMatching(/^_space-station-key-test-[0-9a-f]{8}$/),
    })
    expect(remove?.method).toBe('DELETE')
    expect(remove?.url).toBe('https://api.digitalocean.com/v2/domains/example.com/records/4242')
  })

  it('fails a token that can create records but not delete them, naming the record left behind', async () => {
    accounts['do-no-delete-token'] = { zones: ['example.com'], create: true }
    const r = await dnsProvider('digitalocean').test('do-no-delete-token')
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(
      /cannot delete them \(403\).*_space-station-key-test-[0-9a-f]{8}\.example\.com by hand/,
    )
  })

  it('still deletes the test record when the request is cancelled while it is being created', async () => {
    accounts['do-full-token'] = { zones: ['example.com'], create: true, remove: true }
    const ac = new AbortController()
    onCreate = () => ac.abort()
    await dnsProvider('digitalocean').test('do-full-token', ac.signal)
    const remove = writes().find((c) => c.method === 'DELETE')
    expect(remove?.url).toBe('https://api.digitalocean.com/v2/domains/example.com/records/4242')
    expect(remove?.aborted).toBe(false)
  })

  it('creates no test record when the request was cancelled before', async () => {
    accounts['cf-full-token'] = { zones: ['example.com'], create: true, remove: true }
    const ac = new AbortController()
    const real = fakeFetch
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const res = await real(input, init)
      // cancelled once the zones are listed, before the probe
      if (String(input).includes('/zones?')) ac.abort()
      return res
    })
    const r = await dnsProvider('cloudflare').test('cf-full-token', ac.signal)
    expect(r.ok).toBe(false)
    expect(writes()).toEqual([])
  })

  it('fails when the answer stops half way, instead of reading it as an account without domains', async () => {
    const stalled =
      (path: string, base: typeof fakeFetch) => async (input: string | URL, init?: RequestInit) => {
        if (!String(input).includes(path)) return base(input, init)
        // the headers came, and the request ends (its time is up, or the dialog closed) before the body does
        return new Response(
          new ReadableStream({
            pull(c) {
              ac.abort(new DOMException('The operation timed out', 'TimeoutError'))
              c.error(init?.signal?.reason)
            },
          }),
          { status: 200 },
        )
      }
    accounts['cf-full-token'] = { zones: ['example.com'], create: true, remove: true }
    let ac = new AbortController()
    for (const [provider, path] of [
      ['digitalocean', '/v2/domains'],
      ['cloudflare', '/zones?'],
    ] as const) {
      vi.stubGlobal('fetch', stalled(path, fakeFetch))
      ac = new AbortController()
      expect(await dnsProvider(provider).test('cf-full-token', ac.signal)).toEqual({
        ok: false,
        message: 'Could not reach the provider: timed out',
      })
      ac = new AbortController()
      await expect(dnsProvider(provider).listZones('cf-full-token', ac.signal)).rejects.toThrow('timed out')
    }
    expect(writes()).toEqual([])
  })

  it('fails when a 200 is no JSON, such as the page of a captive portal', async () => {
    accounts['cf-full-token'] = { zones: ['example.com'] }
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) =>
      String(input).includes('/verify')
        ? fakeFetch(input, init)
        : new Response('<html>Sign in to the network</html>', { status: 200 }),
    )
    for (const [provider, name] of [
      ['digitalocean', 'DigitalOcean'],
      ['cloudflare', 'Cloudflare'],
    ] as const) {
      const message = `${name} answered without a readable body`
      expect(await dnsProvider(provider).test('cf-full-token')).toEqual({ ok: false, message })
      await expect(dnsProvider(provider).listZones('cf-full-token')).rejects.toThrow(message)
    }
  })

  it('says writing is unchecked when the account has no domain', async () => {
    accounts['do-empty-token'] = { zones: [], create: true, remove: true }
    const r = await dnsProvider('digitalocean').test('do-empty-token')
    expect(r.ok).toBe(true)
    expect(r.message).toContain('writing records is checked once it has one')
    expect(writes()).toEqual([])
  })

  it('fails a Cloudflare token with Zone:Read but no DNS:Edit', async () => {
    accounts['cf-zone-read-token'] = { zones: ['example.com'] }
    const r = await dnsProvider('cloudflare').test('cf-zone-read-token')
    expect(r.ok).toBe(false)
    expect(r.message).toContain('cannot create DNS records in it (403). Add Zone → DNS → Edit')
  })

  it('passes a Cloudflare token that creates and deletes a test record', async () => {
    accounts['cf-full-token'] = { zones: ['example.com'], create: true, remove: true }
    const r = await dnsProvider('cloudflare').test('cf-full-token')
    expect(r).toEqual({ ok: true, message: 'Token works; 1 zone visible, records writable in example.com' })
    const [create, remove] = writes()
    expect(create?.url).toBe('https://api.cloudflare.com/client/v4/zones/zone0/dns_records')
    expect(create?.body).toMatchObject({
      type: 'TXT',
      name: expect.stringMatching(/^_space-station-key-test-.*\.example\.com$/),
    })
    expect(remove?.url).toBe('https://api.cloudflare.com/client/v4/zones/zone0/dns_records/rec1')
  })
})

describe('uncoveredDomains', () => {
  it('accepts a zone and names under it, nothing else', () => {
    expect(
      uncoveredDomains(
        ['example.com', 'other.org'],
        ['example.com', 'lab.example.com', 'EXAMPLE.COM.', 'notexample.com', 'x.org'],
      ),
    ).toEqual(['notexample.com', 'x.org'])
  })
})

let n = 0
const id = (prefix: string) => `${prefix}_wd_${String(++n).padStart(6, '0')}`

function addKey(provider: string, label: string, token: string): string {
  const keyId = id('key')
  db.run(
    `INSERT INTO dns_credentials (id, provider, label, token, last_test_at, last_test_ok, last_test_message, created_at, updated_at)
     VALUES (:id, :p, :l, :tok, 1, 1, 'Token works', 1, 1)`,
    { id: keyId, p: provider, l: label, tok: box.seal(token) },
  )
  return keyId
}

function addDomain(name: string, mode: 'dns01' | 'internal' | 'http', keyId: string | null = null): string {
  const domainId = id('dom')
  db.run(
    `INSERT INTO domains (id, name, credential_id, cert_mode, cert_status, created_at, updated_at)
     VALUES (:id, :n, :c, :m, 'issued', 1, 1)`,
    { id: domainId, n: name, c: keyId, m: mode },
  )
  return domainId
}

const keyRow = (keyId: string) =>
  db.get<{ token: string; last_test_ok: number; last_test_message: string }>(
    'SELECT token, last_test_ok, last_test_message FROM dns_credentials WHERE id = :id',
    { id: keyId },
  )

describe('DNS key coverage', () => {
  it('refuses to rotate to a token that cannot manage a domain using the key, and saves nothing', async () => {
    const keyId = addKey('digitalocean', 'Personal DO', 'old-token-personal')
    addDomain('rotate-a.com', 'dns01', keyId)
    accounts['other-team-token'] = { zones: ['other-team.org'], create: true, remove: true }
    await expect(
      api.domains.updateCredential({ id: keyId, label: 'Personal DO', token: 'other-team-token' }),
    ).rejects.toThrow(/The new token cannot manage rotate-a\.com/)
    expect(box.open(keyRow(keyId)?.token ?? '')).toBe('old-token-personal')
    expect(caddy.apply).not.toHaveBeenCalled()

    accounts['right-team-token'] = { zones: ['other-team.org', 'rotate-a.com'], create: true, remove: true }
    await api.domains.updateCredential({ id: keyId, label: 'Personal DO', token: 'right-team-token' })
    expect(box.open(keyRow(keyId)?.token ?? '')).toBe('right-team-token')
    expect(caddy.apply).toHaveBeenCalledTimes(1)
  })

  it('accepts a domain under one of the zones', async () => {
    const keyId = addKey('cloudflare', 'CF', 'old-token-cloudflare')
    addDomain('lab.under-zone.net', 'dns01', keyId)
    accounts['cf-zone-token'] = { zones: ['under-zone.net'], create: true, remove: true }
    await expect(
      api.domains.updateCredential({ id: keyId, label: 'CF', token: 'cf-zone-token' }),
    ).resolves.toEqual({ ok: true })
  })

  it('records a failed test naming the domains the stored token cannot manage', async () => {
    const keyId = addKey('digitalocean', 'Shared', 'stored-token-shared')
    addDomain('test-a.com', 'dns01', keyId)
    addDomain('test-b.com', 'dns01', keyId)
    accounts['stored-token-shared'] = { zones: ['test-a.com'], create: true, remove: true }
    const r = await api.domains.testCredential({ id: keyId })
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/^The token cannot manage test-b\.com/)
    expect(keyRow(keyId)).toMatchObject({ last_test_ok: 0, last_test_message: r.message })
  })

  it('a new token starts the certificate errors over; a new name does not', async () => {
    const keyId = addKey('digitalocean', 'Before', 'old-token-rename')
    const updatedAt = () =>
      db.get<{ label: string; updated_at: number }>(
        'SELECT label, updated_at FROM dns_credentials WHERE id = :id',
        { id: keyId },
      )
    await api.domains.updateCredential({ id: keyId, label: 'After' })
    expect(updatedAt()).toEqual({ label: 'After', updated_at: 1 })
    expect(caddy.apply).not.toHaveBeenCalled()

    accounts['new-token-rename'] = { zones: ['any.com'], create: true, remove: true }
    await api.domains.updateCredential({ id: keyId, label: 'After', token: 'new-token-rename' })
    expect(updatedAt()?.updated_at).toBeGreaterThan(1)
  })

  it('checks the key a domain is switched to, and only then', async () => {
    const keyA = addKey('digitalocean', 'A', 'token-switch-a')
    const keyB = addKey('digitalocean', 'B', 'token-switch-b')
    accounts['token-switch-a'] = { zones: ['switch.com'] }
    accounts['token-switch-b'] = { zones: ['elsewhere.com'] }
    const domainId = addDomain('switch.com', 'internal')
    await expect(api.domains.update({ id: domainId, certMode: 'dns01', credentialId: keyB })).rejects.toThrow(
      /The key B cannot manage switch\.com/,
    )
    expect(db.get('SELECT cert_mode FROM domains WHERE id = :id', { id: domainId })).toEqual({
      cert_mode: 'internal',
    })

    await api.domains.update({ id: domainId, certMode: 'dns01', credentialId: keyA })
    expect(db.get('SELECT cert_mode, credential_id FROM domains WHERE id = :id', { id: domainId })).toEqual({
      cert_mode: 'dns01',
      credential_id: keyA,
    })
    calls = []
    // the same key again: nothing to check, and nothing for the proxy to do
    db.run(
      `UPDATE domains SET cert_status = 'error', cert_error = '401 Unauthorized', updated_at = 5 WHERE id = :id`,
      { id: domainId },
    )
    caddy.apply.mockClear()
    await api.domains.update({ id: domainId, certMode: 'dns01', credentialId: keyA })
    expect(calls).toEqual([])
    expect(caddy.apply).not.toHaveBeenCalled()
    const status = () =>
      db.get('SELECT cert_status, cert_error, updated_at FROM domains WHERE id = :id', { id: domainId })
    expect(status()).toEqual({ cert_status: 'error', cert_error: '401 Unauthorized', updated_at: 5 })

    // a real change starts over; without a key, one that is passed along does not count as a change
    await api.domains.update({ id: domainId, certMode: 'internal', credentialId: null })
    expect(status()).toMatchObject({ cert_status: 'pending', cert_error: null })
    expect(caddy.apply).toHaveBeenCalledTimes(1)
    await api.domains.update({ id: domainId, certMode: 'internal', credentialId: keyA })
    expect(caddy.apply).toHaveBeenCalledTimes(1)
  })
})

describe('adding a domain', () => {
  it('sets up the proxy before the LAN DNS has answered', async () => {
    const changed = vi.spyOn(app.bus, 'change')
    try {
      const adding = api.domains.create({ name: 'slow-dns.com', certMode: 'internal', credentialId: null })
      await vi.waitFor(() => expect(lanDns.waiting.length).toBeGreaterThan(0))
      expect(caddy.apply).toHaveBeenCalledTimes(1)
      expect(changed).toHaveBeenCalledTimes(1)

      for (const answer of lanDns.waiting.splice(0)) answer()
      const { id: domainId } = await adding
      expect(changed).toHaveBeenCalledTimes(2)
      expect((await api.domains.list()).find((d) => d.id === domainId)?.dnsCheckOk).toBe(true)
    } finally {
      changed.mockRestore()
    }
  })
})

describe('live routes', () => {
  const port = (domainId: string, subdomain: string): HttpRoute => ({
    domainId,
    subdomain,
    containerPort: 80,
    bufferRequests: false,
    http3: true,
  })
  const spec = (routes: HttpRoute[]): ServiceSpec => ({
    ...defaultSpec({ type: 'image', image: 'nginx:alpine' }),
    routes,
  })

  /** A service whose applied spec moved its route, while its active deployment (with a container) has the old one. */
  function failedMove(
    projectSlug: string,
    live: ServiceSpec,
    applied: ServiceSpec,
    containerName: string | null,
  ) {
    const projectId = id('prj')
    const serviceId = id('svc')
    const deploymentId = id('dep')
    db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :s, :s, 1, 1)', {
      id: projectId,
      s: projectSlug,
    })
    db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, created_at, updated_at)
       VALUES (:id, :p, 'web', 'web', :spec, 1, 1)`,
      { id: serviceId, p: projectId, spec: storeSpec(box, applied) },
    )
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, container_name, created_at)
       VALUES (:id, :s, 3, 'active', 'apply', :spec, :c, 1)`,
      { id: deploymentId, s: serviceId, spec: storeSpec(box, live), c: containerName },
    )
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, created_at)
       VALUES (:id, :s, 4, 'failed', 'apply', :spec, 2)`,
      { id: id('dep'), s: serviceId, spec: storeSpec(box, applied) },
    )
    db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: deploymentId, s: serviceId })
    return serviceId
  }

  it('lists the running deployment’s route as live and refuses to delete its domain', async () => {
    const oldId = addDomain('old-shop.com', 'internal')
    const newId = addDomain('new-shop.com', 'internal')
    failedMove('shop', spec([port(oldId, 'shop')]), spec([port(newId, 'shop')]), 'shop-web-3')

    const list = await api.domains.list()
    expect(list.find((d) => d.id === oldId)?.routes).toMatchObject([
      { hostname: 'shop.old-shop.com', live: true, applied: false, staged: false, removing: true },
    ])
    expect(list.find((d) => d.id === newId)?.routes).toMatchObject([
      { hostname: 'shop.new-shop.com', live: false, applied: true, staged: false, removing: false },
    ])

    await expect(api.domains.delete({ id: oldId })).rejects.toThrow(
      /Still used by shop\/web\..*still serves shop\.old-shop\.com/,
    )
    await expect(api.domains.delete({ id: newId })).rejects.toThrow(/Still used by shop\/web/)
    expect(db.get('SELECT 1 AS x FROM domains WHERE id = :id', { id: oldId })).toEqual({ x: 1 })
    await expect(
      api.domains.setPanelRoute({ route: { domainId: oldId, subdomain: 'shop' } }),
    ).rejects.toThrow('shop.old-shop.com is used by shop/web')
    expect(caddy.apply).not.toHaveBeenCalled()
  })

  it('lists a service whose running deployment cannot be read by its settings, but lets nothing go it may serve', async () => {
    const oldId = addDomain('maybe-served.com', 'internal')
    const newId = addDomain('in-settings.com', 'internal')
    const serviceId = failedMove(
      'damaged',
      spec([port(oldId, 'shop')]),
      spec([port(newId, 'shop')]),
      'damaged-web-3',
    )
    db.run(`UPDATE deployments SET spec = '{broken' WHERE service_id = :s AND status = 'active'`, {
      s: serviceId,
    })
    try {
      const list = await api.domains.list()
      expect(list.find((d) => d.id === oldId)?.routes).toEqual([])
      expect(list.find((d) => d.id === newId)?.routes).toMatchObject([
        { hostname: 'shop.in-settings.com', live: false, applied: true },
      ])
      const refusal = 'The current deployment of damaged/web cannot be read'
      await expect(api.domains.delete({ id: oldId })).rejects.toThrow(refusal)
      await expect(
        api.domains.setPanelRoute({ route: { domainId: oldId, subdomain: 'shop' } }),
      ).rejects.toThrow(refusal)
      await expect(
        api.domains.createExternalRoute({ domainId: oldId, subdomain: 'shop', target: '10.0.1.5:80' }),
      ).rejects.toThrow(refusal)
      expect(caddy.apply).not.toHaveBeenCalled()
    } finally {
      db.run('DELETE FROM services WHERE id = :s', { s: serviceId })
    }
  })

  it('does not count a deployment that never got a container as live', async () => {
    const oldId = addDomain('never-ran.com', 'internal')
    const newId = addDomain('applied-only.com', 'internal')
    failedMove('nocontainer', spec([port(oldId, 'app')]), spec([port(newId, 'app')]), null)
    await expect(api.domains.delete({ id: oldId })).resolves.toEqual({ ok: true })
    expect(caddy.apply).toHaveBeenCalledTimes(1)
  })
})

describe("Space station's address", () => {
  const certMode = (domainId: string) =>
    db.get<{ cert_mode: string }>('SELECT cert_mode FROM domains WHERE id = :id', { id: domainId })?.cert_mode

  afterEach(() => {
    app.settings.set('panelRoute', null)
    app.allowedHosts.clear()
  })

  it('goes on an HTTPS domain, and refuses a plain HTTP one, saving nothing', async () => {
    const plain = addDomain('plain-lan.com', 'http')
    const local = addDomain('local-lan.com', 'internal')
    await expect(
      api.domains.setPanelRoute({ route: { domainId: plain, subdomain: 'station' } }),
    ).rejects.toThrow(/^plain-lan\.com is plain HTTP, and Space station's address needs HTTPS/)
    expect(app.settings.get('panelRoute')).toBeNull()
    expect(app.allowedHosts.has('station.plain-lan.com')).toBe(false)
    expect(caddy.apply).not.toHaveBeenCalled()

    await expect(
      api.domains.setPanelRoute({ route: { domainId: local, subdomain: 'station' } }),
    ).resolves.toEqual({ hostname: 'station.local-lan.com' })
    expect(app.settings.get('panelRoute')).toEqual({ domainId: local, subdomain: 'station' })
    expect(app.allowedHosts.has('station.local-lan.com')).toBe(true)
    expect((await api.domains.list()).find((d) => d.id === local)?.panel).toBe('station.local-lan.com')
    // a move to plain HTTP is refused too, and keeps the address where it was
    await expect(
      api.domains.setPanelRoute({ route: { domainId: plain, subdomain: 'station' } }),
    ).rejects.toThrow(/is plain HTTP/)
    expect(app.settings.get('panelRoute')).toEqual({ domainId: local, subdomain: 'station' })
  })

  it('keeps its domain on HTTPS: a switch to plain HTTP is refused until the address moves', async () => {
    const carrier = addDomain('carrier.com', 'internal')
    const other = addDomain('elsewhere.com', 'internal')
    await api.domains.setPanelRoute({ route: { domainId: carrier, subdomain: 'station' } })
    caddy.apply.mockClear()

    await expect(api.domains.update({ id: carrier, certMode: 'http', credentialId: null })).rejects.toThrow(
      "Space station's own address, station.carrier.com, is on this domain and needs HTTPS. Move it to another domain or remove it (Domains → Space station address) first.",
    )
    expect(certMode(carrier)).toBe('internal')
    expect(caddy.apply).not.toHaveBeenCalled()
    // another domain is free to go plain HTTP
    await api.domains.update({ id: other, certMode: 'http', credentialId: null })
    expect(certMode(other)).toBe('http')
    // and removing the domain waits for the address to move too
    await expect(api.domains.delete({ id: carrier })).rejects.toThrow(
      /^Space station's own address uses this domain\. Move it to another domain or remove it/,
    )

    // once it moved, the old domain can switch
    await api.domains.update({ id: other, certMode: 'internal', credentialId: null })
    await api.domains.setPanelRoute({ route: { domainId: other, subdomain: 'station' } })
    await api.domains.update({ id: carrier, certMode: 'http', credentialId: null })
    expect(certMode(carrier)).toBe('http')
  })
})

describe('LAN hosts', () => {
  afterEach(() => {
    app.settings.set('externalRoutes', [])
    app.settings.set('panelRoute', null)
  })

  /** A project whose one service has an applied (not yet deployed) HTTP address on `subdomain`. */
  function routedService(projectSlug: string, domainId: string, subdomain: string) {
    const projectId = id('prj')
    db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :s, :s, 1, 1)', {
      id: projectId,
      s: projectSlug,
    })
    db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, created_at, updated_at)
       VALUES (:id, :p, 'web', 'web', :spec, 1, 1)`,
      {
        id: id('svc'),
        p: projectId,
        spec: storeSpec(box, {
          ...defaultSpec({ type: 'image', image: 'nginx:alpine' }),
          routes: [{ domainId, subdomain, containerPort: 80, bufferRequests: false, http3: true }],
        }),
      },
    )
  }

  it('adds, edits and removes one, listed on its domain and audited, reloading the proxy each time', async () => {
    const lan = addDomain('lan-hosts.com', 'internal')
    const created = await api.domains.createExternalRoute({
      domainId: lan,
      subdomain: 'dns2',
      target: '10.0.1.11:80',
    })
    expect(created.hostname).toBe('dns2.lan-hosts.com')
    expect((await api.domains.list()).find((d) => d.id === lan)?.external).toEqual([
      {
        id: created.id,
        subdomain: 'dns2',
        hostname: 'dns2.lan-hosts.com',
        target: '10.0.1.11:80',
        upstreamTls: false,
      },
    ])
    await api.domains.updateExternalRoute({
      id: created.id,
      domainId: lan,
      subdomain: 'unifi',
      target: '10.0.1.20:8443',
      upstreamTls: true,
    })
    expect(app.settings.get('externalRoutes')).toMatchObject([
      { id: created.id, subdomain: 'unifi', target: '10.0.1.20:8443', upstreamTls: true },
    ])
    await api.domains.deleteExternalRoute({ id: created.id })
    expect(app.settings.get('externalRoutes')).toEqual([])
    expect(caddy.apply).toHaveBeenCalledTimes(3)
    const actions = db
      .all<{ action: string; detail: string }>(
        "SELECT action, detail FROM audit_log WHERE action LIKE 'external_route.%' ORDER BY id",
      )
      .map((a) => [a.action, a.detail])
    expect(actions).toEqual([
      ['external_route.create', 'dns2.lan-hosts.com → http://10.0.1.11:80'],
      ['external_route.update', 'unifi.lan-hosts.com → https://10.0.1.20:8443'],
      ['external_route.delete', ''],
    ])
  })

  it('refuses a target that is not host:port, and saves nothing', async () => {
    const lan = addDomain('bad-targets.com', 'internal')
    for (const target of [
      '10.0.1.11',
      'http://10.0.1.11',
      '999.1.1.1:80',
      '10.0.1.11:0',
      '[zz::1]:80',
      'a b:80',
    ])
      await expect(
        api.domains.createExternalRoute({ domainId: lan, subdomain: 'x', target }),
      ).rejects.toThrow(/host:port/)
    expect(app.settings.get('externalRoutes')).toEqual([])
    expect(caddy.apply).not.toHaveBeenCalled()
  })

  it("keeps hostnames apart from services, Space station's address and each other, however the name is split", async () => {
    const shared = addDomain('clash.com', 'internal')
    const sub = addDomain('lan.clash.com', 'internal')
    routedService('clashing', shared, 'shop')
    await expect(
      api.domains.createExternalRoute({ domainId: shared, subdomain: 'shop', target: '10.0.1.5:80' }),
    ).rejects.toThrow('shop.clash.com is used by clashing/web')
    await api.domains.setPanelRoute({ route: { domainId: shared, subdomain: 'station' } })
    await expect(
      api.domains.createExternalRoute({ domainId: shared, subdomain: 'station', target: '10.0.1.5:80' }),
    ).rejects.toThrow("station.clash.com is Space station's own address")
    await api.domains.createExternalRoute({ domainId: shared, subdomain: 'lan', target: '10.0.1.5:80' })
    // lan.clash.com again, as the bare name of the other domain
    await expect(
      api.domains.createExternalRoute({ domainId: sub, subdomain: '@', target: '10.0.1.6:80' }),
    ).rejects.toThrow('lan.clash.com already goes to 10.0.1.5:80')
    // and the address refuses a LAN host's name
    await expect(api.domains.setPanelRoute({ route: { domainId: sub, subdomain: '@' } })).rejects.toThrow(
      'lan.clash.com is a LAN host that goes to 10.0.1.5:80',
    )
    expect(app.settings.get('externalRoutes')).toHaveLength(1)
  })

  it('refuses a target that is the proxy itself: its loopback, its container, or the server on its ports', async () => {
    const lan = addDomain('self-targets.com', 'internal')
    app.settings.set('serverLanIp', '10.0.1.10')
    ;(app.cfg as { caddyContainer?: string }).caddyContainer = 'space-station-caddy'
    try {
      const create = (target: string) =>
        api.domains.createExternalRoute({ domainId: lan, subdomain: 'x', target })
      await expect(create('127.0.0.1:80')).rejects.toThrow("127.0.0.1 is the proxy's own container")
      for (const target of ['space-station-caddy:8080', '10.0.1.10:443', 'host.docker.internal:80'])
        await expect(create(target), target).rejects.toThrow(`${target} is the proxy itself`)
      // its own name, which the wildcard record points back at the proxy
      await expect(create('x.self-targets.com:80')).rejects.toThrow('is the proxy itself')
      // the server on another port is an app on the host, which is what a LAN host is for
      await expect(create('10.0.1.10:8123')).resolves.toMatchObject({ hostname: 'x.self-targets.com' })
      app.settings.set('externalRoutes', [])
      // an IPv6 server, however its address is written
      app.settings.set('serverLanIp', 'fd00::10')
      for (const target of ['[fd00::10]:443', '[fd00:0::10]:80'])
        await expect(create(target), target).rejects.toThrow(`${target} is the proxy itself`)
      await expect(create('[fd00::11]:443')).resolves.toMatchObject({ hostname: 'x.self-targets.com' })
    } finally {
      app.settings.set('serverLanIp', '')
      delete (app.cfg as { caddyContainer?: string }).caddyContainer
    }
  })

  it('keeps its domain until it is removed', async () => {
    const lan = addDomain('kept-by-lan.com', 'internal')
    const r = await api.domains.createExternalRoute({
      domainId: lan,
      subdomain: 'kuma',
      target: 'kuma.lan:80',
    })
    await expect(api.domains.delete({ id: lan })).rejects.toThrow(
      'LAN hosts use this domain (kuma.kept-by-lan.com). Remove them (Domains → LAN hosts) first.',
    )
    await api.domains.deleteExternalRoute({ id: r.id })
    await expect(api.domains.delete({ id: lan })).resolves.toEqual({ ok: true })
  })
})
