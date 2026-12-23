import { capabilityWarnings } from './capabilities.ts'
import {
  type ExposedPort,
  type ExposedRange,
  groupExposedPorts,
  type Mount,
  type PortProtocol,
  type ServiceSpec,
} from './spec.ts'

/** Well-known ports that speak something other than HTTP. Proxying them through Caddy is almost always a mistake. */
export const NON_HTTP_PORTS: Readonly<Record<number, string>> = {
  21: 'FTP',
  22: 'SSH',
  25: 'SMTP',
  53: 'DNS',
  110: 'POP3',
  143: 'IMAP',
  389: 'LDAP',
  465: 'SMTPS',
  587: 'SMTP submission',
  993: 'IMAPS',
  1433: 'SQL Server',
  1521: 'Oracle',
  1883: 'MQTT',
  2049: 'NFS',
  3306: 'MySQL / MariaDB',
  4222: 'NATS',
  5432: 'PostgreSQL',
  5672: 'AMQP (RabbitMQ)',
  6379: 'Redis',
  7687: 'Neo4j Bolt',
  9042: 'Cassandra',
  9092: 'Kafka',
  11211: 'Memcached',
  27017: 'MongoDB',
}

/** Ports web servers and app frameworks serve plain HTTP on by default, the likeliest first. */
export const HTTP_PORT_PREFERENCE: readonly number[] = [80, 8080, 3000, 8000, 5000, 8081, 4000]

/**
 * Ports that usually speak HTTPS (an image's 443 next to its 80). The proxy forwards plain HTTP, so an HTTP address
 * pointed at one of them fails: they are never suggested.
 */
const TLS_PORTS: ReadonlySet<number> = new Set([443, 8443])

/** Whether web servers and app frameworks commonly serve HTTP on this port (it is in HTTP_PORT_PREFERENCE). */
export function isLikelyHttpPort(port: number): boolean {
  return HTTP_PORT_PREFERENCE.includes(port)
}

/** A valid TCP port that is not a well-known non-HTTP one, so an HTTP address may point at it. */
function proxyable(p: ExposedPort): boolean {
  return (
    p.protocol === 'tcp' &&
    Number.isInteger(p.port) &&
    p.port >= 1 &&
    p.port <= 65535 &&
    !NON_HTTP_PORTS[p.port]
  )
}

/**
 * The port an HTTP address most likely belongs on, or null when there is no good guess: one of `candidates` (the
 * ports the image exposes or the container listens on, those of the port mappings), the only one, or among several
 * the first in HTTP_PORT_PREFERENCE. UDP ports, NON_HTTP_PORTS and the HTTPS ports 443 and 8443 are never suggested.
 */
export function suggestHttpPort(candidates: readonly ExposedPort[]): number | null {
  const ports = new Set(candidates.filter((p) => proxyable(p) && !TLS_PORTS.has(p.port)).map((p) => p.port))
  if (ports.size === 1) return [...ports][0] ?? null
  return HTTP_PORT_PREFERENCE.find((p) => ports.has(p)) ?? null
}

/**
 * The port a new HTTP address or HTTP health check most likely belongs on, from groups of ports the service is known
 * to have, the most trusted first: the first group `suggestHttpPort` has a guess for decides. The ports its settings
 * use (port mappings, HTTP addresses), which the user chose, go before the ones its image exposes or a scan found, so
 * a mapping of 3000 is not outranked by an EXPOSE 80 the image took over from its base image.
 */
export function likeliestHttpPort(...groups: readonly (readonly ExposedPort[])[]): number | null {
  for (const group of groups) {
    const port = suggestHttpPort(group)
    if (port !== null) return port
  }
  return null
}

/**
 * The port an HTTP health check most likely belongs on: the port of the first HTTP address (unless it is a well-known
 * non-HTTP one), else the likeliest HTTP port among the TCP port mappings, else among `known` (the ports the image
 * exposes or the container listens on, which an internal service with neither mappings nor addresses only has), else
 * the first TCP port of those, else 80. Never simply the first port: that is often SSH, a database or a UDP port.
 */
export function defaultHttpCheckPort(
  spec: Pick<ServiceSpec, 'ports' | 'routes'>,
  known: readonly ExposedPort[] = [],
): number {
  const routed = spec.routes.find((r) => !NON_HTTP_PORTS[r.containerPort])
  if (routed) return routed.containerPort
  const mapped = spec.ports.map((p) => ({ port: p.containerPort, protocol: p.protocol }))
  const tcp = [...mapped, ...known].filter((p) => p.protocol === 'tcp')
  return likeliestHttpPort(mapped, known) ?? tcp[0]?.port ?? 80
}

/** A port of the container, for reference next to the port mappings and HTTP addresses (an exposed-ports list). */
export interface PortReference extends ExposedPort {
  /** The container listens on it now (a scan of the running container found it). */
  listening: boolean
  /** The image EXPOSEs it. */
  exposed: boolean
  /** Every socket on it is bound to a loopback address: other containers and the proxy cannot reach it. */
  loopbackOnly: boolean
  /** A port mapping forwards a host port to it. */
  forwarded: boolean
  /** An HTTP address goes to it (TCP only: HTTP runs over TCP). */
  routed: boolean
}

