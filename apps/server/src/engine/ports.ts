import type { ServiceSpec } from '@space-station/shared'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { LABEL } from '#/docker/labels.ts'

interface PortUse {
  ip: string
  port: number
  protocol: 'tcp' | 'udp'
  owner: string
  /** The planned service that claims it. */
  claimedBy?: string
}

const WILDCARDS = new Set(['', '0.0.0.0', '::'])

function overlaps(a: PortUse, b: PortUse): boolean {
  return (
    a.port === b.port &&
    a.protocol === b.protocol &&
    (a.ip === b.ip || WILDCARDS.has(a.ip) || WILDCARDS.has(b.ip))
  )
}

export interface PlannedService {
  /** Service id; its own current containers don't count as conflicts (they are replaced). */
  id: string
  label: string
  spec: ServiceSpec
  /** The spec it is applied with now (a planned service only): the ports it holds until its deploy replaces it. */
  previous?: ServiceSpec | null
}

export interface PortCheck {
  /** Clashes, per planned service id. */
  problems: Map<string, string[]>
  /** What could not be checked, per planned service id (Docker did not answer); in problems when strict. */
  warnings: Map<string, string[]>
  /**
   * Host ports that move between planned services: claimer id → releaser id → the ports ('5432/tcp'). The releaser
   * holds them (its running container, or its applied spec) until its own deploy has replaced it, so the claimer
   * must deploy after it.
   */
  handoffs: Map<string, Map<string, string[]>>
}

/**
 * The host ports a spec holds once it runs: one per port mapping. A host-network service publishes nothing: each of
 * its mappings is a port its app opens on the host itself, on every interface as far as the panel can tell.
 */
function bindsOf(spec: ServiceSpec, resolveIp: (ip: string) => string): Omit<PortUse, 'owner'>[] {
  const hostNetwork = spec.networking.mode === 'host'
  return spec.ports.map((m) => ({
    ip: hostNetwork ? '' : resolveIp(m.hostIp),
    port: m.hostPort,
    protocol: m.protocol,
  }))
}

const ownerOf = (svc: PlannedService) =>
  `service ${svc.label}${svc.spec.networking.mode === 'host' ? ' (host network)' : ''}`

/**
 * Host-port clashes for the services about to be applied, against: the managed Caddy (80/443), the panel's
 * own port, every other service's spec, and the running containers on the host (the panel's own included, except
 * those of the `removed` services, which are gone before the planned ones start, and those of the planned services).
 * A planned service frees its ports only once its own deploy has replaced its container: a port that moves from one
 * planned service to another is a handoff, which orders their deploys, not a clash.
 * When Docker does not answer, the containers are skipped with a warning, or a problem when `strict` (an apply).
 */
export async function hostPortConflicts(
  app: App,
  planned: PlannedService[],
  others: PlannedService[],
  opts: { removed?: Iterable<string>; strict?: boolean } = {},
): Promise<PortCheck> {
  const lan = app.settings.get('serverLanIp')
  const resolveIp = (ip: string) => ip || lan
  const used: PortUse[] = [
    { ip: '', port: app.cfg.caddyHttpPort, protocol: 'tcp', owner: 'the managed Caddy (HTTP)' },
    { ip: '', port: app.cfg.caddyHttpsPort, protocol: 'tcp', owner: 'the managed Caddy (HTTPS)' },
    { ip: '', port: app.cfg.caddyHttpsPort, protocol: 'udp', owner: 'the managed Caddy (HTTP/3)' },
    { ip: '', port: app.cfg.port, protocol: 'tcp', owner: 'Space station' },
  ]
  for (const o of others) for (const b of bindsOf(o.spec, resolveIp)) used.push({ ...b, owner: ownerOf(o) })

  const plannedIds = new Set(planned.map((p) => p.id))
  const replaced = new Set([...plannedIds, ...(opts.removed ?? [])])
  /** Ports the planned services hold now: their applied specs, and below their running containers. */
  const held: (PortUse & { holder: string })[] = planned.flatMap((p) =>
    p.previous ? bindsOf(p.previous, resolveIp).map((b) => ({ ...b, owner: ownerOf(p), holder: p.id })) : [],
  )
  const conn = app.docker.conn
  let unchecked: string | null = null
  if (conn) {
    let containers: Docker.ContainerInfo[] = []
    try {
      containers = await conn.docker.listContainers({ all: false })
    } catch (err) {
      unchecked = `Could not check the host ports against the running containers: ${err instanceof Error ? err.message : String(err)}`
    }
    for (const c of containers) {
      // Only a service container (role service) belongs to the service it names: one started by hand from an image
      // Space station built carries that image's labels (role image, the service's id) and keeps its ports, whatever
      // is deployed or deleted.
      const svcId = c.Labels?.[LABEL.role] === 'service' ? c.Labels?.[LABEL.serviceId] : undefined
      const ours = c.Labels?.[LABEL.instance] === app.instanceId
      // Caddy's ports are listed above. Our other service containers count too: one keeps its ports while its
      // service has a staged delete or edit that is not applied, or after a failed deploy of a new spec.
      if (ours && c.Labels?.[LABEL.role] === 'caddy') continue
      // a planned service's container is replaced by its deploy: its ports are no clash, only a handoff
      const holder = ours && svcId && plannedIds.has(svcId) ? svcId : null
      if (ours && svcId && replaced.has(svcId) && !holder) continue
      const name = c.Names?.[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12)
      for (const p of c.Ports ?? [])
        if (p.PublicPort) {
          const use: PortUse = {
            ip: p.IP ?? '',
            port: p.PublicPort,
            protocol: (p.Type as 'tcp' | 'udp') ?? 'tcp',
            owner: ours && svcId ? `service ${c.Labels?.[LABEL.service] ?? svcId}` : `container ${name}`,
          }
          if (holder) held.push({ ...use, holder })
          else used.push(use)
        }
    }
  }

  const problems = new Map<string, string[]>()
  const warnings = new Map<string, string[]>()
  const handoffs = new Map<string, Map<string, string[]>>()
  const add = (to: Map<string, string[]>, id: string, msg: string) => to.set(id, [...(to.get(id) ?? []), msg])
  const claimed: PortUse[] = []
  for (const svc of planned) {
    const hostNetwork = svc.spec.networking.mode === 'host'
    const binds = bindsOf(svc.spec, resolveIp)
    if (unchecked && binds.length) add(opts.strict ? problems : warnings, svc.id, unchecked)
    for (const b of binds) {
      const want: PortUse = { ...b, owner: ownerOf(svc), claimedBy: svc.id }
      for (const h of held)
        if (h.holder !== svc.id && overlaps(h, want)) {
          const from = handoffs.get(svc.id) ?? new Map<string, string[]>()
          const ports = from.get(h.holder) ?? []
          const label = `${want.port}/${want.protocol}`
          if (!ports.includes(label)) from.set(h.holder, [...ports, label])
          handoffs.set(svc.id, from)
        }
      const clash = [...used, ...claimed].find((u) => overlaps(u, want))
      if (clash)
        add(
          problems,
          svc.id,
          // e.g. one row on the LAN IP and one on 127.0.0.1 while no LAN IP is set (every interface)
          clash.claimedBy === svc.id
            ? `Host port ${want.port}/${want.protocol} is published twice by this service`
            : hostNetwork
              ? `Port ${want.port}/${want.protocol} (host network) is already used by ${clash.owner}`
              : `Host port ${want.port}/${want.protocol} is already used by ${clash.owner}`,
        )
      claimed.push(want)
    }
  }
  return { problems, warnings, handoffs }
}
