/**
 * The few GitHub REST calls the panel needs. A fine-grained token with "Contents: read" and "Metadata: read" covers
 * all of them; public repositories also work without a token (at GitHub's lower anonymous rate limit).
 */

const API = 'https://api.github.com'
const TIMEOUT_MS = 15_000

export class GitHubError extends Error {
  override name = 'GitHubError'
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export interface GhRepo {
  fullName: string
  private: boolean
  defaultBranch: string
  description: string | null
  pushedAt: number | null
}

export interface GhBranch {
  name: string
  sha: string
}

export interface GhCommit {
  sha: string
  message: string
  author: string
  date: number | null
}

async function gh<T>(path: string, token: string | null, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(`${API}${path}`, {
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'space-station',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } }
    throw new GitHubError(
      `Could not reach GitHub: ${e.cause?.code ?? (e.name === 'TimeoutError' ? 'timed out' : e.message)}`,
      0,
    )
  }
  if (res.ok) return (await res.json()) as T
  let message = ''
  try {
    message = ((await res.json()) as { message?: string }).message ?? ''
  } catch {
    // not JSON
  }
  if (res.status === 401)
    throw new GitHubError('GitHub rejected the token (401). It may be expired or revoked.', 401)
  // the hourly limit (403 with nothing left), or a secondary limit on bursts (429, or 403 with Retry-After)
  const used = res.headers.get('x-ratelimit-remaining') === '0'
  const retryAfter = Number(res.headers.get('retry-after') ?? 0) || 0
  if (res.status === 429 || (res.status === 403 && (used || retryAfter > 0))) {
    // how long, not until when: a clock time formatted here would be in the server's time zone (UTC in the image)
    const reset = used
      ? Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000
      : retryAfter > 0
        ? Date.now() + retryAfter * 1000
        : 0
    const mins = Math.max(1, Math.ceil((reset - Date.now()) / 60_000))
    const when = reset ? ` for about ${mins} more minute${mins === 1 ? '' : 's'}` : ''
    throw new GitHubError(
      `GitHub's rate limit is used up${when}.${token ? '' : ' Connect a token in Settings for a higher limit.'}`,
      res.status,
    )
  }
  if (res.status === 404)
    throw new GitHubError(
      token
        ? 'Not found, or the token has no access to it'
        : 'Not found. For a private repository, connect a token in Settings.',
      404,
    )
  throw new GitHubError(`GitHub answered ${res.status}${message ? `: ${message}` : ''}`, res.status)
}

const enc = (repo: string) => repo.split('/').map(encodeURIComponent).join('/')

const firstLine = (s: string) => s.split('\n')[0]?.slice(0, 200) ?? ''

export async function tokenUser(token: string, signal?: AbortSignal): Promise<{ login: string }> {
  const u = await gh<{ login: string }>('/user', token, signal)
  return { login: u.login }
}

interface RawRepo {
  full_name: string
  private: boolean
  default_branch: string
  description: string | null
  pushed_at: string | null
}

const toRepo = (r: RawRepo): GhRepo => ({
  fullName: r.full_name,
  private: r.private,
  defaultBranch: r.default_branch,
  description: r.description,
  pushedAt: r.pushed_at ? Date.parse(r.pushed_at) : null,
})

/** Repositories the token can see, most recently pushed first. */
export async function listRepos(token: string, signal?: AbortSignal): Promise<GhRepo[]> {
  const out: GhRepo[] = []
  for (let page = 1; page <= 5; page++) {
    const batch = await gh<RawRepo[]>(`/user/repos?per_page=100&sort=pushed&page=${page}`, token, signal)
    out.push(...batch.map(toRepo))
    if (batch.length < 100) break
  }
  return out
}

/** Pages of an owner's repositories asked for: 200, the most recently pushed, are plenty to suggest from. */
export const OWNER_REPO_PAGES = 2

/**
 * The public repositories a user or organisation owns, most recently pushed first: what the Repository field
 * suggests once "owner/" is typed. With the token when there is one (a higher rate limit), anonymously otherwise. An
 * owner GitHub does not know has no repositories to suggest, which is not an error.
 */
export async function listOwnerRepos(
  owner: string,
  token: string | null,
  signal?: AbortSignal,
): Promise<GhRepo[]> {
  const out: GhRepo[] = []
  for (let page = 1; page <= OWNER_REPO_PAGES; page++) {
    let batch: RawRepo[]
    try {
      batch = await gh<RawRepo[]>(
        `/users/${encodeURIComponent(owner)}/repos?type=owner&sort=pushed&per_page=100&page=${page}`,
        token,
        signal,
      )
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return out
      throw err
    }
    out.push(...batch.map(toRepo))
    if (batch.length < 100) break
  }
  return out
}

export async function getRepo(repo: string, token: string | null, signal?: AbortSignal): Promise<GhRepo> {
  return toRepo(await gh<RawRepo>(`/repos/${enc(repo)}`, token, signal))
}

export async function listBranches(
  repo: string,
  token: string | null,
  signal?: AbortSignal,
): Promise<GhBranch[]> {
  const out: GhBranch[] = []
  for (let page = 1; page <= 3; page++) {
    const batch = await gh<{ name: string; commit: { sha: string } }[]>(
      `/repos/${enc(repo)}/branches?per_page=100&page=${page}`,
      token,
      signal,
    )
    out.push(...batch.map((b) => ({ name: b.name, sha: b.commit.sha })))
    if (batch.length < 100) break
  }
  return out
}

interface RawCommit {
  sha: string
  commit: { message: string; author: { name?: string; date?: string } | null }
  author: { login?: string } | null
}

const toCommit = (c: RawCommit): GhCommit => ({
  sha: c.sha,
  message: firstLine(c.commit.message),
  author: c.author?.login ?? c.commit.author?.name ?? '',
  date: c.commit.author?.date ? Date.parse(c.commit.author.date) : null,
})

export async function listCommits(
  repo: string,
  branch: string,
  token: string | null,
  signal?: AbortSignal,
): Promise<GhCommit[]> {
  const list = await gh<RawCommit[]>(
    `/repos/${enc(repo)}/commits?sha=${encodeURIComponent(branch)}&per_page=30`,
    token,
    signal,
  )
  return list.map(toCommit)
}

/** A branch name or SHA → the commit it points at. */
export async function getCommit(
  repo: string,
  ref: string,
  token: string | null,
  signal?: AbortSignal,
): Promise<GhCommit> {
  return toCommit(
    await gh<RawCommit>(`/repos/${enc(repo)}/commits/${encodeURIComponent(ref)}`, token, signal),
  )
}
