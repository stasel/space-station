/**
 * The sockets a network namespace listens on, read from /proc/net/{tcp,tcp6,udp,udp6}. Each line is
 * `sl local_address rem_address st …`, with addresses as `<hex address>:<hex port>`. The kernel prints every 32-bit
 * word of an address in the host's byte order: little-endian on x86-64 and arm64, so 127.0.0.1 is 0100007F.
 */

export type Protocol = 'tcp' | 'udp'

export interface ListeningSocket {
  protocol: Protocol
  /** The bound address as text: '0.0.0.0', '::', '127.0.0.1', '::1', '::ffff:127.0.0.1', … */
  address: string
  port: number
  /** Bound to 127.0.0.0/8, ::1 or ::ffff:127.x.x.x: only reachable from inside the namespace. */
  loopback: boolean
}

export interface DetectedPort {
  port: number
  protocol: Protocol
  /** Every socket on this port and protocol is bound to a loopback address. */
  loopbackOnly: boolean
}

/** TCP_LISTEN. */
const TCP_LISTEN = '0A'
/** TCP_CLOSE, which for UDP means bound but not connected to a peer. */
const UDP_UNCONNECTED = '07'
/**
 * Docker's embedded DNS server listens on this address (TCP and UDP, on random ports) inside every container on a
 * user-defined network: those sockets are Docker's, not the app's.
 */
const DOCKER_DNS = '127.0.0.11'

/** The bytes of a hex address, each 32-bit word reversed (little-endian); null when it is not one of `family`. */
function addressBytes(hex: string, family: 4 | 6): number[] | null {
  if (hex.length !== (family === 4 ? 8 : 32) || !/^[0-9A-Fa-f]+$/.test(hex)) return null
  const bytes: number[] = []
  for (let w = 0; w < hex.length; w += 8)
    for (let b = 6; b >= 0; b -= 2) bytes.push(Number.parseInt(hex.slice(w + b, w + b + 2), 16))
  return bytes
}

const isMappedIpv4 = (b: number[]): boolean =>
  b.length === 16 && b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff

function isLoopback(b: number[]): boolean {
  if (b.length === 4) return b[0] === 127
  if (isMappedIpv4(b)) return b[12] === 127
  return b.slice(0, 15).every((x) => x === 0) && b[15] === 1
}

/** IPv4 dotted; IPv6 with its longest run of two or more zero groups shortened to '::' (RFC 5952). */
function addressText(b: number[]): string {
  if (b.length === 4) return b.join('.')
  if (isMappedIpv4(b)) return `::ffff:${b.slice(12).join('.')}`
  const groups = Array.from({ length: 8 }, (_, i) =>
    (((b[2 * i] ?? 0) << 8) | (b[2 * i + 1] ?? 0)).toString(16),
  )
  let best = { at: -1, len: 1 }
  for (let i = 0; i < 8; i++) {
    let j = i
    while (j < 8 && groups[j] === '0') j++
    if (j - i > best.len) best = { at: i, len: j - i }
    i = j
  }
  if (best.at < 0) return groups.join(':')
  return `${groups.slice(0, best.at).join(':')}::${groups.slice(best.at + best.len).join(':')}`
}

/**
 * The listening sockets in one /proc/net file: TCP sockets in LISTEN, and UDP sockets that are bound with no peer.
 * Connections, Docker's DNS server, the header line and anything unreadable are skipped.
 */
export function parseProcNet(text: string, protocol: Protocol, family: 4 | 6): ListeningSocket[] {
  const out: ListeningSocket[] = []
  for (const line of text.split('\n')) {
    const [sl, local, remote, state] = line.trim().split(/\s+/)
    if (!sl || !/^\d+:$/.test(sl) || !local || !remote) continue
    if (protocol === 'tcp' ? state !== TCP_LISTEN : state !== UDP_UNCONNECTED || !/^0+:0+$/.test(remote))
      continue
    const [hex = '', portHex = ''] = local.split(':')
    const bytes = addressBytes(hex, family)
    const port = /^[0-9A-Fa-f]{4}$/.test(portHex) ? Number.parseInt(portHex, 16) : 0
    if (!bytes || port === 0) continue
    const address = addressText(bytes)
    if (address !== DOCKER_DNS) out.push({ protocol, address, port, loopback: isLoopback(bytes) })
  }
  return out
}

/** By port, TCP before UDP. */
export const byPort = (
  a: { port: number; protocol: Protocol },
  b: { port: number; protocol: Protocol },
): number => a.port - b.port || a.protocol.localeCompare(b.protocol)

/** One port per port and protocol (across IPv4, IPv6 and addresses), sorted by port, TCP before UDP. */
export function mergeListening(sockets: ListeningSocket[]): DetectedPort[] {
  const byKey = new Map<string, DetectedPort>()
  for (const s of sockets) {
    const key = `${s.port}/${s.protocol}`
    const seen = byKey.get(key)
    if (seen) seen.loopbackOnly &&= s.loopback
    else byKey.set(key, { port: s.port, protocol: s.protocol, loopbackOnly: s.loopback })
  }
  return [...byKey.values()].sort(byPort)
}

const FILES = new Map<string, { protocol: Protocol; family: 4 | 6 }>([
  ['tcp', { protocol: 'tcp', family: 4 }],
  ['tcp6', { protocol: 'tcp', family: 6 }],
  ['udp', { protocol: 'udp', family: 4 }],
  ['udp6', { protocol: 'udp', family: 6 }],
])

/**
 * A shell script that prints the four files, each after a line `== <name>`. A file that does not exist (IPv6 turned
 * off in the namespace) prints nothing.
 */
export const PROC_NET_SCRIPT = `for f in ${[...FILES.keys()].join(' ')}; do
  echo "== $f"; cat "/proc/net/$f" 2>/dev/null
done`

/** The ports in the output of PROC_NET_SCRIPT. */
export function parseProcNetDump(output: string): DetectedPort[] {
  const sockets: ListeningSocket[] = []
  for (const part of output.split(/^== /m).slice(1)) {
    const nl = part.indexOf('\n')
    const file = FILES.get((nl < 0 ? part : part.slice(0, nl)).trim())
    if (file && nl >= 0) sockets.push(...parseProcNet(part.slice(nl + 1), file.protocol, file.family))
  }
  return mergeListening(sockets)
}
