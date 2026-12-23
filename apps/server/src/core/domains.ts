import { randomBytes } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { isIPv6 } from 'node:net'
import { hostnameFor, type ServiceSpec, sameIp } from '@space-station/shared'
import type { App } from '#/app.ts'
import { createRedactor } from '#/security/redact.ts'
import {
  type DeploymentRow,
  deploymentSpec,
  getDeployment,
  getProject,
  listAllServices,
  type Service,
} from './records.ts'

export type CertMode = 'dns01' | 'internal' | 'http'

export interface DomainRow {
  id: string
  name: string
  credential_id: string | null
  cert_mode: CertMode
  cert_status: string
  cert_expires_at: number | null
  cert_error: string | null
  dns_check_at: number | null
  dns_check_ok: number | null
  dns_check_message: string | null
  created_at: number
  updated_at: number
}

export interface CredentialRow {
  id: string
  provider: string
  label: string
  token: string
  last_test_at: number | null
  last_test_ok: number | null
  last_test_message: string | null
  created_at: number
  updated_at: number
}

export function listDomains(app: App): DomainRow[] {
  return app.db.all<DomainRow>('SELECT * FROM domains ORDER BY name')
}

/**
 * Masks the tokens of every DNS key. Caddy's config holds them, so what Caddy prints (its log, and the errors made
 * from it) goes through this before it is shown, stored or logged.
 */
export function dnsTokenRedactor(app: App): (text: string) => string {
  const tokens: string[] = []
  for (const c of app.db.all<{ token: string }>('SELECT token FROM dns_credentials')) {
    try {
      tokens.push(app.box.open(c.token))
    } catch {
      // unreadable with this key: Caddy cannot have it either
    }
  }
  return createRedactor(tokens)
}

export function getDomain(app: App, id: string): DomainRow | null {
  return app.db.get<DomainRow>('SELECT * FROM domains WHERE id = :id', { id }) ?? null
}

export interface RouteUse {
  hostname: string
  domainId: string
  subdomain: string
  projectSlug: string
  serviceSlug: string
  serviceId: string
  serviceName: string
  containerPort: number
  /** The proxy serves it now: the service's running deployment has it. */
  live: boolean
  /** In the applied settings. Not live yet while their deploy runs, or when it failed. */
  applied: boolean
  /** Only in staged (not yet applied) settings, and not live. */
  staged: boolean
  /** Live or applied, but gone from the staged settings: it goes away with the next deploy. */
  removing: boolean
}

/** The stored settings of a service's current deployment cannot be read. The message names the service. */
export class UnreadableDeploymentError extends Error {
  override name = 'UnreadableDeploymentError'
  /** `project/service`. */
  readonly label: string
  /** The container that deployment runs in. */
  readonly containerName: string

  constructor(label: string, containerName: string, cause: unknown) {
    super(`The current deployment of ${label} cannot be read, so Space station cannot tell what it uses`, {
      cause,
    })
    this.label = label
    this.containerName = containerName
  }
}

/**
 * The deployment the proxy serves a service from: the active one, once it has a container. Its snapshot, not the
 * applied spec, says what runs: a newer spec whose deploy failed (or still runs) is not live. Throws
 * UnreadableDeploymentError when that snapshot cannot be read.
 */
export function liveDeployment(
  app: App,
  s: Service,
): { deployment: DeploymentRow; containerName: string; spec: ServiceSpec } | null {
  const deployment = s.activeDeploymentId ? getDeployment(app, s.activeDeploymentId) : null
  if (!deployment?.container_name) return null
  const containerName = deployment.container_name
  try {
    return { deployment, containerName, spec: deploymentSpec(app, deployment) }
  } catch (err) {
    const project = app.db.get<{ slug: string }>('SELECT slug FROM projects WHERE id = :id', {
      id: s.projectId,
    })
    throw new UnreadableDeploymentError(`${project?.slug ?? '?'}/${s.slug}`, containerName, err)
  }
}

/**
 * Every hostname that services use (live, applied or staged), sorted by hostname.
 *
 * `strict`, before a hostname is taken or its domain removed: a service whose current deployment cannot be read
 * throws UnreadableDeploymentError, since it may serve that hostname. Otherwise such a service is listed by its
 * settings alone, so one broken row cannot break the Domains page.
 */
