import { GITHUB_OWNER_RE, githubOwnerSchema } from '@space-station/shared'
import { TRPCError } from '@trpc/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { GitHubError, listOwnerRepos, OWNER_REPO_PAGES } from '#/github/api.ts'
import { appRouter } from '#/trpc/router.ts'
import { OWNER_CACHE_MAX, OWNER_CACHE_MS } from '#/trpc/routers/github.ts'
import {
  bareRepoText,
  mergeRepos,
  parseRepoQuery,
  SUGGEST_LIMIT,
  suggestRepos,
} from '../../../web/src/lib/repo-suggest.ts'

// The Repository field's suggestions: what is typed (apps/web/src/lib/repo-suggest.ts), an owner's repositories from
// GitHub (listOwnerRepos) and github.ownerRepos with its cache. fetch is faked: no test reaches GitHub.

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const DAY = 86_400_000
const T = Date.parse('2026-12-01T00:00:00Z')
const repo = (fullName: string, daysAgo: number | null) => ({
  fullName,
  pushedAt: daysAgo === null ? null : T - daysAgo * DAY,
})

describe('the GitHub owner name', () => {
  it('takes letters, digits and single hyphens inside, up to 39 characters', () => {
    for (const ok of ['a', 'stasel', 'Space-Station', 'a1-b2-c3', 'x'.repeat(39), '0day'])
      expect(GITHUB_OWNER_RE.test(ok), ok).toBe(true)
    for (const bad of ['', '-a', 'a-', 'a--b', 'x'.repeat(40), 'a_b', 'a.b', 'a b', 'a/b', 'ä'])
      expect(githubOwnerSchema.safeParse(bad).success, bad).toBe(false)
  })
})

describe('parseRepoQuery', () => {
  it('needs an owner and a slash', () => {
    expect(parseRepoQuery('')).toBeNull()
    expect(parseRepoQuery('stasel')).toBeNull()
    expect(parseRepoQuery('stasel/')).toEqual({ owner: 'stasel', prefix: '' })
    expect(parseRepoQuery('stasel/a')).toEqual({ owner: 'stasel', prefix: 'a' })
    expect(parseRepoQuery('  Stasel/Awe ')).toEqual({ owner: 'Stasel', prefix: 'Awe' })
  })

  it('reads the owner and name out of a github.com address or an SSH remote', () => {
    expect(parseRepoQuery('https://github.com/stasel/a')).toEqual({ owner: 'stasel', prefix: 'a' })
    expect(parseRepoQuery('github.com/stasel/')).toEqual({ owner: 'stasel', prefix: '' })
    expect(parseRepoQuery('http://www.GitHub.com/stasel/aw')).toEqual({ owner: 'stasel', prefix: 'aw' })
    expect(parseRepoQuery('git@github.com:stasel/aw')).toEqual({ owner: 'stasel', prefix: 'aw' })
    expect(parseRepoQuery('https://github.com/stasel')).toBeNull()
    expect(parseRepoQuery('https://github.com/')).toBeNull()
    // a page of the repository, or a clone URL: the name is what counts
    expect(parseRepoQuery('https://github.com/stasel/awesome-repo/tree/main')).toEqual({
      owner: 'stasel',
      prefix: 'awesome-repo',
    })
    expect(parseRepoQuery('https://github.com/stasel/awesome-repo.git')).toEqual({
      owner: 'stasel',
      prefix: 'awesome-repo',
    })
    expect(bareRepoText(' https://github.com/stasel/a')).toBe('stasel/a')
  })

  it('asks nothing for an owner GitHub would not allow', () => {
    for (const bad of ['-x/a', 'a--b/a', `${'x'.repeat(40)}/a`, 'a_b/a', 'gitlab.com/x/a', 'a b/c'])
      expect(parseRepoQuery(bad), bad).toBeNull()
  })
})

