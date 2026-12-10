import { existsSync, readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { cidrContainsIp, cidrOverlaps } from '@space-station/shared'
import type { Harness } from './harness.ts'

// Address blocks for Docker tests of network settings: a 10.x.y.0/24 with a random x and y, checked first against
// every network Docker has (Space station's or not, Docker Desktop's own included), the host's interfaces and, on
// Linux, its routes, and the settings of the test's instance: the server's own check (networks.check) says the same.

/** The host's IPv4 addresses: a block must not hold one, or the host would route it to the Docker network. */
const hostAddresses = (): string[] =>
  Object.values(networkInterfaces())
    .flat()
    .flatMap((i) => (i && i.family === 'IPv4' ? [i.address] : []))

/** A /proc/net/route field: a little-endian hex IPv4 address, dotted. */
const routeAddress = (hex: string) =>
  [0, 8, 16, 24].map((shift) => Math.floor(Number.parseInt(hex, 16) / 2 ** shift) % 256).join('.')

/**
 * On Linux, the blocks the host routes (a VPN's, say; not the default route): a bridge on one would take the host's
 * traffic for it. Docker Desktop's bridges live in its VM, and the host has no /proc/net/route.
 */
function hostRoutes(): string[] {
  if (!existsSync('/proc/net/route')) return []
  return readFileSync('/proc/net/route', 'utf8')
    .split('\n')
    .slice(1)
    .flatMap((line) => {
      const fields = line.trim().split(/\s+/)
      const [destination, mask] = [fields[1], fields[7]]
      if (!destination || !mask) return []
      const bits = routeAddress(mask)
        .split('.')
        .reduce((n, part) => n + Number(part).toString(2).replaceAll('0', '').length, 0)
      return bits === 0 ? [] : [`${routeAddress(destination)}/${bits}`]
    })
}

/**
 * A 10.x.y.0/24 no Docker network, no host address or route and no block in `taken` overlaps, checked by the server
 * too.
 */
export async function freeBlock(h: Harness, taken: string[]): Promise<string> {
  const { docker } = h.panel.app.docker.get()
  const routes = hostRoutes()
  for (let attempt = 0; attempt < 50; attempt++) {
    const block = `10.${100 + Math.floor(Math.random() * 150)}.${Math.floor(Math.random() * 256)}.0/24`
    const used = (await docker.listNetworks()).flatMap((n) =>
      (n.IPAM?.Config ?? []).flatMap((c) => (c.Subnet ? [c.Subnet] : [])),
    )
    if ([...used, ...taken, ...routes].some((s) => cidrOverlaps(block, s))) continue
    if (hostAddresses().some((ip) => cidrContainsIp(block, ip))) continue
    if ((await h.api.networks.check.query({ kind: 'shared', settings: { subnet: block } })).length) continue
    return block
  }
  throw new Error('no free 10.x.y.0/24 block found')
}
