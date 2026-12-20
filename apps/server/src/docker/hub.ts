/**
 * Docker Hub's public APIs for the New service dialog and the update checks, all anonymous (no credentials are sent)
 * and with a short timeout. The tags API feeds the tag picker: one page of tags, newest first, and only Docker Hub is
 * ever asked, so an image of another registry is refused before any request is made. The repository search feeds the
 * image field's suggestions with their pull counts, which the daemon's own search (`docker search`) does not give.
 * One tag's page says when it was last pushed, which the update checks ask (docker/registry.ts) because reading the
 * image from the registry would count as a pull.
 */
import { splitImageRef } from '@space-station/shared'
import { z } from 'zod'

const HUB = 'https://hub.docker.com'
/** One page: the picker shows the newest tags and also takes a typed one. */
export const HUB_TAGS_LIMIT = 50
const TIMEOUT_MS = 5_000
/** As many suggestions as the image field shows. */
export const HUB_SEARCH_LIMIT = 12
/** Short: the suggestions follow typing, and the daemon's search is the fallback when Docker Hub is slow. */
const SEARCH_TIMEOUT_MS = 2_500
/** Names of Docker Hub's own registry that an image reference may start with. */
const HUB_HOSTS = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io'])
/** One path component of a repository name, as Docker's reference grammar allows it. */
const COMPONENT_RE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/
/** A tag, as Docker's reference grammar allows it. */
const TAG_RE = /^\w[\w.-]{0,127}$/
const FALLBACK = 'type the tag yourself'

export class HubError extends Error {
  override name = 'HubError'
}

export interface HubTag {
  name: string
  /** When the tag was last pushed (ms), if Docker Hub says. */
  updatedAt: number | null
}

const tagSchema = z.object({
  name: z.string(),
  last_updated: z.string().nullish(),
  tag_last_pushed: z.string().nullish(),
})
const pageSchema = z.object({ results: z.array(tagSchema) })
const datesSchema = tagSchema.pick({ last_updated: true, tag_last_pushed: true })

/** When a tag was last pushed (ms), if Docker Hub says. */
function pushedAt(t: z.infer<typeof datesSchema>): number | null {
  const at = Date.parse(t.last_updated ?? t.tag_last_pushed ?? '')
  return Number.isNaN(at) ? null : at
}

export interface HubRepository {
  /** As `docker pull` takes it: "postgres" for an official image, "owner/name" otherwise. */
  name: string
  description: string
  stars: number
  pulls: number
  official: boolean
}

/**
 * One page of the repository search. Undocumented by Docker Hub: the fields are those of a real answer, checked by
 * hand, and each but the name may be missing or null without the answer failing.
 */
const searchSchema = z.object({
  results: z.array(
    z.object({
      repo_name: z.string(),
      short_description: z.string().nullish(),
      star_count: z.number().nullish(),
      pull_count: z.number().nullish(),
      is_official: z.boolean().nullish(),
    }),
  ),
})

/**
 * Where an image lives on Docker Hub; a tag or digest is ignored. "nginx" → library/nginx, "user/app:1" →
 * user/app, "docker.io/user/app" → user/app. Throws a HubError for another registry ("ghcr.io/owner/app",
 * "localhost:5000/app") and for names Docker Hub cannot have.
 */
export function hubRepository(image: string): { namespace: string; repository: string } {
  const name = splitImageRef(image.trim()).repository
  const parts = name.split('/')
  const first = parts[0] ?? ''
  // Docker's own rule: a first component with a dot or a port, or "localhost", names a registry
  if (parts.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    if (!HUB_HOSTS.has(first))
      throw new HubError(`Tags are listed for Docker Hub images only, not ${first}: ${FALLBACK}`)
    parts.shift()
  }
  if (parts.length === 1) parts.unshift('library')
  const [namespace = '', repository = ''] = parts
  if (parts.length !== 2 || !COMPONENT_RE.test(namespace) || !COMPONENT_RE.test(repository))
    throw new HubError(`${name || 'An empty name'} is not a Docker Hub repository: ${FALLBACK}`)
  return { namespace, repository }
}

/**
 * Fetches a Docker Hub API URL as JSON. An abort by the caller is rethrown as it is (the browser went away: nobody
 * reads a message); every other failure is a HubError whose message ends in `suffix`. A 404 is left to the
 * caller, as its meaning differs per API.
 */
