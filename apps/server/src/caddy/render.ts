/**
 * Renders the managed Caddy's JSON config from the Domains data and every HTTP address. It is a pure function (unit
 * tested); the manager uploads the result into the Caddy container, validates it there and reloads.
 *
 * Choices worth knowing:
 * - Automatic HTTPS is off. Each TLS domain gets one wildcard certificate (plus the bare domain when a route uses
 *   it) through `tls.certificates.automate`, so service hostnames never show up in public certificate logs and new
 *   subdomains work without waiting for a certificate. The HTTP→HTTPS redirect is an explicit route.
 * - DNS-01 checks propagation through public resolvers: the LAN's split DNS answers for the domain itself and
 *   would never show the TXT record.
 * - Error pages never echo the request (no Host header in the body), so they can't be used to inject markup.
 */

import { REQUEST_BUFFER_MB } from '@space-station/shared'
import { storageName } from './certs.ts'

export type CertMode = 'dns01' | 'internal' | 'http'

export interface RenderDomain {
  id: string
  name: string
  certMode: CertMode
  /** dns01 only: the `provider` object of Caddy's DNS challenge (holds the API token); null when the key is gone. */
  dnsProvider: Record<string, unknown> | null
}

export interface RenderRoute {
  hostname: string
  domainId: string
  /** host:port Caddy connects to, e.g. shop-web-4:3000. */
  upstream: string
  /**
   * The upstream speaks HTTPS (a LAN device with a self-signed certificate, such as a UniFi controller). Caddy dials
   * it over TLS without checking the certificate: on the LAN there is nothing to check it against.
   */
  upstreamTls?: boolean
  /**
   * Read each request body in full (up to REQUEST_BUFFER_MB) before passing the request on, for an upstream that
   * answers before it has read an upload (`bufferRequests` of an HTTP address).
   */
  bufferRequests?: boolean
  /** false: tell browsers to forget HTTP/3 for this hostname (`http3` of an HTTP address). HTTPS only. */
  http3?: boolean
}

export interface RenderInput {
  domains: RenderDomain[]
  routes: RenderRoute[]
  /** ACME directory; null = Let's Encrypt production. */
  acmeCa: string | null
  /** The host port browsers use for HTTPS (redirects add it when it isn't 443). */
  publicHttpsPort: number
  resolvers?: string[]
}

export interface RenderResult {
  config: Record<string, unknown>
  /** Names Caddy keeps certificates for, e.g. *.example.com. */
  certificateNames: string[]
  warnings: string[]
}

/** Public resolvers for the DNS-01 propagation check. */
export const PUBLIC_RESOLVERS = ['1.1.1.1:53', '8.8.8.8:53', '9.9.9.9:53']

const ERROR_PAGE = [
  '<!doctype html><html lang="en"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>{http.error.status_code} {http.error.status_text}</title></head>',
  '<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0f0e14;color:#d9d6e3;',
  'font:15px/1.5 system-ui,sans-serif">',
  '<main style="max-width:28rem;padding:2rem;text-align:center">',
  '<p style="margin:0;font-size:3rem;font-weight:600;color:#a78bfa">{http.error.status_code}</p>',
  '<p style="margin:.25rem 0 1rem;font-weight:600">{http.error.status_text}</p>',
  '<p style="margin:0;color:#8f8a9e">Nothing is answering at this address right now. If you run this service, ',
  'check that it is deployed and running in Space station.</p>',
  '</main></body></html>',
].join('')

const errorRoutes = () => [
  {
    handle: [
      {
        handler: 'static_response',
        status_code: '{http.error.status_code}',
        headers: { 'Content-Type': ['text/html; charset=utf-8'], 'Cache-Control': ['no-store'] },
        body: ERROR_PAGE,
      },
    ],
  },
]

const notFoundRoute = () => ({
  handle: [{ handler: 'error', status_code: 404, error: 'No service at this address' }],
})