export function routeUses(app: App, opts: { strict?: boolean } = {}): RouteUse[] {
  const names = new Map(listDomains(app).map((d) => [d.id, d.name]))
  const out: RouteUse[] = []
  const key = (port: number, domainId: string, sub: string) => `${port}|${domainId}|${sub}`
  const keys = (spec: ServiceSpec | null) =>
    new Set((spec?.routes ?? []).map((r) => key(r.containerPort, r.domainId, r.subdomain)))
  for (const s of listAllServices(app)) {
    const project = getProject(app, s.projectId)
    if (!project) continue
    let liveSpec: ServiceSpec | null = null
    try {
      liveSpec = liveDeployment(app, s)?.spec ?? null
    } catch (err) {
      if (opts.strict || !(err instanceof UnreadableDeploymentError)) throw err
    }
    const next = s.pendingDelete ? null : (s.draft ?? s.spec)
    const live = keys(liveSpec)
    const applied = keys(s.spec)
    const staged = keys(next)
    const seen = new Set<string>()
    for (const spec of [liveSpec, s.spec, next]) {
      for (const r of spec?.routes ?? []) {
        const k = key(r.containerPort, r.domainId, r.subdomain)
        if (seen.has(k)) continue
        seen.add(k)
        const domain = names.get(r.domainId)
        if (!domain) continue
        out.push({
          hostname: hostnameFor(r.subdomain, domain),
          domainId: r.domainId,
          subdomain: r.subdomain,
          projectSlug: project.slug,
          serviceSlug: s.slug,
          serviceId: s.id,
          serviceName: s.name,
          containerPort: r.containerPort,
          live: live.has(k),
          applied: applied.has(k),
          staged: !applied.has(k) && !live.has(k),
          removing: (applied.has(k) || live.has(k)) && !staged.has(k),
        })
      }
    }
  }
  return out.sort((a, b) => a.hostname.localeCompare(b.hostname))
}

/** The panel's own hostname through Caddy, or null. */
export function panelHostname(app: App): string | null {
  const route = app.settings.get('panelRoute')
  if (!route) return null
  const domain = getDomain(app, route.domainId)
  return domain ? hostnameFor(route.subdomain, domain.name) : null
}

/** Keeps the Host-header allowlist in step with the panel's own hostname. */
export function syncAllowedHosts(app: App): void {
  app.allowedHosts.clear()
  for (const h of app.cfg.allowedHosts) app.allowedHosts.add(h)
  const own = panelHostname(app)
  if (own) app.allowedHosts.add(own)
}

export interface DnsCheck {
  ok: boolean
  message: string
}

/**
 * Asks the server's resolver (the LAN DNS, through Docker) for a random name under the domain. With a wildcard record
 * pointing at the server, it resolves to the server's LAN IP: an A record for an IPv4 one, an AAAA record for an IPv6
 * one. While no LAN IP is set, it asks for both and reports what it finds.
 */
export async function checkDomainDns(app: App, name: string): Promise<DnsCheck> {
  const lan = app.settings.get('serverLanIp')
  const families: (4 | 6)[] = !lan ? [4, 6] : isIPv6(lan) ? [6] : [4]
  const record = families.length === 2 ? 'record' : families[0] === 6 ? 'AAAA record' : 'A record'
  const probe = `space-station-check-${randomBytes(4).toString('hex')}.${name}`
  const resolver = new Resolver({ timeout: 4000, tries: 2 })
  const answers = await Promise.allSettled(
    families.map((f) => (f === 6 ? resolver.resolve6(probe) : resolver.resolve4(probe))),
  )
  const ips: string[] = []
  let failure: string | null = null
  for (const a of answers) {
    if (a.status === 'fulfilled') ips.push(...a.value)
    else {
      const code = (a.reason as { code?: string }).code
      // no such name, or no record of that family: no addresses
      if (code !== 'ENOTFOUND' && code !== 'ENODATA') failure ??= code ?? (a.reason as Error).message
    }
  }
  if (ips.length === 0) {
    const hint = `Add a wildcard ${record} *.${name} → ${lan || 'the server LAN IP'} on your LAN DNS.`
    if (failure) return { ok: false, message: `DNS lookup failed (${failure}). ${hint}` }
    return { ok: false, message: `${probe} does not resolve. ${hint}` }
  }
  if (!lan)
    return {
      ok: true,
      message: `Resolves to ${ips.join(', ')}. Set the server LAN IP in Settings to check it points at this server.`,
    }
  // another spelling of the same address (fd00:0::10 for fd00::10) is the same server
  if (ips.some((ip) => sameIp(ip, lan)))
    return { ok: true, message: `*.${name} resolves to ${lan}, this server` }
  return {
    ok: false,
    message: `*.${name} resolves to ${ips.join(', ')}, not to this server (${lan}). Point the wildcard ${record} at ${lan} on your LAN DNS.`,
  }
}

export function recordDnsCheck(app: App, id: string, r: DnsCheck): void {
  app.db.run(
    'UPDATE domains SET dns_check_at = :t, dns_check_ok = :ok, dns_check_message = :m WHERE id = :id',
    {
      t: Date.now(),
      ok: r.ok,
      m: r.message,
      id,
    },
  )
}

/** Forgets every domain's DNS check, as after the server LAN IP changed: they compared with the old address. */
export function clearDnsChecks(app: App): void {
  app.db.run('UPDATE domains SET dns_check_at = NULL, dns_check_ok = NULL, dns_check_message = NULL')
}

/**
 * Checks every domain's DNS again against the server LAN IP set now, and records the results. A result is dropped
 * when the LAN IP changed again meanwhile: the recheck for the newer address records its own.
 */
export async function recheckAllDns(app: App): Promise<void> {
  const lan = app.settings.get('serverLanIp')
  await Promise.all(
    listDomains(app).map(async (d) => {
      const r = await checkDomainDns(app, d.name)
      if (app.settings.get('serverLanIp') !== lan) return
      recordDnsCheck(app, d.id, r)
      app.bus.change({ kind: 'domains' })
    }),
  )
}
