import { isIP } from 'node:net'

/** "[::1]:3000" → "::1", "station.example.com:443" → "station.example.com" */
export function hostnameOf(hostHeader: string | undefined): string {
  if (!hostHeader) return ''
  const h = hostHeader.trim().toLowerCase()
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']'))
  const colon = h.lastIndexOf(':')
  return colon !== -1 && h.indexOf(':') === colon ? h.slice(0, colon) : h
}

/**
 * DNS-rebinding defense: a request must name the panel by an IP address, localhost, or a hostname the
 * panel was configured with. A rebinding attacker's page always sends its own domain as Host.
 */
export function isAllowedHost(hostHeader: string | undefined, extra: ReadonlySet<string>): boolean {
  const host = hostnameOf(hostHeader)
  if (!host) return false
  if (isIP(host)) return true
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  return extra.has(host)
}

/**
 * CSRF / cross-site WebSocket defense for state-changing requests and WebSocket upgrades:
 * the Origin must be this exact origin and, when the browser sends it, Sec-Fetch-Site must be same-origin.
 */
export function checkSameOrigin(
  headers: Record<string, string | string[] | undefined>,
  proto: string,
): string | null {
  const origin = headers.origin
  const host = headers.host
  if (typeof origin !== 'string' || typeof host !== 'string') return 'Missing Origin header'
  if (origin !== `${proto}://${host}`) return `Origin ${origin} does not match ${proto}://${host}`
  const site = headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin') return `Sec-Fetch-Site is ${String(site)}`
  return null
}

/** A fixed-window limiter for login and setup attempts. */
export class RateLimiter {
  readonly #hits = new Map<string, { count: number; resetAt: number }>()
  readonly #max: number
  readonly #windowMs: number

  constructor(max: number, windowMs: number) {
    this.#max = max
    this.#windowMs = windowMs
  }

  /** Returns the seconds to wait, or 0 when the attempt may go ahead. */
  hit(key: string): number {
    const t = Date.now()
    const entry = this.#hits.get(key)
    if (!entry || entry.resetAt <= t) {
      this.#hits.set(key, { count: 1, resetAt: t + this.#windowMs })
      if (this.#hits.size > 10_000) for (const [k, v] of this.#hits) if (v.resetAt <= t) this.#hits.delete(k)
      return 0
    }
    entry.count++
    return entry.count > this.#max ? Math.ceil((entry.resetAt - t) / 1000) : 0
  }

  reset(key: string): void {
    this.#hits.delete(key)
  }
}
