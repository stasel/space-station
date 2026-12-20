/**
 * An anonymous client of the registries images come from, for the update checks (engine/updates.ts): the digest a tag
 * names now, a repository's tags, and when a tag's image was made. Docker Hub, GHCR, Quay, lscr.io, MCR and the others
 * all speak the same API (the OCI distribution spec), so one client serves them all.
 *
 * It never pulls. A tag's digest comes from a HEAD of its manifest, which Docker Hub does not count against its pull
 * rate limit; a GET does, and so does the daemon's own lookup (`/distribution/{name}/json`), which is why the daemon
 * is not asked. So when a tag was made comes, on Docker Hub, from Docker Hub's own API; only other registries are
 * sent a GET of a manifest, and of the small config blob it names, never of a layer. No credentials are ever sent: a
 * registry that wants a token gets an anonymous one from the realm its challenge names (HTTPS only), so a private
 * image answers "denied" and is simply not checked. Every request has a timeout, a body is read only up to a size,
 * and a tag list at most MAX_TAG_PAGES pages deep.
 */
import { createHash } from 'node:crypto'
import { normalizeImageRef, splitImageRef } from '@space-station/shared'
import { z } from 'zod'
import { hubTagPushedAt } from './hub.ts'

/** Where an image's tag lives: the registry's host, the repository on it and the tag. */
export interface RegistryTarget {
  /** The registry API's host (and port): registry-1.docker.io for Docker Hub. */
  host: string
  /** The repository on it: library/nginx for "nginx". */
  repository: string
  tag: string
}

export type RegistryErrorKind = 'not-found' | 'denied' | 'rate-limited' | 'unreachable' | 'invalid'

export class RegistryError extends Error {
  override name = 'RegistryError'
  readonly kind: RegistryErrorKind

  constructor(message: string, kind: RegistryErrorKind) {
    super(message)
    this.kind = kind
  }
}

const HUB_HOST = 'registry-1.docker.io'
/** Names of Docker Hub's own registry that an image reference may start with. */
const HUB_NAMES = new Set(['docker.io', 'index.docker.io', HUB_HOST])
/** A repository path as Docker's reference grammar allows it: lower-case components separated by slashes. */
const REPOSITORY_RE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/
const TAG_RE = /^\w[\w.-]{0,127}$/
/** A registry host: a name or an IPv4 address, with a port or without. */
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/

const TIMEOUT_MS = 10_000
/**
 * Pages of a tag list read at most, from its start and again from the current tag (engine/updates.ts): Docker Hub's
 * busiest repositories have a few thousand tags, a GHCR repository with a tag per commit tens of thousands.
 */
export const MAX_TAG_PAGES = 20
const TAG_PAGE_SIZE = 1000
/** A tag list page of 1000 tags is a few dozen KB; a manifest a few KB. */
const MAX_BODY_BYTES = 4 * 1024 * 1024

/** What a manifest HEAD asks for: a multi-platform index first, the digest local images record when pulled by tag. */
const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')
/** What a GET of one platform's manifest asks for, by its digest. */
const IMAGE_MANIFEST_ACCEPT = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')
const CONFIG_ACCEPT = [
  'application/vnd.oci.image.config.v1+json',
  'application/vnd.docker.container.image.v1+json',
  'application/json',
].join(', ')
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/
/**
 * A `created` before this is no date: reproducible builds write the epoch (ko, Nix, distroless) or another fixed
 * moment, and Docker images were not made before 2013.
 */
const FIRST_IMAGE_AT = Date.UTC(2013, 0, 1)

/**
 * The registry, repository and tag of an image reference; null for one pinned to a digest (it never changes, so there
 * is nothing to check). Docker Hub's defaults are filled in: "nginx" is registry-1.docker.io, library/nginx, latest.
 * Throws a RegistryError ('invalid') for a reference no registry can have.
 */
