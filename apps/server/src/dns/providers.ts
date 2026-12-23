/**
 * DNS providers for ACME DNS-01. Each adapter knows how to check a token, list the zones it can edit, and which
 * Caddy DNS module (compiled into the managed Caddy image) uses it.
 */

import { randomBytes } from 'node:crypto'

export const DNS_PROVIDER_IDS = ['digitalocean', 'cloudflare'] as const
export type DnsProviderId = (typeof DNS_PROVIDER_IDS)[number]

export interface TokenCheck {
  ok: boolean
  message: string
}

export interface DnsProvider {
  id: DnsProviderId
  name: string
  /** How to create a suitable token, shown next to the token field. */
  tokenHelp: string
  docsUrl: string
  /** Reads the zones, then creates and deletes a throwaway TXT record in the first one, as DNS-01 does. */
  test(token: string, signal?: AbortSignal): Promise<TokenCheck>
  listZones(token: string, signal?: AbortSignal): Promise<string[]>
  /** The `provider` object of Caddy's dns challenge config. */
  caddyProvider(token: string): Record<string, unknown>
}

const TIMEOUT_MS = 15_000

interface ApiResult {
  status: number
  body: unknown
}

async function getJson(
  url: string,
  token: string,
  signal?: AbortSignal,
  init: { method?: 'POST' | 'DELETE'; body?: unknown } = {},
): Promise<ApiResult> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const limit = signal ? AbortSignal.any([signal, timeout]) : timeout
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'user-agent': 'space-station',
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: limit,
  })
  let body: unknown = null
  try {
    body = await res.json()
  } catch {
    // the time ran out, or the request was cancelled, while the body came in: no answer, not an empty one
    limit.throwIfAborted()
    // non-JSON error page, or no body (204)
  }
  return { status: res.status, body }
}

/**
 * Said of a 200 whose body is no JSON (a captive portal's page, say): read as an answer, it would be an account
 * without zones, and a token nobody checked would pass.
 */
const unreadable = (provider: string) => `${provider} answered without a readable body`

function why(err: unknown): string {
  const e = err as Error & { cause?: { code?: string } }
  return e.cause?.code ?? (e.name === 'TimeoutError' ? 'timed out' : e.message)
}

function networkError(err: unknown): TokenCheck {
  return { ok: false, message: `Could not reach the provider: ${why(err)}` }
}

const refused = (status: number) => status === 401 || status === 403
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** The provider's own words for a failed request, if its body has them. */
function reason(body: unknown): string {
  const b = body as { message?: unknown; errors?: { message?: unknown }[] } | null
  const m = b?.errors?.[0]?.message ?? b?.message
  return typeof m === 'string' && m ? `: ${m}` : ''
}

/** The names that are neither one of the zones nor under one, so a token for those zones cannot prove them. */
export function uncoveredDomains(zones: readonly string[], names: readonly string[]): string[] {
  const norm = (s: string) => s.toLowerCase().replace(/\.$/, '')
  const zs = zones.map(norm)
  return names.filter((n) => {
    const name = norm(n)
    return !zs.some((z) => name === z || name.endsWith(`.${z}`))
  })
}

interface WriteProbe {
  provider: string
  zone: string
  /** What to give the token at the provider when it may not write records. */
  scopeHint: string
  /** The test's request signal: checked before the record is created, and not passed on after that. */
  signal: AbortSignal | undefined
  /**
   * Creates a TXT record with this name (relative to the zone); answers its id, or null when it was not created. Gets
   * no request signal: a cancel during it would lose the id of a record the provider may already have made.
   */
  create(name: string): Promise<{ status: number; id: string | null; body: unknown }>
  /** Deletes the record again. Gets no request signal: a cancelled test must still clean up. */
  remove(id: string): Promise<ApiResult>
}

/**
 * DNS-01 creates a TXT record and deletes it again, so the token test does too: a random name in one zone the token
 * sees. The record is always deleted again (in `finally`). Answers null when both worked.
 */