describe('suggestRepos', () => {
  const repos = [
    repo('stasel/website', 1),
    repo('stasel/awesome-repo', 30),
    repo('stasel/another', 2),
    repo('stasel/data-api', 3),
    repo('stasel/Alpha', 10),
    repo('stasel/empty-a', null),
    repo('octo/awesome-tools', 0),
  ]
  const names = (input: string, limit?: number) => suggestRepos(input, repos, limit).map((r) => r.fullName)

  it('lists the names that start with what is typed first, then those that contain it, newest first in each', () => {
    expect(names('stasel/a')).toEqual([
      'stasel/another',
      'stasel/Alpha',
      'stasel/awesome-repo',
      'stasel/data-api',
      'stasel/empty-a',
    ])
    expect(names('STASEL/AWE')).toEqual(['stasel/awesome-repo'])
    expect(names('https://github.com/stasel/web')).toEqual(['stasel/website'])
  })

  it("lists all of the owner's repositories after the slash, never another owner's", () => {
    expect(names('stasel/')).toEqual([
      'stasel/website',
      'stasel/another',
      'stasel/data-api',
      'stasel/Alpha',
      'stasel/awesome-repo',
      'stasel/empty-a',
    ])
    expect(names('stasel/x')).toEqual([])
    expect(names('nobody/')).toEqual([])
  })

  it('filters by the whole name before a slash, as for the connected token', () => {
    expect(names('')).toEqual([
      'octo/awesome-tools',
      'stasel/website',
      'stasel/another',
      'stasel/data-api',
      'stasel/Alpha',
      'stasel/awesome-repo',
      'stasel/empty-a',
    ])
    expect(names('awe')).toEqual(['octo/awesome-tools', 'stasel/awesome-repo'])
    expect(names('oct')).toEqual(['octo/awesome-tools'])
    expect(names('api')).toEqual(['stasel/data-api'])
  })

  it(`shows at most ${SUGGEST_LIMIT}, or the limit given`, () => {
    const many = Array.from({ length: 50 }, (_, i) => repo(`stasel/app-${i}`, i))
    const picked = suggestRepos('stasel/app', many)
    expect(picked).toHaveLength(SUGGEST_LIMIT)
    expect(picked[0]?.fullName).toBe('stasel/app-0')
    expect(names('stasel/a', 2)).toEqual(['stasel/another', 'stasel/Alpha'])
  })

  it('merges two lists, each repository once whatever its case, the first list winning', () => {
    const mine = [{ ...repo('Stasel/Website', 1), private: true }]
    const theirs = [
      { ...repo('stasel/website', 1), private: false },
      { ...repo('stasel/other', 2), private: false },
    ]
    expect(mergeRepos(mine, theirs)).toEqual([mine[0], theirs[1]])
  })
})

// ── GitHub ──────────────────────────────────────────────────────────────────────────────────────────────────────

type FetchArgs = [url: string, init: RequestInit]

function mockFetch(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const fn = vi.fn((url: string, init: RequestInit) => Promise.resolve(answer(url, init)))
  vi.stubGlobal('fetch', fn)
  return fn
}

const raw = (name: string, i = 0) => ({
  full_name: name,
  private: false,
  default_branch: 'main',
  description: i === 0 ? 'The first' : null,
  pushed_at: new Date(T - i * DAY).toISOString(),
})
const page = (owner: string, n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => raw(`${owner}/repo-${from + i}`, from + i))

const rateLimited = () =>
  Response.json(
    { message: 'API rate limit exceeded' },
    {
      status: 403,
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 30 * 60),
      },
    },
  )