async function hubJson(
  url: string,
  opts: { signal?: AbortSignal; timeoutMs: number; suffix: string },
): Promise<{ status: number; body: unknown }> {
  const timeout = AbortSignal.timeout(opts.timeoutMs)
  let res: Response
  let body: unknown
  try {
    res = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'space-station' },
      signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
    })
    // a body that is not JSON is an unexpected answer (below); a timeout while reading it is not
    if (res.ok)
      body = await res.json().catch((err: Error) => (err.name === 'SyntaxError' ? null : Promise.reject(err)))
    else await res.body?.cancel()
  } catch (err) {
    if (opts.signal?.aborted) throw err
    const timedOut = (err as Error).name === 'TimeoutError'
    throw new HubError(`Docker Hub is unreachable${timedOut ? ' (timed out)' : ''}${opts.suffix}`)
  }
  if (res.status === 429) throw new HubError(`Docker Hub's rate limit is used up${opts.suffix}`)
  if (!res.ok && res.status !== 404) throw new HubError(`Docker Hub answered ${res.status}${opts.suffix}`)
  return { status: res.status, body }
}

/**
 * Docker Hub repositories matching a search term, in Docker Hub's order (best match first), for the image field's
 * suggestions. Throws a HubError when Docker Hub cannot answer, so the caller can ask the daemon instead; an empty
 * list is an answer.
 */
export async function searchHub(
  term: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; limit?: number } = {},
): Promise<HubRepository[]> {
  const query = new URLSearchParams({ query: term, page_size: String(opts.limit ?? HUB_SEARCH_LIMIT) })
  const { status, body } = await hubJson(`${HUB}/v2/search/repositories/?${query}`, {
    signal: opts.signal,
    timeoutMs: opts.timeoutMs ?? SEARCH_TIMEOUT_MS,
    suffix: '',
  })
  if (status === 404) throw new HubError('Docker Hub answered 404')
  const page = searchSchema.safeParse(body)
  if (!page.success) throw new HubError('Docker Hub sent an unexpected answer')
  return page.data.results.map((r) => ({
    name: r.repo_name,
    description: r.short_description ?? '',
    stars: r.star_count ?? 0,
    pulls: r.pull_count ?? 0,
    official: r.is_official ?? false,
  }))
}

/** The newest tags of a Docker Hub repository (one page of at most `limit`), newest first. */
export async function listHubTags(
  image: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; limit?: number } = {},
): Promise<HubTag[]> {
  const { namespace, repository } = hubRepository(image)
  const shown = namespace === 'library' ? repository : `${namespace}/${repository}`
  const url = `${HUB}/v2/namespaces/${namespace}/repositories/${repository}/tags?page_size=${opts.limit ?? HUB_TAGS_LIMIT}&ordering=last_updated`
  const { status, body } = await hubJson(url, {
    signal: opts.signal,
    timeoutMs: opts.timeoutMs ?? TIMEOUT_MS,
    suffix: `: ${FALLBACK}`,
  })
  if (status === 404) throw new HubError(`Docker Hub has no public repository ${shown}: ${FALLBACK}`)
  const page = pageSchema.safeParse(body)
  if (!page.success) throw new HubError(`Docker Hub sent an unexpected answer: ${FALLBACK}`)
  return page.data.results
    .filter((t) => TAG_RE.test(t.name))
    .map((t) => ({ name: t.name, updatedAt: pushedAt(t) }))
}

/**
 * When a tag of a Docker Hub repository was last pushed (ms), for the update checks; null when Docker Hub has no such
 * tag or does not say. `repository` as the registry names it: library/nginx, user/app. Throws a HubError when Docker
 * Hub cannot answer.
 */
export async function hubTagPushedAt(
  repository: string,
  tag: string,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<number | null> {
  const [namespace = '', name = '', ...rest] = repository.split('/')
  if (rest.length || !COMPONENT_RE.test(namespace) || !COMPONENT_RE.test(name) || !TAG_RE.test(tag))
    return null
  const url = `${HUB}/v2/namespaces/${namespace}/repositories/${name}/tags/${encodeURIComponent(tag)}`
  const { status, body } = await hubJson(url, {
    signal: opts.signal,
    timeoutMs: opts.timeoutMs ?? TIMEOUT_MS,
    suffix: '',
  })
  if (status === 404) return null
  const parsed = datesSchema.safeParse(body)
  if (!parsed.success) throw new HubError('Docker Hub sent an unexpected answer')
  return pushedAt(parsed.data)
}
