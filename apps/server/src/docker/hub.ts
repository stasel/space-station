/**
 * Docker Hub's public tags API, for the tag picker of the New service dialog. Anonymous: no credentials are sent.
 * One page of tags is fetched, newest first, with a short timeout, and only Docker Hub is ever asked: an image of
 * another registry is refused before any request is made.
 */
import { splitImageRef } from '@space-station/shared'
import { z } from 'zod'

const HUB = 'https://hub.docker.com'
/** One page: the picker shows the newest tags and also takes a typed one. */
export const HUB_TAGS_LIMIT = 50
const TIMEOUT_MS = 5_000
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

const pageSchema = z.object({
  results: z.array(
    z.object({
      name: z.string(),
      last_updated: z.string().nullish(),
      tag_last_pushed: z.string().nullish(),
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

/** The newest tags of a Docker Hub repository (one page of at most `limit`), newest first. */
export async function listHubTags(
  image: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; limit?: number } = {},
): Promise<HubTag[]> {
  const { namespace, repository } = hubRepository(image)
  const shown = namespace === 'library' ? repository : `${namespace}/${repository}`
  const url = `${HUB}/v2/namespaces/${namespace}/repositories/${repository}/tags?page_size=${opts.limit ?? HUB_TAGS_LIMIT}&ordering=last_updated`
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS)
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
    // the browser went away: nobody reads a message
    if (opts.signal?.aborted) throw err
    const timedOut = (err as Error).name === 'TimeoutError'
    throw new HubError(`Docker Hub is unreachable${timedOut ? ' (timed out)' : ''}: ${FALLBACK}`)
  }
  if (res.status === 404) throw new HubError(`Docker Hub has no public repository ${shown}: ${FALLBACK}`)
  if (res.status === 429) throw new HubError(`Docker Hub's rate limit is used up: ${FALLBACK}`)
  if (!res.ok) throw new HubError(`Docker Hub answered ${res.status}: ${FALLBACK}`)
  const page = pageSchema.safeParse(body)
  if (!page.success) throw new HubError(`Docker Hub sent an unexpected answer: ${FALLBACK}`)
  return page.data.results
    .filter((t) => TAG_RE.test(t.name))
    .map((t) => {
      const at = Date.parse(t.last_updated ?? t.tag_last_pushed ?? '')
      return { name: t.name, updatedAt: Number.isNaN(at) ? null : at }
    })
}
