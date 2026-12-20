import { isIP, isIPv4, isIPv6 } from 'node:net'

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

/** An IPv6 address as its eight groups, without leading zeros: `2001:db8::1` → 2001 db8 0 0 0 0 0 1. */
function ipv6Groups(ip: string): string[] {
  let text = ip
  // a trailing IPv4 part (`64:ff9b::192.0.2.1`) is the last two groups
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number]
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head = '', tail] = text.split('::')
  const front = head ? head.split(':') : []
  const back = tail ? tail.split(':') : []
  const gap = tail === undefined ? [] : Array<string>(8 - front.length - back.length).fill('0')
  return [...front, ...gap, ...back].map((g) => Number.parseInt(g, 16).toString(16))
}

/**
 * What the sign-in limits count an address under: an IPv4 address as itself, also when it arrives IPv4-mapped
 * (`::ffff:192.0.2.1`), and an IPv6 address by its /64. One home or server gets a whole /64 and can send from any
 * address in it, so counting single IPv6 addresses would give one attacker 2^64 fresh budgets.
 */
export function addressKey(ip: string): string {
  const text = ip.trim().toLowerCase().replace(/%.*$/, '')
  if (isIPv4(text)) return text
  if (!isIPv6(text)) return text
  const groups = ipv6Groups(text)
  if (groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    const [hi = 0, lo = 0] = groups.slice(6).map((g) => Number.parseInt(g, 16))
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.')
  }
  return `${groups.slice(0, 4).join(':')}::/64`
}

/**
 * A fixed-window limiter for login and setup attempts. A key's window starts with its first attempt, and every
 * window is as long, so the map's order (insertion) is the order the windows end in: expired keys are dropped from
 * its front as they come due, a constant cost per attempt however many addresses a flood brings. (A key whose window
 * ended behind a live one, as when the clock steps back, starts over when it is next hit.) Past `maxKeys` the oldest
 * key is dropped early, which only bounds memory: a flood of that many addresses per window gains little.
 *
 * With `minSources` above 1, `hit` also takes where the attempt came from, and a key is refused only once its
 * attempts in the window came from at least that many sources: the per-account limit, so that one address, which
 * its own limits already hold back, can't use it up alone and lock everyone else out.
 */
export class RateLimiter {
  readonly #hits = new Map<string, { count: number; resetAt: number; sources: Set<string> }>()
  readonly #max: number
  readonly #windowMs: number
  readonly #maxKeys: number
  readonly #minSources: number

  constructor(max: number, windowMs: number, { maxKeys = 100_000, minSources = 1 } = {}) {
    this.#max = max
    this.#windowMs = windowMs
    this.#maxKeys = maxKeys
    this.#minSources = minSources
  }

  /** Counts an attempt. Returns the seconds to wait (at least 1), or 0 when the attempt may go ahead. */
  hit(key: string, source = ''): number {
    const t = Date.now()
    for (const [k, v] of this.#hits) {
      if (v.resetAt > t) break
      this.#hits.delete(k)
    }
    let entry = this.#hits.get(key)
    if (entry && entry.resetAt <= t) {
      this.#hits.delete(key)
      entry = undefined
    }
    if (!entry) {
      entry = { count: 0, resetAt: t + this.#windowMs, sources: new Set() }
      this.#hits.set(key, entry)
      if (this.#hits.size > this.#maxKeys) {
        const oldest = this.#hits.keys().next()
        if (!oldest.done) this.#hits.delete(oldest.value)
      }
    }
    entry.count++
    // only whether there are enough is asked, so the set never grows past that
    if (entry.sources.size < this.#minSources) entry.sources.add(source)
    if (entry.count <= this.#max || entry.sources.size < this.#minSources) return 0
    return Math.max(1, Math.ceil((entry.resetAt - t) / 1000))
  }

  reset(key: string): void {
    this.#hits.delete(key)
  }

  /** How many keys it holds now (for tests). */
  get size(): number {
    return this.#hits.size
  }
}

/**
 * Caps work of one kind that runs at once: password checks, each argon2id with 64 MiB and one thread of libuv's
 * pool (4 threads), which file access and DNS lookups wait on too. Past `max` running, a call waits in line; past
 * `queue` waiting, `run` refuses it (null) unless it has `priority`, which also puts it at the front of the line.
 */
export class WorkLimiter {
  #running = 0
  readonly #waiting: (() => void)[] = []
  readonly #max: number
  readonly #queue: number

  constructor(max: number, queue: number) {
    this.#max = max
    this.#queue = queue
  }

  async run<T>(work: () => Promise<T>, { priority = false }: { priority?: boolean } = {}): Promise<T | null> {
    if (this.#running < this.#max) this.#running++
    else {
      if (!priority && this.#waiting.length >= this.#queue) return null
      // the slot is handed over by the call that ends (below), so #running stays as it is
      await new Promise<void>((resolve) => {
        if (priority) this.#waiting.unshift(resolve)
        else this.#waiting.push(resolve)
      })
    }
    try {
      return await work()
    } finally {
      const next = this.#waiting.shift()
      if (next) next()
      else this.#running--
    }
  }
}