/**
 * One reverse_proxy route per upstream (and scheme, and proxy options), matching every hostname that leads there. Each
 * sets X-Real-IP, as nginx setups commonly do: apps such as Vaultwarden read the client's address from it by default,
 * and Caddy itself sends only X-Forwarded-For.
 *
 * An HTTPS upstream gets the Host the browser sent, as every other upstream does. Caddy (since 2.11) otherwise puts the
 * upstream's own address there when it dials over TLS, and a device that compares a WebSocket's Origin with Host then
 * refuses it: a UniFi console signs in and stays on its loading screen.
 *
 * The proxy options of an HTTP address:
 * - `bufferRequests`: `request_buffers` reads the body before the request goes on. Caddy otherwise streams it, and
 *   when the upstream answers first (a speed test's upload endpoint does), Caddy ends the request with the answer, so
 *   the browser stops sending and counts the whole upload as sent. Bodies past the limit stream on after it.
 * - `http3: false` (HTTPS only): Caddy offers HTTP/3 server-wide, with an `Alt-Svc` header on every response; this
 *   route replaces it with `clear`, which also makes browsers that learnt it before forget it. Set before the proxy
 *   runs, so Caddy's own error pages carry it too, and an `Alt-Svc` of the upstream is dropped, as it would add to it.
 */
function proxyRoutes(routes: RenderRoute[], https: boolean): Record<string, unknown>[] {
  const byUpstream = new Map<
    string,
    { upstream: string; tls: boolean; buffer: boolean; noH3: boolean; hosts: Set<string> }
  >()
  for (const r of routes) {
    const tls = r.upstreamTls === true
    const buffer = r.bufferRequests === true
    const noH3 = https && r.http3 === false
    const key = `${tls ? 'https' : 'http'}://${r.upstream}${buffer ? ' buffer' : ''}${noH3 ? ' no-h3' : ''}`
    const entry = byUpstream.get(key) ?? { upstream: r.upstream, tls, buffer, noH3, hosts: new Set<string>() }
    entry.hosts.add(r.hostname)
    byUpstream.set(key, entry)
  }
  return [...byUpstream]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, { upstream, tls, buffer, noH3, hosts }]) => ({
      match: [{ host: [...hosts].sort() }],
      handle: [
        ...(noH3 ? [{ handler: 'headers', response: { set: { 'Alt-Svc': ['clear'] } } }] : []),
        {
          handler: 'reverse_proxy',
          upstreams: [{ dial: upstream }],
          headers: {
            request: {
              set: {
                'X-Real-IP': ['{http.request.remote.host}'],
                ...(tls ? { Host: ['{http.request.hostport}'] } : {}),
              },
            },
            ...(noH3 ? { response: { delete: ['Alt-Svc'] } } : {}),
          },
          ...(tls ? { transport: { protocol: 'http', tls: { insecure_skip_verify: true } } } : {}),
          ...(buffer ? { request_buffers: REQUEST_BUFFER_MB * 1024 * 1024 } : {}),
          // a config reload (every deploy) would otherwise cut every open WebSocket at once
          stream_close_delay: '5m',
        },
      ],
      terminal: true,
    }))
}

/**
 * certmagic's storage folder for a CA (ACMEIssuer.IssuerKey, made safe): the host and port as written, plus the path
 * with slashes turned into dashes. Not `new URL()`, which drops a written :443 that Go's url.Parse keeps.
 */
