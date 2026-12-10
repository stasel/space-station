/**
 * The address settings of a project network and a shared network, and their rules: one copy for the browser, which
 * shows problems while the user types, and the server, which refuses what breaks them (apps/server/src/engine/
 * networks.ts adds what only it can see: overlaps with Docker's networks, other settings and the server's LAN IP).
 *
 * The user types one IPv4 block. Space station splits it in two halves (splitSubnet): the lower half is the network's
 * own (`p-<project>`, `s-<network>`: the containers' addresses), the upper half goes to its private-names twin
 * (`…_names`, internal, which carries the private DNS names). Services talk to each other over the twin, so a block
 * that left the twin to Docker would not hold the addresses services reach each other at. No subnet: Docker picks the
 * addresses of both, as before these settings existed.
 *
 * Addresses are 32-bit numbers kept as plain (unsigned) numbers: JavaScript's bitwise operators are signed, so this
 * file divides and multiplies instead.
 */
import { z } from 'zod'

/** Settings as stored and as the forms send them; every field is optional, and empty means "not set". */
export const networkSettingsSchema = z.object({
  /** The block the user typed, `10.20.0.0/24`: the lower half for the network, the upper for its names twin. */
  subnet: z.string().trim().max(40).optional(),
  /** The network's gateway, an address of the lower half. Docker picks the first one when not set. */
  gateway: z.string().trim().max(40).optional(),
  /** Shared networks only: the block, inside the lower half, Docker gives containers their addresses from. */
  ipRange: z.string().trim().max(40).optional(),
  /**
   * Shared networks only: Docker's Internal: the network has no route out (no default route for its containers
   * through it). Docker still gives it its gateway address.
   */
  internal: z.boolean().optional(),
})
export type NetworkSettings = z.infer<typeof networkSettingsSchema>

/** A project network takes a subnet and a gateway: its containers' traffic out goes through it. */
export const projectNetworkSettingsSchema = networkSettingsSchema.pick({ subnet: true, gateway: true })

export type NetworkKind = 'project' | 'shared'

/**
 * The settings without empty fields, and without those `kind` does not take: what is stored, compared and shown.
 * `{}` is "Docker picks everything".
 */
export function cleanNetworkSettings(s: NetworkSettings, kind: NetworkKind): NetworkSettings {
  const out: NetworkSettings = {}
  const subnet = s.subnet?.trim()
  const gateway = s.gateway?.trim()
  const ipRange = s.ipRange?.trim()
  if (subnet) out.subnet = subnet
  if (gateway) out.gateway = gateway
  if (kind === 'shared') {
    if (ipRange) out.ipRange = ipRange
    if (s.internal) out.internal = true
  }
  return out
}

/** Whether two cleaned settings are the same. */
export const sameNetworkSettings = (a: NetworkSettings, b: NetworkSettings): boolean =>
  a.subnet === b.subnet && a.gateway === b.gateway && a.ipRange === b.ipRange && !!a.internal === !!b.internal

// ── IPv4 ─────────────────────────────────────────────────────────────────────

const OCTET = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/

/** A dotted IPv4 address as a number, or null: four decimal parts 0–255, without leading zeros. */
export function parseIpv4(text: string): number | null {
  const parts = text.split('.')
  if (parts.length !== 4 || !parts.every((p) => OCTET.test(p))) return null
  return parts.reduce((n, p) => n * 256 + Number(p), 0)
}

export function formatIpv4(n: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.')
}

/** An IPv4 block: its first address and its prefix length. */
export interface Cidr {
  address: number
  prefix: number
}

/** `a.b.c.d/n` (n 0–32), or null. The address need not be the block's first: see isAligned. */
export function parseCidr(text: string): Cidr | null {
  const m = /^([0-9.]+)\/(\d{1,2})$/.exec(text.trim())
  if (!m) return null
  const address = parseIpv4(m[1] ?? '')
  const prefix = Number(m[2])
  if (address === null || prefix > 32 || String(prefix) !== m[2]) return null
  return { address, prefix }
}