describe('listOwnerRepos', () => {
  it("asks for the owner's own repositories, most recently pushed first, anonymously without a token", async () => {
    const fetch = mockFetch(() => Response.json([raw('octo/tool')]))
    await expect(listOwnerRepos('octo', null)).resolves.toEqual([
      {
        fullName: 'octo/tool',
        private: false,
        defaultBranch: 'main',
        description: 'The first',
        pushedAt: T,
      },
    ])
    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0] as FetchArgs
    const u = new URL(url)
    expect(u.origin + u.pathname).toBe('https://api.github.com/users/octo/repos')
    expect(Object.fromEntries(u.searchParams)).toEqual({
      type: 'owner',
      sort: 'pushed',
      per_page: '100',
      page: '1',
    })
    expect(new Headers(init.headers).has('authorization')).toBe(false)
  })

  it('sends the token when there is one', async () => {
    const fetch = mockFetch(() => Response.json([]))
    await listOwnerRepos('octo', 'tok-123')
    const [, init] = fetch.mock.calls[0] as FetchArgs
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer tok-123')
  })

  it(`reads at most ${OWNER_REPO_PAGES} pages, and stops at a page that is not full`, async () => {
    const full = mockFetch((url) =>
      Response.json(page('big', 100, (Number(new URL(url).searchParams.get('page')) - 1) * 100)),
    )
    const all = await listOwnerRepos('big', null)
    expect(full).toHaveBeenCalledTimes(OWNER_REPO_PAGES)
    expect(all).toHaveLength(100 * OWNER_REPO_PAGES)
    expect(all.at(-1)?.fullName).toBe(`big/repo-${100 * OWNER_REPO_PAGES - 1}`)

    const short = mockFetch(() => Response.json(page('small', 30)))
    await expect(listOwnerRepos('small', null)).resolves.toHaveLength(30)
    expect(short).toHaveBeenCalledOnce()
  })

  it('has nothing to suggest for an owner GitHub does not know', async () => {
    mockFetch(() => Response.json({ message: 'Not Found' }, { status: 404 }))
    await expect(listOwnerRepos('nobody-here', null)).resolves.toEqual([])
  })

  it('says how long a used-up rate limit lasts, and what helps', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-08T13:50:00Z') })
    mockFetch(rateLimited)
    await expect(listOwnerRepos('octo', null)).rejects.toThrow(
      "GitHub's rate limit is used up for about 30 more minutes. Connect a token in Settings for a higher limit.",
    )
    // the secondary limit on bursts
    mockFetch(() =>
      Response.json({ message: 'secondary rate limit' }, { status: 429, headers: { 'retry-after': '90' } }),
    )
    const err = await listOwnerRepos('octo', 'tok').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GitHubError)
    expect((err as GitHubError).message).toBe("GitHub's rate limit is used up for about 2 more minutes.")
  })

  it('takes a 403 with Retry-After as the secondary limit, and any other 403 as what GitHub says', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-08T13:50:00Z') })
    // GitHub's documented answer to bursts: 403, Retry-After, and requests left in the hour
    mockFetch(() =>
      Response.json(
        { message: 'You have exceeded a secondary rate limit' },
        { status: 403, headers: { 'retry-after': '120', 'x-ratelimit-remaining': '4000' } },
      ),
    )
    const limited = await listOwnerRepos('octo', null).catch((e: unknown) => e)
    expect(limited).toBeInstanceOf(GitHubError)
    expect(limited).toMatchObject({
      message:
        "GitHub's rate limit is used up for about 2 more minutes. Connect a token in Settings for a higher limit.",
      status: 403,
    })
    // a refusal that is no limit (no Retry-After, requests left) is not reported as one
    mockFetch(() =>
      Response.json(
        { message: 'Resource not accessible by personal access token' },
        { status: 403, headers: { 'x-ratelimit-remaining': '4000' } },
      ),
    )
    const refused = await listOwnerRepos('octo', 'tok').catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(GitHubError)
    expect(refused).toMatchObject({
      message: 'GitHub answered 403: Resource not accessible by personal access token',
      status: 403,
    })
  })

  it('puts the owner in the path encoded, so it cannot reach another endpoint', async () => {
    const fetch = mockFetch(() => Response.json([]))
    await listOwnerRepos('x/../../user', null)
    const [url] = fetch.mock.calls[0] as FetchArgs
    expect(new URL(url).pathname).toBe('/users/x%2F..%2F..%2Fuser/repos')
  })
})