export function acmeIssuerKey(ca: string | null): string {
  const url = ca ?? 'https://acme-v02.api.letsencrypt.org/directory'
  const m = /^[a-z][a-z\d+.-]*:\/\/(?:[^/?#]*@)?([^/?#]*)([^?#]*)/i.exec(url)
  let key = url
  if (m) {
    try {
      const path = decodeURIComponent(m[2] ?? '')
        .replace(/[/\\]/g, '-')
        .replace(/^-+|-+$/g, '')
      key = path ? `${m[1]}-${path}` : (m[1] ?? '')
    } catch {
      // a bad escape: url.Parse fails too, and certmagic keys by the whole URL
    }
  }
  return storageName(key)
}

/**
 * The names each of these domains gets certificates for, by its id: the wildcard, and the bare name when the route
 * served there is one of its own (a route of example.com named app.example.com is not the domain app.example.com's).
 * `domains`: those with HTTPS. `routes`: every route, those of plain HTTP domains too, as the first for a hostname
 * wins (renderCaddyConfig).
 */
export function certificateSubjects(
  domains: readonly Pick<RenderDomain, 'id' | 'name'>[],
  routes: readonly Pick<RenderRoute, 'hostname' | 'domainId'>[],
): Map<string, string[]> {
  const owner = new Map<string, string>()
  for (const r of routes) {
    const host = r.hostname.toLowerCase()
    if (!owner.has(host)) owner.set(host, r.domainId)
  }
  return new Map(
    domains.map((d) => [d.id, owner.get(d.name) === d.id ? [`*.${d.name}`, d.name] : [`*.${d.name}`]]),
  )
}

export function renderCaddyConfig(input: RenderInput): RenderResult {
  const warnings: string[] = []
  const domains = [...input.domains].sort((a, b) => a.name.localeCompare(b.name))
  const byId = new Map(domains.map((d) => [d.id, d]))

  // one route per hostname: the first wins (the panel's own route is passed first)
  const seen = new Map<string, string>()
  const routes: RenderRoute[] = []
  for (const r of input.routes) {
    if (!byId.has(r.domainId)) continue
    const host = r.hostname.toLowerCase()
    const taken = seen.get(host)
    if (taken) {
      if (taken !== r.upstream) warnings.push(`${host} is routed twice; ${r.upstream} was left out`)
      continue
    }
    seen.set(host, r.upstream)
    routes.push({ ...r, hostname: host })
  }

  const isTls = (d: RenderDomain) => d.certMode !== 'http'
  const tlsRoutes = routes.filter((r) => isTls(byId.get(r.domainId) as RenderDomain))
  const httpRoutes = routes.filter((r) => !isTls(byId.get(r.domainId) as RenderDomain))
  const tlsDomains = domains.filter(isTls)
  const httpDomains = domains.filter((d) => !isTls(d))

  const subjects = certificateSubjects(tlsDomains, routes)
  const certificateNames: string[] = []
  const policies: Record<string, unknown>[] = []
  for (const d of tlsDomains) {
    if (d.certMode === 'dns01' && !d.dnsProvider) {
      warnings.push(`${d.name} has no DNS API key, so it gets no certificate`)
      continue
    }
    const names = subjects.get(d.id) ?? []
    certificateNames.push(...names)
    const issuer =
      d.certMode === 'internal'
        ? { module: 'internal' }
        : {
            module: 'acme',
            ...(input.acmeCa ? { ca: input.acmeCa } : {}),
            challenges: { dns: { provider: d.dnsProvider, resolvers: input.resolvers ?? PUBLIC_RESOLVERS } },
          }
    policies.push({ subjects: names, issuers: [issuer] })
  }

  const servers: Record<string, unknown> = {}
  if (tlsDomains.length) {
    servers.https = {
      listen: [':443'],
      routes: [...proxyRoutes(tlsRoutes, true), notFoundRoute()],
      errors: { routes: errorRoutes() },
      tls_connection_policies: [{}],
      automatic_https: { disable: true },
    }
  }
  if (tlsDomains.length || httpDomains.length) {
    const port = input.publicHttpsPort === 443 ? '' : `:${input.publicHttpsPort}`
    const redirect = tlsDomains.length
      ? [
          {
            match: [{ host: tlsDomains.flatMap((d) => [d.name, `*.${d.name}`]) }],
            handle: [
              {
                handler: 'static_response',
                status_code: 308,
                headers: { Location: [`https://{http.request.host}${port}{http.request.uri}`] },
              },
            ],
            terminal: true,
          },
        ]
      : []
    servers.http = {
      listen: [':80'],
      routes: [...proxyRoutes(httpRoutes, false), ...redirect, notFoundRoute()],
      errors: { routes: errorRoutes() },
      automatic_https: { disable: true },
    }
  }

  const apps: Record<string, unknown> = {
    http: { grace_period: '10s', servers },
    // the internal CA's root would otherwise be "installed" into the container's own trust store on every start
    pki: { certificate_authorities: { local: { install_trust: false } } },
  }
  if (certificateNames.length)
    apps.tls = { certificates: { automate: certificateNames }, automation: { policies } }

  return {
    config: {
      admin: { listen: 'localhost:2019' },
      logging: { logs: { default: { level: 'INFO', encoder: { format: 'json' } } } },
      apps,
    },
    certificateNames,
    warnings,
  }
}