/**
 * The ports to list for reference: the ones the image exposes and, after a scan, the ones the container listens on,
 * merged per port and protocol, each with whether a mapping or an HTTP address uses it, sorted by port (TCP first).
 * Ranges the image exposes (EXPOSE 49152-65535/udp), whether among `exposed` port by port or already grouped in
 * `ranges` (as `ports.exposed` sends them), are only listed for the ports in them that are listened on: the list has
 * one entry per port.
 */
export function portReference(
  found: {
    ports: readonly (ExposedPort & { loopbackOnly: boolean })[]
    exposed: readonly ExposedPort[]
    ranges?: readonly ExposedRange[]
  },
  used: {
    ports: readonly { containerPort: number | null; protocol: PortProtocol }[]
    routes: readonly { containerPort: number | null }[]
  },
): PortReference[] {
  const key = (port: number | null, protocol: string) => `${port}/${protocol}`
  const forwarded = new Set(used.ports.map((p) => key(p.containerPort, p.protocol)))
  const routed = new Set(used.routes.map((r) => key(r.containerPort, 'tcp')))
  const exposed = new Set(found.exposed.map((p) => key(p.port, p.protocol)))
  const inRange = (p: ExposedPort) =>
    (found.ranges ?? []).some((r) => r.protocol === p.protocol && p.port >= r.start && p.port <= r.end)
  const refs = new Map<string, PortReference>()
  const entry = (p: ExposedPort, listening: boolean, loopbackOnly: boolean): PortReference => {
    const k = key(p.port, p.protocol)
    return {
      port: p.port,
      protocol: p.protocol,
      listening,
      exposed: exposed.has(k) || inRange(p),
      loopbackOnly,
      forwarded: forwarded.has(k),
      routed: routed.has(k),
    }
  }
  for (const p of found.ports) {
    const k = key(p.port, p.protocol)
    const seen = refs.get(k)
    if (seen) seen.loopbackOnly &&= p.loopbackOnly
    else refs.set(k, entry(p, true, p.loopbackOnly))
  }
  for (const p of groupExposedPorts(found.exposed).ports) {
    const k = key(p.port, p.protocol)
    if (!refs.has(k)) refs.set(k, entry(p, false, false))
  }
  return [...refs.values()].sort(
    (a, b) => a.port - b.port || (a.protocol === b.protocol ? 0 : a.protocol === 'tcp' ? -1 : 1),
  )
}

/** A dotted IPv4 address, without leading zeros (as z.ipv4() takes it). */
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/

/**
 * The bytes of an IP address however it is spelled: 4 for IPv4, 16 for IPv6 ('::0', '0:0:0:0:0:0:0:0', 'FD00::10',
 * '::ffff:192.168.1.10'). Null for anything else, such as a hostname or an address with a zone ('fe80::1%eth0').
 */