async function writeProbe(p: WriteProbe): Promise<TokenCheck | null> {
  const name = `_space-station-key-test-${randomBytes(4).toString('hex')}`
  const fqdn = `${name}.${p.zone}`
  let id: string | null = null
  let removed: ApiResult | Error | null = null
  p.signal?.throwIfAborted()
  try {
    const c = await p.create(name)
    id = c.id
    if (refused(c.status))
      return {
        ok: false,
        message: `The token can read ${p.zone} but cannot create DNS records in it (${c.status}). ${p.scopeHint}`,
      }
    if (!id)
      return {
        ok: false,
        message: `${p.provider} answered ${c.status} to creating a test record in ${p.zone}${reason(c.body)}`,
      }
  } finally {
    if (id) removed = await p.remove(id).catch((err: unknown) => err as Error)
  }
  if (removed instanceof Error)
    return {
      ok: false,
      message: `Could not delete the test record ${fqdn} (${why(removed)}). Delete it by hand.`,
    }
  if (removed && refused(removed.status))
    return {
      ok: false,
      message: `The token can create DNS records in ${p.zone} but cannot delete them (${removed.status}). ${p.scopeHint} Then delete the TXT record ${fqdn} by hand.`,
    }
  // 404: already gone
  if (removed && removed.status >= 300 && removed.status !== 404)
    return {
      ok: false,
      message: `${p.provider} answered ${removed.status} to deleting the test record ${fqdn}${reason(removed.body)}. Delete it by hand.`,
    }
  return null
}

const PROBE_TEXT = 'Space station key test'

const digitalocean: DnsProvider = {
  id: 'digitalocean',
  name: 'DigitalOcean',
  tokenHelp:
    'API → Tokens → Generate New Token. Choose Custom Scopes and tick "domain" (create, read, update, delete). The token needs no other scopes.',
  docsUrl: 'https://docs.digitalocean.com/reference/api/create-personal-access-token/',
  async test(token, signal) {
    try {
      const r = await getJson('https://api.digitalocean.com/v2/domains?per_page=1', token, signal)
      if (r.status === 401)
        return {
          ok: false,
          message: 'DigitalOcean rejected the token (401). Check it was copied completely.',
        }
      if (r.status === 403) return { ok: false, message: 'The token lacks the domain scopes (403).' }
      if (r.status !== 200) return { ok: false, message: `DigitalOcean answered ${r.status}` }
      const body = r.body as { meta?: { total?: number }; domains?: { name?: string }[] } | null
      if (!body) return { ok: false, message: unreadable('DigitalOcean') }
      const count = plural(body.meta?.total ?? 0, 'domain')
      const zone = body.domains?.[0]?.name
      if (!zone)
        return {
          ok: true,
          message: `Token can read domains (${count} in the account); writing records is checked once it has one`,
        }
      const records = `https://api.digitalocean.com/v2/domains/${encodeURIComponent(zone)}/records`
      const problem = await writeProbe({
        provider: 'DigitalOcean',
        zone,
        scopeHint: 'Give it the domain create, read, update and delete scopes.',
        signal,
        async create(name) {
          const c = await getJson(records, token, undefined, {
            method: 'POST',
            body: { type: 'TXT', name, data: PROBE_TEXT, ttl: 30 },
          })
          const id = (c.body as { domain_record?: { id?: number } } | null)?.domain_record?.id
          return {
            status: c.status,
            id: c.status < 300 && id !== undefined ? String(id) : null,
            body: c.body,
          }
        },
        remove: (id) =>
          getJson(`${records}/${encodeURIComponent(id)}`, token, undefined, { method: 'DELETE' }),
      })
      return (
        problem ?? { ok: true, message: `Token works; ${count} in the account, records writable in ${zone}` }
      )
    } catch (err) {
      return networkError(err)
    }
  },
  async listZones(token, signal) {
    const out: string[] = []
    for (let page = 1; page <= 10; page++) {
      const r = await getJson(
        `https://api.digitalocean.com/v2/domains?per_page=200&page=${page}`,
        token,
        signal,
      )
      if (r.status !== 200) throw new Error(`DigitalOcean answered ${r.status}`)
      const body = r.body as {
        domains?: { name: string }[]
        links?: { pages?: { next?: string } }
      } | null
      if (!body) throw new Error(unreadable('DigitalOcean'))
      out.push(...(body.domains ?? []).map((d) => d.name))
      if (!body.links?.pages?.next) break
    }
    return out.sort()
  },
  caddyProvider: (token) => ({ name: 'digitalocean', auth_token: token }),
}

