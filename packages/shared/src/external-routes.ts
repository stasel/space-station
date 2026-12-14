import { z } from 'zod'
import { idSchema, subdomainSchema } from './ids.ts'

/**
 * Hostnames the proxy forwards to an address outside Docker: a device or server on the LAN, such as a second Pi-hole
 * or a UniFi controller in a VM. The code calls them external routes; the Domains page calls them LAN hosts.
 */

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** Whether `host` is a DNS name of LAN-style labels (kuma, kuma.lan): letters, digits and dashes, dot-separated. */
function isHostname(host: string): boolean {
  return host.length <= 253 && host.split('.').every((l) => HOST_LABEL_RE.test(l))
}

const isIpv4 = (s: string) => z.ipv4().safeParse(s).success
const isIpv6 = (s: string) => z.ipv6().safeParse(s).success

/**
 * A target as Caddy dials it, `host:port`: an IPv4 address, a bracketed IPv6 address or a hostname, and a port.
 * Lowercase. Null when it is not one.
 */
export function normalizeExternalTarget(input: string): string | null {
  const m = /^(\[[^\]]+\]|[^:[\]]+):(\d{1,5})$/.exec(input.trim().toLowerCase())
  if (!m?.[1] || !m[2]) return null
  const port = Number(m[2])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  const host = m[1]
  if (host.startsWith('[')) return isIpv6(host.slice(1, -1)) ? `${host}:${port}` : null
  // all digits and dots: an IPv4 address or nothing (999.1.1.1 is not a hostname either)
  if (/^[\d.]+$/.test(host)) return isIpv4(host) ? `${host}:${port}` : null
  return isHostname(host) ? `${host}:${port}` : null
}

/** The host of a `host:port` target, without the brackets of an IPv6 address. */
const hostOf = (target: string) => target.slice(0, target.lastIndexOf(':')).replace(/^\[(.*)\]$/, '$1')

/**
 * Why a target (as normalizeExternalTarget leaves it) can never be a device on the LAN: the proxy dials it from its
 * own container, where loopback and unspecified addresses are that container itself (and a request to its own port
 * would come straight back to the same route, again and again). Null when it can be.
 */
export function externalTargetProblem(target: string): string | null {
  const host = hostOf(target)
  const own =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^(127|0)\./.test(host) ||
    ['::1', '::', '0:0:0:0:0:0:0:1', '0:0:0:0:0:0:0:0'].includes(host) ||
    /^::ffff:(127\.|0\.|7f[0-9a-f]{2}:|0:)/.test(host)
  return own
    ? `${host} is the proxy's own container, not your LAN. For an app on this server, use the server's LAN IP or host.docker.internal.`
    : null
}

/**
 * What someone types or pastes as a target, made a target: `10.0.1.11:80`, or a URL such as `http://10.0.1.7` or
 * `https://10.0.1.20:8443/` (the scheme gives the port when there is none, and says whether it speaks HTTPS). `tls`
 * is null when no scheme said. Null when it is neither.
 */
export function parseExternalTarget(input: string): { target: string; tls: boolean | null } | null {
  const s = input.trim()
  const url = /^(https?):\/\/([^/?#]+)\/?$/i.exec(s)
  if (url?.[1] && url[2]) {
    const tls = url[1].toLowerCase() === 'https'
    const authority = url[2]
    const hasPort = /^\[[^\]]+\]:\d+$/.test(authority) || /^[^:[\]]+:\d+$/.test(authority)
    const target = normalizeExternalTarget(hasPort ? authority : `${authority}:${tls ? 443 : 80}`)
    return target ? { target, tls } : null
  }
  const target = normalizeExternalTarget(s)
  return target ? { target, tls: null } : null
}

export const externalTargetSchema = z
  .string()
  .max(300)
  .transform((s, ctx) => {
    const t = normalizeExternalTarget(s)
    const problem = t ? externalTargetProblem(t) : 'Use host:port, e.g. 10.0.1.11:80'
    if (t && !problem) return t
    ctx.addIssue({ code: 'custom', message: problem ?? 'Use host:port, e.g. 10.0.1.11:80' })
    return z.NEVER
  })

export const externalRouteInputSchema = z.object({
  domainId: idSchema,
  subdomain: subdomainSchema,
  target: externalTargetSchema,
  /** The target speaks HTTPS; the proxy does not verify its certificate (LAN devices have self-signed ones). */
  upstreamTls: z.boolean().default(false),
})
export type ExternalRouteInput = z.input<typeof externalRouteInputSchema>
