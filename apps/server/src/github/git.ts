import { type RunResult, run } from '#/security/spawn.ts'

/**
 * Git runs with an argv array and an environment that holds the token in a config entry: it never appears in the
 * command line (visible in `ps`), the remote URL, .git/config or the logs. The user's own git config is ignored, so
 * an insteadOf rule or a credential helper on a development machine can't change what gets fetched.
 */
function gitEnv(token: string | null): Record<string, string> {
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ASKPASS: '/bin/false',
  }
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64')
    env.GIT_CONFIG_COUNT = '1'
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader'
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`
  }
  return env
}

export const repoUrl = (repo: string) => `https://github.com/${repo}.git`

/** git's words for a 401 from GitHub: no credentials for a private repository, or a token it does not accept. */
const authFailed = (stderr: string) =>
  /could not read Username|Authentication failed|Invalid username or token|terminal prompts disabled/i.test(
    stderr,
  )

/** How long git may take to answer a question of GitHub or of the checkout, and to fetch a commit. */
const ASK_TIMEOUT = { ms: 30_000, text: '30 seconds' }
const FETCH_TIMEOUT = { ms: 10 * 60_000, text: '10 minutes' }

function gitFailure(what: string, r: RunResult, token: string | null, limit: { text: string }): Error {
  if (r.timedOut) return new Error(`${what}: git did not finish within ${limit.text}`)
  // git ends a line of progress with '\r' only
  let text = r.stderr
    .trim()
    .split(/\r\n|\r|\n/)
    .slice(-3)
    .join(' ')
  if (token) text = text.replaceAll(token, '***')
  if (authFailed(text))
    // with a token GitHub answers 404, not 401, for a repository it cannot read: a 401 means the token itself
    text = token
      ? 'GitHub rejected the stored token (it may be expired or revoked). Replace it in Settings with one that can read this repository.'
      : 'GitHub refused access. For a private repository, connect a token with access to it in Settings.'
  return new Error(`${what}: ${text || 'git failed'}`)
}

/**
 * Branch heads of a repository, without the API (works for public repositories and with a token). `tags`: its tags
 * too, after the branches, each with the commit it is of: a service's branch may name a tag, as the API takes either,
 * and the first of a name is the branch.
 */
export async function lsRemoteHeads(
  repo: string,
  token: string | null,
  signal?: AbortSignal,
  opts: { tags?: boolean } = {},
): Promise<{ name: string; sha: string }[]> {
  const refs = opts.tags ? ['--heads', '--tags'] : ['--heads']
  const list = (t: string | null) =>
    run('git', ['ls-remote', ...refs, '--', repoUrl(repo)], {
      env: gitEnv(t),
      capture: true,
      signal,
      timeoutMs: ASK_TIMEOUT.ms,
    })
  let r = await list(token)
  // GitHub refuses a rejected (expired, revoked) token even for a public repository, which answers without one
  if (r.code !== 0 && token && authFailed(r.stderr)) {
    const anonymous = await list(null)
    if (anonymous.code === 0) r = anonymous
  }
  if (r.code !== 0) throw gitFailure('Listing branches failed', r, token, ASK_TIMEOUT)
  const heads: { name: string; sha: string }[] = []
  const tags = new Map<string, string>()
  for (const line of r.stdout.split('\n')) {
    const [sha, ref] = line.split('\t')
    if (!sha || !ref) continue
    if (ref.startsWith('refs/heads/')) heads.push({ name: ref.slice('refs/heads/'.length), sha })
    // an annotated tag is an object of its own: the line after it, `<tag>^{}`, has its commit
    else if (opts.tags && ref.startsWith('refs/tags/'))
      tags.set(ref.slice('refs/tags/'.length).replace(/\^\{\}$/, ''), sha)
  }
  return [...heads, ...Array.from(tags, ([name, sha]) => ({ name, sha }))]
}

/** Checks out exactly one commit into an empty directory (shallow: no history is downloaded). */
export async function fetchCommit(opts: {
  repo: string
  sha: string
  dir: string
  token: string | null
  onLine: (line: string) => void
  signal?: AbortSignal
}): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(opts.sha)) throw new Error(`Not a commit SHA: ${opts.sha}`)
  const git = async (args: string[], token = opts.token) => {
    const r = await run('git', args, {
      env: gitEnv(token),
      cwd: opts.dir,
      signal: opts.signal,
      timeoutMs: FETCH_TIMEOUT.ms,
      onLine: (line) => {
        if (line.trim()) opts.onLine(opts.token ? line.replaceAll(opts.token, '***') : line)
      },
    })
    if (opts.signal?.aborted) throw new Error('Cancelled')
    return r
  }
  const check = (what: string, r: RunResult) => {
    if (r.code !== 0) throw gitFailure(what, r, opts.token, FETCH_TIMEOUT)
  }
  check('git init failed', await git(['init', '--quiet', '--initial-branch=build', '.']))
  check('Setting the remote failed', await git(['remote', 'add', 'origin', repoUrl(opts.repo)]))
  // no --progress: it prints a line per percent, hundreds of them in the build log
  const fetchArgs = ['-c', 'protocol.version=2', 'fetch', '--depth=1', '--no-tags', 'origin', opts.sha]
  let fetched = await git(fetchArgs)
  // GitHub refuses a rejected (expired, revoked) token even for a public repository, which answers without one
  if (fetched.code !== 0 && opts.token && authFailed(fetched.stderr)) {
    opts.onLine('GitHub rejected the stored token (it may be expired or revoked); trying without it')
    const anonymous = await git(fetchArgs, null)
    if (anonymous.code === 0) fetched = anonymous
  }
  check(`Fetching ${opts.sha.slice(0, 7)} failed`, fetched)
  check(
    'Checkout failed',
    await git(['-c', 'advice.detachedHead=false', 'checkout', '--quiet', 'FETCH_HEAD']),
  )
}

/** The subject and author of the commit checked out in `dir`, from git itself (no API, so no rate limit). */
export async function readCommit(
  dir: string,
  signal?: AbortSignal,
): Promise<{ message: string | null; author: string | null }> {
  const r = await run('git', ['log', '-1', '--format=%s%x00%an'], {
    env: gitEnv(null),
    cwd: dir,
    capture: true,
    signal,
    timeoutMs: ASK_TIMEOUT.ms,
  })
  if (r.code !== 0) throw gitFailure('Reading the commit failed', r, null, ASK_TIMEOUT)
  const [message, author] = r.stdout.replace(/\n+$/, '').split('\0')
  return { message: message || null, author: author || null }
}