const cloudflare: DnsProvider = {
  id: 'cloudflare',
  name: 'Cloudflare',
  tokenHelp:
    'My Profile → API Tokens → Create Token → "Edit zone DNS" template. Zone → DNS → Edit, plus Zone → Zone → Read for all zones you use. An account API token (Manage Account → API Tokens) with the same permissions works too.',
  docsUrl: 'https://developers.cloudflare.com/fundamentals/api/get-started/create-token/',
  async test(token, signal) {
    try {
      const r = await getJson('https://api.cloudflare.com/client/v4/user/tokens/verify', token, signal)
      const body = r.body as {
        success?: boolean
        result?: { status?: string }
        errors?: { message: string }[]
      } | null
      const active = r.status === 200 && !!body?.success && body.result?.status === 'active'
      // An account-owned token (cfat_…, from Manage Account → API Tokens) is unknown to the user endpoint, which
      // calls it invalid, yet it works for the zones and records Caddy uses: the zones listing and the write probe
      // decide then. Cloudflare's own words come back only when the token cannot list zones either.
      const zones = await getJson('https://api.cloudflare.com/client/v4/zones?per_page=50', token, signal)
      if (zones.status !== 200) {
        if (active)
          return { ok: false, message: 'The token is active but cannot read zones (add Zone → Zone → Read)' }
        const status = body?.result?.status
        return {
          ok: false,
          message:
            body?.errors?.[0]?.message ??
            (status ? `The token is ${status}` : `Cloudflare answered ${r.status}`),
        }
      }
      const list = zones.body as {
        result?: { id?: string; name?: string }[]
        result_info?: { total_count?: number }
      } | null
      if (!list) return { ok: false, message: unreadable('Cloudflare') }
      const count = plural(list.result_info?.total_count ?? list.result?.length ?? 0, 'zone')
      const first = list.result?.find((z) => z.id && z.name)
      if (!first?.id || !first.name)
        return {
          ok: true,
          message: `Token is active (${count} visible); writing records is checked once it can see one`,
        }
      const zone = first.name
      const records = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(first.id)}/dns_records`
      const problem = await writeProbe({
        provider: 'Cloudflare',
        zone,
        scopeHint: 'Add Zone → DNS → Edit for the zones you use.',
        signal,
        async create(name) {
          const c = await getJson(records, token, undefined, {
            method: 'POST',
            body: { type: 'TXT', name: `${name}.${zone}`, content: `"${PROBE_TEXT}"`, ttl: 60 },
          })
          const id = (c.body as { result?: { id?: string } } | null)?.result?.id
          return { status: c.status, id: c.status < 300 && id ? id : null, body: c.body }
        },
        remove: (id) =>
          getJson(`${records}/${encodeURIComponent(id)}`, token, undefined, { method: 'DELETE' }),
      })
      return problem ?? { ok: true, message: `Token works; ${count} visible, records writable in ${zone}` }
    } catch (err) {
      return networkError(err)
    }
  },
  async listZones(token, signal) {
    const out: string[] = []
    for (let page = 1; page <= 20; page++) {
      const r = await getJson(
        `https://api.cloudflare.com/client/v4/zones?per_page=50&page=${page}`,
        token,
        signal,
      )
      if (r.status !== 200) throw new Error(`Cloudflare answered ${r.status}`)
      const body = r.body as { result?: { name: string }[]; result_info?: { total_pages?: number } } | null
      if (!body) throw new Error(unreadable('Cloudflare'))
      out.push(...(body.result ?? []).map((z) => z.name))
      if (page >= (body.result_info?.total_pages ?? 1)) break
    }
    return out.sort()
  },
  caddyProvider: (token) => ({ name: 'cloudflare', api_token: token }),
}

export const DNS_PROVIDERS: Record<DnsProviderId, DnsProvider> = { digitalocean, cloudflare }

export function dnsProvider(id: string): DnsProvider {
  const p = DNS_PROVIDERS[id as DnsProviderId]
  if (!p) throw new Error(`Unknown DNS provider ${id}`)
  return p
}