export function registryTarget(ref: string): RegistryTarget | null {
  const { repository, tag, digest } = splitImageRef(normalizeImageRef(ref))
  if (digest) return null
  const parts = repository.split('/')
  const first = parts[0] ?? ''
  let host = HUB_HOST
  // Docker's own rule: a first component with a dot or a port, or "localhost", names a registry
  if (parts.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    parts.shift()
    if (!HUB_NAMES.has(first.toLowerCase())) host = first.toLowerCase()
  }
  if (host === HUB_HOST && parts.length === 1) parts.unshift('library')
  const path = parts.join('/')
  if (!tag || !TAG_RE.test(tag) || !REPOSITORY_RE.test(path) || !HOST_RE.test(host))
    throw new RegistryError(`${ref} is not an image reference a registry can have`, 'invalid')
  return { host, repository: path, tag }
}

/** The registry's name as people know it: "Docker Hub", or its host. */
export function registryName(host: string): string {
  return host === HUB_HOST ? 'Docker Hub' : host
}

/** The reference as one would type it: "nginx:1.27", "user/app:2", "ghcr.io/org/app:latest". */
export function describeTarget(t: RegistryTarget, tag = t.tag): string {
  if (t.host !== HUB_HOST) return `${t.host}/${t.repository}:${tag}`
  return `${t.repository.replace(/^library\//, '')}:${tag}`
}

const tokenSchema = z.union([
  z.object({ token: z.string().min(1) }),
  z.object({ access_token: z.string().min(1) }),
])
const tagsSchema = z.object({ tags: z.array(z.string()).nullish() })
/** An index (`manifests`) or one image's manifest (`config`), of the OCI or the Docker format. */
const manifestSchema = z.object({
  manifests: z
    .array(
      z.object({
        digest: z.string(),
        platform: z.object({ os: z.string().nullish() }).passthrough().nullish(),
      }),
    )
    .nullish(),
  config: z.object({ digest: z.string() }).nullish(),
})
const configSchema = z.object({ created: z.string().nullish() })

/** The Bearer challenge of a 401: where to get a token, and for which service. Null for any other challenge. */
function bearerChallenge(header: string | null): { realm: string; service: string | null } | null {
  if (!header || !/^bearer\s/i.test(header.trim())) return null
  const params = new Map<string, string>()
  for (const m of header.matchAll(/(\w+)="([^"]*)"/g))
    params.set((m[1] as string).toLowerCase(), m[2] as string)
  const realm = params.get('realm')
  return realm ? { realm, service: params.get('service') ?? null } : null
}

/** The next page of a tag list, from the Link header (RFC 8288), on the same host; null on the last page. */
function nextPage(header: string | null, current: URL): URL | null {
  const m = header ? /<([^>]+)>\s*;\s*rel="?next"?/i.exec(header) : null
  if (!m) return null
  const next = new URL(m[1] as string, current)
  return next.host === current.host && next.protocol === current.protocol ? next : null
}

/** Reads a body up to `max` bytes; a longer one fails as an unexpected answer. */
async function readCapped(res: Response, max: number, what: string): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'))
  if (declared > max) {
    await res.body?.cancel()
    throw new RegistryError(`${what} sent an unexpectedly large answer`, 'unreachable')
  }
  const chunks: Buffer[] = []
  let size = 0
  const reader = res.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel()
      throw new RegistryError(`${what} sent an unexpectedly large answer`, 'unreachable')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

/**
 * Asks registries about tags, anonymously. One client serves one pass of checks: the tokens it gets are kept per
 * repository for the pass (they last a few minutes), so services sharing a repository need one.
 */
export class RegistryClient {
  readonly #tokens = new Map<string, string>()
  readonly #signal: AbortSignal | undefined
  readonly #timeoutMs: number

  constructor(opts: { signal?: AbortSignal; timeoutMs?: number } = {}) {
    this.#signal = opts.signal
    this.#timeoutMs = opts.timeoutMs ?? TIMEOUT_MS
  }