describe('github.ownerRepos', () => {
  const store = new Map<string, unknown>()
  const app = {
    settings: {
      get: (k: string) => store.get(k) ?? null,
      set: (k: string, v: unknown) => (v === null ? store.delete(k) : store.set(k, v)),
    },
    box: { seal: (s: string) => `sealed:${s}`, open: (s: string) => s.replace(/^sealed:/, '') },
    db: { run() {} },
    bus: { change() {} },
  } as unknown as App
  const api = appRouter.createCaller({
    app,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  })
  /** Answers GitHub: one repository per owner, and the token's user. */
  const github = () =>
    mockFetch((url) => {
      const path = new URL(url).pathname
      if (path === '/user') return Response.json({ login: 'me' })
      const owner = /^\/users\/([^/]+)\/repos$/.exec(path)?.[1] ?? 'none'
      return Response.json([raw(`${decodeURIComponent(owner)}/repo`)])
    })
  const asked = (fetch: ReturnType<typeof github>) =>
    fetch.mock.calls.map(([url]) => new URL(url).pathname).filter((p) => p.startsWith('/users/'))

  beforeEach(async () => {
    // disconnecting clears the cache, so each test starts without one
    await api.github.disconnect()
  })

  it('refuses what is not a GitHub owner name, without asking GitHub', async () => {
    const fetch = github()
    for (const owner of ['', '-x', 'x-', 'a--b', 'x'.repeat(40), 'a/b', 'a b'])
      await expect(api.github.ownerRepos({ owner }), owner).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('asks GitHub once per owner, whatever its case, for five minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: T })
    const fetch = github()
    await expect(api.github.ownerRepos({ owner: 'Octo' })).resolves.toMatchObject([{ fullName: 'Octo/repo' }])
    await api.github.ownerRepos({ owner: 'octo' })
    vi.setSystemTime(T + OWNER_CACHE_MS - 1)
    await api.github.ownerRepos({ owner: 'OCTO' })
    expect(asked(fetch)).toEqual(['/users/Octo/repos'])
    vi.setSystemTime(T + OWNER_CACHE_MS + 1)
    await api.github.ownerRepos({ owner: 'octo' })
    expect(asked(fetch)).toEqual(['/users/Octo/repos', '/users/octo/repos'])
  })

  it(`keeps at most ${OWNER_CACHE_MAX} owners, dropping the oldest`, async () => {
    const fetch = github()
    for (let i = 0; i <= OWNER_CACHE_MAX; i++) await api.github.ownerRepos({ owner: `owner${i}` })
    expect(asked(fetch)).toHaveLength(OWNER_CACHE_MAX + 1)
    // owner0 went to make room; owner1 is still there
    await api.github.ownerRepos({ owner: 'owner1' })
    expect(asked(fetch)).toHaveLength(OWNER_CACHE_MAX + 1)
    await api.github.ownerRepos({ owner: 'owner0' })
    expect(asked(fetch)).toHaveLength(OWNER_CACHE_MAX + 2)
  })

  it('asks again with the token, and after connecting or disconnecting one', async () => {
    const fetch = github()
    await api.github.ownerRepos({ owner: 'octo' })
    // a token set: answers given without one are not reused, and the token goes along
    store.set('githubToken', 'sealed:tok-old')
    await api.github.ownerRepos({ owner: 'octo' })
    expect(asked(fetch)).toHaveLength(2)
    const [, init] = fetch.mock.calls.at(-1) as FetchArgs
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer tok-old')
    await api.github.ownerRepos({ owner: 'octo' })
    expect(asked(fetch)).toHaveLength(2)

    // another token: the answers are asked for again
    await api.github.connect({ token: 'tok-new-0123456789abcdef' })
    await api.github.ownerRepos({ owner: 'octo' })
    expect(asked(fetch)).toHaveLength(3)

    // and without one
    await api.github.disconnect()
    await api.github.ownerRepos({ owner: 'octo' })
    store.set('githubToken', 'sealed:tok-old')
    await api.github.disconnect()
    await api.github.ownerRepos({ owner: 'octo' })
    expect(asked(fetch)).toHaveLength(5)
  })

  it('turns a GitHub problem into a message for the field, and does not keep it', async () => {
    mockFetch(rateLimited)
    const err = await api.github.ownerRepos({ owner: 'octo' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TRPCError)
    expect(err).toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/^GitHub's rate limit is used up/),
    })
    const fetch = github()
    await expect(api.github.ownerRepos({ owner: 'octo' })).resolves.toHaveLength(1)
    expect(asked(fetch)).toHaveLength(1)
  })
})