export const formatCidr = (c: Cidr): string => `${formatIpv4(c.address)}/${c.prefix}`

/** How many addresses a block of this prefix holds. */
const blockSize = (prefix: number): number => 2 ** (32 - prefix)

/** The block a CIDR names: its address rounded down to the block's first. */
export function cidrBlock(c: Cidr): Cidr {
  const size = blockSize(c.prefix)
  return { address: Math.floor(c.address / size) * size, prefix: c.prefix }
}

/** Whether the address is the block's first, as Docker wants a subnet written (`10.20.0.0/24`, not `10.20.0.5/24`). */
export const isAligned = (c: Cidr): boolean => cidrBlock(c).address === c.address

const range = (c: Cidr | string): [number, number] | null => {
  const parsed = typeof c === 'string' ? parseCidr(c) : c
  if (!parsed) return null
  const b = cidrBlock(parsed)
  return [b.address, b.address + blockSize(b.prefix) - 1]
}

/** Whether two blocks share an address; false when one of them is not a block. */
export function cidrOverlaps(a: Cidr | string, b: Cidr | string): boolean {
  const ra = range(a)
  const rb = range(b)
  return !!ra && !!rb && ra[0] <= rb[1] && rb[0] <= ra[1]
}

/** Whether `inner` lies entirely inside `outer`. */
export function cidrContains(outer: Cidr | string, inner: Cidr | string): boolean {
  const ro = range(outer)
  const ri = range(inner)
  return !!ro && !!ri && ro[0] <= ri[0] && ri[1] <= ro[1]
}

/** Whether the block holds the address; false when either cannot be read. */
export function cidrContainsIp(c: Cidr | string, ip: string | number): boolean {
  const r = range(c)
  const n = typeof ip === 'number' ? ip : parseIpv4(ip)
  return !!r && n !== null && r[0] <= n && n <= r[1]
}

// ── the block and its halves ─────────────────────────────────────────────────

/** The largest block a subnet may be. */
export const SUBNET_MIN_PREFIX = 8
/** The smallest: a /26 has 64 addresses, so each half has 32 (30 for containers after the block's own two). */
export const SUBNET_MAX_PREFIX = 26

/** The two halves of a block: the network's own and its private-names twin's. */
export interface SubnetHalves {
  /** The lower half: the network's (`p-shop`, `s-data`), where containers get their addresses. */
  containers: string
  /** The upper half: its `_names` twin's, where the private DNS names lead. */
  names: string
}

/**
 * The halves of an aligned block (`10.20.0.0/24` → `10.20.0.0/25` and `10.20.0.128/25`); null for anything that is
 * not one, or a block too small to split (/32).
 */
export function splitSubnet(block: string): SubnetHalves | null {
  const c = parseCidr(block)
  if (!c || !isAligned(c) || c.prefix >= 32) return null
  const prefix = c.prefix + 1
  return {
    containers: formatCidr({ address: c.address, prefix }),
    names: formatCidr({ address: c.address + blockSize(prefix), prefix }),
  }
}

/** The private ranges (RFC 1918): blocks outside them are addresses of the internet. */
export const PRIVATE_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'] as const

/** Blocks no network can use, with why. */
const RESERVED: readonly [string, string][] = [
  ['0.0.0.0/8', 'is reserved for "this network"'],
  ['127.0.0.0/8', 'is for loopback addresses'],
  ['169.254.0.0/16', 'is for link-local addresses'],
  ['224.0.0.0/4', 'is for multicast'],
  ['240.0.0.0/4', 'is reserved'],
]

export type NetworkField = 'subnet' | 'gateway' | 'ipRange'

/** A problem with network settings: an `error` refuses the save, a `warning` only says so. */
export interface NetworkProblem {
  field: NetworkField
  level: 'error' | 'warning'
  message: string
}

const error = (field: NetworkField, message: string): NetworkProblem => ({ field, level: 'error', message })