  /** The digest the tag (the target's, or `tag` of the same repository) names now: sha256:… */
  async digest(t: RegistryTarget, tag = t.tag): Promise<string> {
    const url = new URL(`https://${t.host}/v2/${t.repository}/manifests/${encodeURIComponent(tag)}`)
    const res = await this.#request(t, url, 'HEAD', MANIFEST_ACCEPT, describeTarget(t, tag))
    const digest = res.headers.get('docker-content-digest')
    if (digest && DIGEST_RE.test(digest)) return digest
    // A registry that leaves the header out of a HEAD: the manifest's own bytes are its digest. Never on Docker Hub,
    // which always sends it and counts a GET as a pull.
    if (t.host === HUB_HOST) throw new RegistryError('Docker Hub sent no digest', 'unreachable')
    const get = await this.#request(t, url, 'GET', MANIFEST_ACCEPT, describeTarget(t, tag))
    const body = await readCapped(get, MAX_BODY_BYTES, registryName(t.host))
    return `sha256:${createHash('sha256').update(body).digest('hex')}`
  }

  /**
   * The repository's tags, in the registry's order, from its start or after the tag `after` (the API's `last`),
   * following its pages up to MAX_TAG_PAGES. `complete` is false when the list goes on beyond them. A registry that
   * lists tags in the order they were pushed (GHCR) has the newest last, and after a tag gives those pushed since it;
   * one that lists them by name (Docker Hub) gives those after it by name.
   */
  async tags(t: RegistryTarget, after: string | null = null): Promise<{ tags: string[]; complete: boolean }> {
    const out: string[] = []
    const query = new URLSearchParams({ n: String(TAG_PAGE_SIZE), ...(after ? { last: after } : {}) })
    let url: URL | null = new URL(`https://${t.host}/v2/${t.repository}/tags/list?${query}`)
    for (let page = 0; url && page < MAX_TAG_PAGES; page++) {
      const res = await this.#request(
        t,
        url,
        'GET',
        'application/json',
        describeTarget(t).replace(/:[^:]*$/, ''),
      )
      const body = await readCapped(res, MAX_BODY_BYTES, registryName(t.host))
      let parsed: z.infer<typeof tagsSchema> | null = null
      try {
        parsed = tagsSchema.parse(JSON.parse(body.toString('utf8')))
      } catch {
        throw new RegistryError(`${registryName(t.host)} sent an unexpected tag list`, 'unreachable')
      }
      out.push(...(parsed.tags ?? []).filter((tag) => TAG_RE.test(tag)))
      url = nextPage(res.headers.get('link'), url)
    }
    return { tags: out, complete: url === null }
  }

  /**
   * When the tag's image was made (ms since the epoch), or null when the registry does not say. On Docker Hub, when
   * the tag was last pushed, from Docker Hub's own API, as reading the image there counts as a pull. Elsewhere, the
   * `created` of the image's config, through its manifest: of an index, the first image that is not an attestation
   * (platform unknown/unknown), as each platform's image of one release is made at about the same time.
   */
  async createdAt(t: RegistryTarget, tag = t.tag): Promise<number | null> {
    let at: number
    if (t.host === HUB_HOST) {
      const pushed = await hubTagPushedAt(t.repository, tag, {
        signal: this.#signal,
        timeoutMs: this.#timeoutMs,
      })
      if (pushed === null) return null
      at = pushed
    } else {
      const what = describeTarget(t, tag)
      let manifest = await this.#json(
        t,
        `manifests/${encodeURIComponent(tag)}`,
        MANIFEST_ACCEPT,
        what,
        manifestSchema,
      )
      if (manifest.manifests) {
        const image = manifest.manifests.find((m) => DIGEST_RE.test(m.digest) && m.platform?.os !== 'unknown')
        if (!image) return null
        manifest = await this.#json(
          t,
          `manifests/${image.digest}`,
          IMAGE_MANIFEST_ACCEPT,
          what,
          manifestSchema,
        )
      }
      const config = manifest.config?.digest
      if (!config || !DIGEST_RE.test(config)) return null
      const created = (await this.#json(t, `blobs/${config}`, CONFIG_ACCEPT, what, configSchema)).created
      at = Date.parse(created ?? '')
    }
    return Number.isNaN(at) || at < FIRST_IMAGE_AT ? null : at
  }

  /** A GET of the repository's `path` (manifests/…, blobs/…) as JSON of `schema`. */
  async #json<T>(
    t: RegistryTarget,
    path: string,
    accept: string,
    what: string,
    schema: z.ZodType<T>,
  ): Promise<T> {
    const url = new URL(`https://${t.host}/v2/${t.repository}/${path}`)
    const body = await readCapped(
      await this.#request(t, url, 'GET', accept, what),
      MAX_BODY_BYTES,
      registryName(t.host),
    )
    try {
      return schema.parse(JSON.parse(body.toString('utf8')))
    } catch {
      throw new RegistryError(`${registryName(t.host)} sent an unexpected answer for ${what}`, 'unreachable')
    }
  }

  /**
   * One request to the registry, with the anonymous token its challenge asks for (got once per repository and
   * reused). Fails with a RegistryError saying what went wrong, in words for the service sheet; an abort of the
   * client's signal is rethrown as it is.
   */
  async #request(t: RegistryTarget, url: URL, method: 'GET' | 'HEAD', accept: string, what: string) {
    const key = `${t.host}/${t.repository}`
    let res = await this.#fetch(url, method, accept, this.#tokens.get(key), t.host)
    // no token yet, or the one kept from earlier in the pass has expired: one fresh token, one more try
    if (res.status === 401) {
      const challenge = bearerChallenge(res.headers.get('www-authenticate'))
      await res.body?.cancel()
      if (!challenge) throw this.#denied(t)
      const token = await this.#token(t, challenge)
      this.#tokens.set(key, token)
      res = await this.#fetch(url, method, accept, token, t.host)
    }
    if (res.ok) return res
    await res.body?.cancel()
    const name = registryName(t.host)
    if (res.status === 401 || res.status === 403) throw this.#denied(t)
    if (res.status === 404) throw new RegistryError(`${name} has no ${what}`, 'not-found')
    if (res.status === 429)
      throw new RegistryError(`${name}'s rate limit is used up; the next check tries again`, 'rate-limited')
    throw new RegistryError(`${name} answered ${res.status}`, 'unreachable')
  }

  #denied(t: RegistryTarget): RegistryError {
    const repo = describeTarget(t).replace(/:[^:]*$/, '')
    return new RegistryError(
      `${registryName(t.host)} has no public repository ${repo}: Space station checks public images only`,
      'denied',
    )
  }

  /** An anonymous token for pulling from the repository, from the realm of the registry's challenge. */
  async #token(t: RegistryTarget, challenge: { realm: string; service: string | null }): Promise<string> {
    let realm: URL
    try {
      realm = new URL(challenge.realm)
    } catch {
      throw this.#denied(t)
    }
    if (realm.protocol !== 'https:') throw this.#denied(t)
    if (challenge.service) realm.searchParams.set('service', challenge.service)
    realm.searchParams.set('scope', `repository:${t.repository}:pull`)
    const res = await this.#fetch(realm, 'GET', 'application/json', undefined, realm.host)
    if (!res.ok) {
      await res.body?.cancel()
      if (res.status === 429)
        throw new RegistryError(
          `${registryName(t.host)}'s rate limit is used up; the next check tries again`,
          'rate-limited',
        )
      throw this.#denied(t)
    }
    const body = await readCapped(res, MAX_BODY_BYTES, registryName(t.host))
    try {
      const parsed = tokenSchema.parse(JSON.parse(body.toString('utf8')))
      return 'token' in parsed ? parsed.token : parsed.access_token
    } catch {
      throw new RegistryError(`${registryName(t.host)} sent an unexpected token`, 'unreachable')
    }
  }

  async #fetch(url: URL, method: string, accept: string, token: string | undefined, host: string) {
    const timeout = AbortSignal.timeout(this.#timeoutMs)
    try {
      return await fetch(url, {
        method,
        headers: {
          accept,
          'user-agent': 'space-station',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        // a registry may answer from a CDN or another host (registry.k8s.io does); fetch drops the token there
        redirect: 'follow',
        signal: this.#signal ? AbortSignal.any([this.#signal, timeout]) : timeout,
      })
    } catch (err) {
      if (this.#signal?.aborted) throw err
      const timedOut = (err as Error).name === 'TimeoutError'
      throw new RegistryError(
        `${registryName(host)} is unreachable${timedOut ? ' (timed out)' : ''}`,
        'unreachable',
      )
    }
  }
}