function ipBytes(ip: string): number[] | null {
  if (IPV4_RE.test(ip)) return ip.split('.').map(Number)
  let s = ip.toLowerCase()
  // a dotted IPv4 tail (::ffff:192.168.1.10) stands for the last two groups
  const tail = /^(.*:)([^:]*\.[^:]*)$/.exec(s)
  if (tail) {
    const [, head = '', v4 = ''] = tail
    if (!IPV4_RE.test(v4)) return null
    const [a = 0, b = 0, c = 0, d = 0] = v4.split('.').map(Number)
    s = `${head}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const groups = (h: string | undefined) => (h ? h.split(':') : [])
  const head = groups(halves[0])
  const rest = groups(halves[1])
  // '::' stands for one or more zero groups
  const zeros = 8 - head.length - rest.length
  if (halves.length === 2 ? zeros < 1 : zeros !== 0) return null
  const all = [...head, ...Array<string>(halves.length === 2 ? zeros : 0).fill('0'), ...rest]
  if (!all.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null
  return all.flatMap((g) => {
    const n = Number.parseInt(g, 16)
    return [n >> 8, n & 0xff]
  })
}

/**
 * The unspecified address, which Docker publishes on every interface (past ufw): 0.0.0.0, or :: however it is spelled
 * ('::0', '0:0:0:0:0:0:0:0', and 0.0.0.0 written as IPv6, '::ffff:0.0.0.0'). Not '' (no address), nor a non-address.
 */
export function isUnspecifiedIp(ip: string): boolean {
  const b = ipBytes(ip)
  if (!b) return false
  const mapped = b.length === 16 && b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff
  return (mapped ? b.slice(12) : b).every((x) => x === 0)
}

/** Whether two strings spell the same IP address ('fd00::10' and 'FD00:0::10'). False when either is not one. */
export function sameIp(a: string, b: string): boolean {
  const x = ipBytes(a)
  const y = ipBytes(b)
  return !!x && !!y && x.join('.') === y.join('.')
}

/** Why an unspecified address is refused as the server LAN IP: the setting is there to name one address. */
export function unspecifiedIpMessage(ip: string): string {
  return `${ip} means every interface. Enter the server's own address on your LAN.`
}

/** Host paths that give a container control over the host when bind-mounted. */
const SENSITIVE_BIND_PREFIXES = [
  '/etc',
  '/root',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/var/lib/docker',
  '/run',
  '/var/run',
]

export interface SpecWarning {
  level: 'warning' | 'danger'
  path: string
  message: string
}

export interface WarningContext {
  /** Settings → Server LAN IP. When given, host ports without an IP are checked against it ('' = not set). */
  serverLanIp?: string
  /**
   * What the messages call the host folder of a mount of the spec, when that is not its path: the review names one
   * whose references reach a secret as it is written. A mount that is not in it goes by its path.
   */
  mountNames?: ReadonlyMap<Mount, string>
}

/** The open-files limit Docker 29 starts containers with. */
const DOCKER_NOFILE = 1024
/** A memlock limit (in bytes) below 64 KB, the smallest default Linux has had, is most likely meant as KB or MB. */
const MEMLOCK_LOW = 64 * 1024

export function specWarnings(spec: ServiceSpec, ctx: WarningContext = {}): SpecWarning[] {
  const out: SpecWarning[] = []
  if (spec.advanced.privileged)
    out.push({
      level: 'danger',
      path: 'advanced.privileged',
      message: 'Privileged mode gives the container full access to the host',
    })
  if (spec.networking.mode === 'host')
    out.push({
      level: 'warning',
      path: 'networking.mode',
      message:
        'Host network mode: the container shares the host network stack and every port it opens is public on the host',
    })
  // each risky capability added (with why), names Docker would refuse, and what Docker makes of one both added and
  // dropped; one without a known risk (IPC_LOCK, a default added back after Drop ALL) gets no line
  for (const w of capabilityWarnings(spec.advanced)) {
    if (w.list === 'add') out.push({ level: 'warning', path: 'advanced.capAdd', message: w.message })
    else out.push({ level: 'warning', path: 'advanced.capDrop', message: w.message })
  }
  if (spec.advanced.devices.length > 0)
    out.push({
      level: 'warning',
      path: 'advanced.devices',
      message: 'Passes host devices into the container',
    })
  for (const m of spec.mounts) {
    if (m.type !== 'bind') continue
    const src = m.source.replace(/\/+$/, '') || '/'
    const name = ctx.mountNames?.get(m) ?? m.source
    if (src.endsWith('docker.sock'))
      out.push({
        level: 'danger',
        path: 'mounts',
        message: `${name} is the Docker socket: the container can control Docker and is root-equivalent on the host`,
      })
    else if (src === '/')
      out.push({ level: 'danger', path: 'mounts', message: 'Mounts the whole host filesystem' })
    else if (SENSITIVE_BIND_PREFIXES.some((p) => src === p || src.startsWith(`${p}/`)))
      out.push({ level: 'warning', path: 'mounts', message: `${name} is a sensitive host path` })
  }
  const noLanIp = ctx.serverLanIp === ''
  // in host network mode a mapping names a port the app opens itself: the host-network warning above covers it
  if (spec.networking.mode === 'bridge')
    for (const m of spec.ports) {
      if (isUnspecifiedIp(m.hostIp))
        out.push({
          level: 'warning',
          path: 'ports',
          message: `Host port ${m.hostPort} is published on every interface; Docker bypasses ufw/firewalld rules`,
        })
      // '' means the server LAN IP; while none is set, Docker publishes on every interface instead
      else if (m.hostIp === '' && noLanIp)
        out.push({
          level: 'danger',
          path: 'ports',
          message: `Host port ${m.hostPort} is published on every interface because no server LAN IP is set (Settings); Docker bypasses ufw/firewalld rules`,
        })
    }
  const warned = new Set<number>()
  for (const r of spec.routes) {
    const speaks = NON_HTTP_PORTS[r.containerPort]
    if (!speaks || warned.has(r.containerPort)) continue
    warned.add(r.containerPort)
    out.push({
      level: 'warning',
      path: 'routes',
      message: `Port ${r.containerPort} usually speaks ${speaks}, not HTTP. Map it to a host port instead of giving it an HTTP address`,
    })
  }
  for (const u of spec.resources.ulimits) {
    if (u.name === 'nofile' && u.soft < DOCKER_NOFILE)
      out.push({
        level: 'warning',
        path: 'resources.ulimits',
        message: `Open files limit ${u.soft} is below Docker's default of ${DOCKER_NOFILE}: servers may fail with "Too many open files"`,
      })
    const low = [u.soft, u.hard].find((n) => n > 0 && n < MEMLOCK_LOW)
    if (u.name === 'memlock' && low !== undefined)
      out.push({
        level: 'warning',
        path: 'resources.ulimits',
        message: `Ulimit memlock counts bytes: ${low} is less than 64 KB, too little for programs that lock memory`,
      })
  }
  return out
}