/**
 * What is wrong with the settings by their own rules, in words, per field:
 * - the subnet is an IPv4 block written from its first address, from /8 to /26 (the halves need room), not a reserved
 *   one; outside the private ranges it is a warning (internet addresses in it are no longer reachable from the
 *   network's containers);
 * - the gateway and the IP range need a subnet, and lie inside the containers' half; the gateway is neither that
 *   half's first address (the block's own) nor its last (broadcast); the IP range is a block written from its first
 *   address.
 * Settings are cleaned first (cleanNetworkSettings), so empty fields are not set.
 */
export function networkSettingsProblems(input: NetworkSettings, kind: NetworkKind): NetworkProblem[] {
  const s = cleanNetworkSettings(input, kind)
  const out: NetworkProblem[] = []
  let halves: SubnetHalves | null = null
  if (s.subnet !== undefined) {
    const c = parseCidr(s.subnet)
    if (!c) out.push(error('subnet', 'Write the subnet as an IPv4 block, such as 10.20.0.0/24'))
    else if (c.prefix < SUBNET_MIN_PREFIX || c.prefix > SUBNET_MAX_PREFIX)
      out.push(
        error(
          'subnet',
          `Use a block from /${SUBNET_MIN_PREFIX} to /${SUBNET_MAX_PREFIX}: it is split in two halves, and a /${SUBNET_MAX_PREFIX} leaves 32 addresses for each`,
        ),
      )
    else if (!isAligned(c))
      out.push(
        error(
          'subnet',
          `${s.subnet} does not start at the first address of its block: use ${formatCidr(cidrBlock(c))}`,
        ),
      )
    else {
      const reserved = RESERVED.find(([block]) => cidrOverlaps(block, c))
      if (reserved)
        out.push(error('subnet', `${reserved[0]} ${reserved[1]}: pick a private block such as 10.20.0.0/24`))
      else {
        halves = splitSubnet(s.subnet)
        if (!PRIVATE_RANGES.some((p) => cidrContains(p, c)))
          out.push({
            field: 'subnet',
            level: 'warning',
            message: `Not inside a private range (${PRIVATE_RANGES.join(', ')}): containers on this network can no longer reach the internet addresses in it`,
          })
      }
    }
  }
  const needsSubnet = (field: NetworkField, why: string) =>
    out.push(error(field, `Set a subnet first: ${why}`))

  if (s.gateway !== undefined) {
    const ip = parseIpv4(s.gateway)
    if (s.subnet === undefined)
      needsSubnet('gateway', 'without one, Docker picks the addresses and the gateway')
    else if (ip === null)
      out.push(error('gateway', 'Write the gateway as an IPv4 address, such as 10.20.0.1'))
    else if (halves) {
      const half = parseCidr(halves.containers) as Cidr
      const last = half.address + blockSize(half.prefix) - 1
      if (!cidrContainsIp(half, ip))
        out.push(error('gateway', `Use an address of the containers' half, ${halves.containers}`))
      else if (ip === half.address)
        out.push(
          error(
            'gateway',
            `${s.gateway} is the address of the block itself: use one after it, such as ${formatIpv4(ip + 1)}`,
          ),
        )
      else if (ip === last)
        out.push(
          error(
            'gateway',
            `${s.gateway} is the broadcast address of ${halves.containers}: use one before it`,
          ),
        )
    }
  }

  if (s.ipRange !== undefined) {
    const c = parseCidr(s.ipRange)
    if (s.subnet === undefined) needsSubnet('ipRange', 'the IP range is a part of it')
    else if (!c) out.push(error('ipRange', 'Write the IP range as an IPv4 block, such as 10.20.0.64/26'))
    else if (!isAligned(c))
      out.push(
        error(
          'ipRange',
          `${s.ipRange} does not start at the first address of its block: use ${formatCidr(cidrBlock(c))}`,
        ),
      )
    else if (halves && !cidrContains(halves.containers, c))
      out.push(error('ipRange', `Use a block inside the containers' half, ${halves.containers}`))
  }
  return out
}

/** The halves of the settings' subnet, when it has a valid one. */
export function settingsHalves(s: NetworkSettings): SubnetHalves | null {
  return s.subnet ? splitSubnet(s.subnet.trim()) : null
}
