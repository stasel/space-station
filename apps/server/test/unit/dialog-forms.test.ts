import { TRPCError } from '@trpc/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerUnavailableError } from '#/app.ts'
import {
  HUB_SEARCH_LIMIT,
  HUB_TAGS_LIMIT,
  HubError,
  hubRepository,
  listHubTags,
  searchHub,
} from '#/docker/hub.ts'
import { appRouter } from '#/trpc/router.ts'
import { compactCount } from '../../../web/src/lib/format.ts'

// Docker Hub's tags API behind the tag picker of the New service dialog, and its repository search behind the image
// field's suggestions. fetch is mocked: no test reaches the network.

type FetchArgs = [url: string, init: RequestInit]

function mockFetch(answer: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const fn = vi.fn((url: string, init: RequestInit) => Promise.resolve(answer(url, init)))
  vi.stubGlobal('fetch', fn)
  return fn
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** A fetch that only ends when its signal aborts, like one waiting on an unresponsive host. */
const hang = (_url: string, init: RequestInit) =>
  new Promise<Response>((_, reject) => {
    const signal = init.signal as AbortSignal
    // as fetch does, a signal that has already ended fails at once
    if (signal.aborted) reject(signal.reason)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('hubRepository', () => {
  it('maps official images to library/ and keeps user/repo, ignoring a tag or digest', () => {
    expect(hubRepository('nginx')).toEqual({ namespace: 'library', repository: 'nginx' })
    expect(hubRepository(' nginx:1.29-alpine ')).toEqual({ namespace: 'library', repository: 'nginx' })
    expect(hubRepository('library/postgres')).toEqual({ namespace: 'library', repository: 'postgres' })
    expect(hubRepository('vaultwarden/server:latest')).toEqual({
      namespace: 'vaultwarden',
      repository: 'server',
    })
    expect(hubRepository(`user/my-app@sha256:${'a'.repeat(64)}`)).toEqual({
      namespace: 'user',
      repository: 'my-app',
    })
  })

  it("accepts Docker Hub's own registry names", () => {
    expect(hubRepository('docker.io/nginx')).toEqual({ namespace: 'library', repository: 'nginx' })
    expect(hubRepository('docker.io/user/app:2')).toEqual({ namespace: 'user', repository: 'app' })
    expect(hubRepository('index.docker.io/library/redis')).toEqual({
      namespace: 'library',
      repository: 'redis',
    })
  })

  it('refuses images of another registry, naming it', () => {
    for (const [image, host] of [
      ['ghcr.io/home-assistant/home-assistant:stable', 'ghcr.io'],
      ['localhost:5000/app', 'localhost:5000'],
      ['localhost/app', 'localhost'],
      ['registry.example.com:5000/team/app:1', 'registry.example.com:5000'],
    ] as const)
      expect(() => hubRepository(image)).toThrow(
        new HubError(`Tags are listed for Docker Hub images only, not ${host}: type the tag yourself`),
      )
  })

  it('refuses names Docker Hub cannot have', () => {
    for (const image of ['', 'a/b/c', 'User/App', '../etc', 'nginx?page_size=1', 'user/app#x', 'user//app'])
      expect(() => hubRepository(image), image).toThrow(HubError)
    expect(() => hubRepository('a/b/c')).toThrow(
      'a/b/c is not a Docker Hub repository: type the tag yourself',
    )
  })
})

describe('listHubTags', () => {
  it('asks the public tags API of library/<name> for one page, newest first, without credentials', async () => {
    const fetch = mockFetch(() => json({ count: 0, next: null, previous: null, results: [] }))
    await expect(listHubTags('nginx:alpine')).resolves.toEqual([])
    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0] as FetchArgs
    const u = new URL(url)
    expect(u.origin).toBe('https://hub.docker.com')
    expect(u.pathname).toBe('/v2/namespaces/library/repositories/nginx/tags')
    expect(Object.fromEntries(u.searchParams)).toEqual({
      page_size: String(HUB_TAGS_LIMIT),
      ordering: 'last_updated',
    })
    expect(HUB_TAGS_LIMIT).toBe(50)
    const headers = new Headers(init.headers)
    expect(headers.get('user-agent')).toBe('space-station')
    expect(headers.has('authorization')).toBe(false)
    expect(headers.has('cookie')).toBe(false)
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('asks for <user>/<repo> as it is, with the limit given', async () => {
    const fetch = mockFetch(() => json({ results: [] }))
    await listHubTags('docker.io/someone/app:1.0', { limit: 10 })
    const u = new URL((fetch.mock.calls[0] as FetchArgs)[0])
    expect(u.pathname).toBe('/v2/namespaces/someone/repositories/app/tags')
    expect(u.searchParams.get('page_size')).toBe('10')
  })

  it('never calls another registry, nor Docker Hub for its images', async () => {
    const fetch = mockFetch(() => json({ results: [] }))
    await expect(listHubTags('ghcr.io/owner/app')).rejects.toThrow(
      'Tags are listed for Docker Hub images only, not ghcr.io: type the tag yourself',
    )
    expect(fetch).not.toHaveBeenCalled()
  })

  it('parses the tags in the order Docker Hub sends them, with their push time', async () => {
    mockFetch(() =>
      json({
        count: 4,
        next: 'https://hub.docker.com/v2/namespaces/library/repositories/nginx/tags?page=2',
        results: [
          { name: 'stable-alpine', last_updated: '2026-11-26T01:52:26.241501Z', images: [] },
          { name: '1.29', last_updated: null, tag_last_pushed: '2026-11-20T10:00:00Z' },
          { name: 'old', last_updated: 'not a date' },
          { name: '-not-a-tag' },
          { name: 'mainline' },
        ],
      }),
    )
    await expect(listHubTags('nginx')).resolves.toEqual([
      { name: 'stable-alpine', updatedAt: Date.parse('2026-11-26T01:52:26.241501Z') },
      { name: '1.29', updatedAt: Date.parse('2026-11-20T10:00:00Z') },
      { name: 'old', updatedAt: null },
      { name: 'mainline', updatedAt: null },
    ])
  })

  it('says Docker Hub is unreachable when the request fails', async () => {
    mockFetch(() => Promise.reject(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } })))
    await expect(listHubTags('nginx')).rejects.toThrow(
      new HubError('Docker Hub is unreachable: type the tag yourself'),
    )
  })

  it('gives up after the timeout', async () => {
    mockFetch(hang)
    const started = Date.now()
    await expect(listHubTags('nginx', { timeoutMs: 50 })).rejects.toThrow(
      new HubError('Docker Hub is unreachable (timed out): type the tag yourself'),
    )
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('gives up when the answer stalls halfway', async () => {
    mockFetch((_url, init) => {
      const signal = init.signal as AbortSignal
      const body = new ReadableStream({
        start(ctl) {
          ctl.enqueue(new TextEncoder().encode('{"results": ['))
          signal.addEventListener('abort', () => ctl.error(signal.reason), { once: true })
        },
      })
      return new Response(body, { status: 200 })
    })
    await expect(listHubTags('nginx', { timeoutMs: 50 })).rejects.toThrow(
      new HubError('Docker Hub is unreachable (timed out): type the tag yourself'),
    )
  })

  it('passes on an abort by the caller as it is', async () => {
    mockFetch(hang)
    const ctl = new AbortController()
    const pending = listHubTags('nginx', { signal: ctl.signal })
    ctl.abort()
    const err = await pending.catch((e: unknown) => e)
    expect(err).not.toBeInstanceOf(HubError)
    expect((err as Error).name).toBe('AbortError')
  })

  it('explains the answers that carry no tags', async () => {
    mockFetch(() => json({ message: 'object not found' }, 404))
    await expect(listHubTags('someone/private-app')).rejects.toThrow(
      'Docker Hub has no public repository someone/private-app: type the tag yourself',
    )
    mockFetch(() => json({}, 404))
    await expect(listHubTags('nginxx')).rejects.toThrow('Docker Hub has no public repository nginxx')
    mockFetch(() => json({}, 429))
    await expect(listHubTags('nginx')).rejects.toThrow("Docker Hub's rate limit is used up")
    mockFetch(() => json({}, 503))
    await expect(listHubTags('nginx')).rejects.toThrow('Docker Hub answered 503: type the tag yourself')
    mockFetch(() => json({ results: 'nope' }))
    await expect(listHubTags('nginx')).rejects.toThrow('Docker Hub sent an unexpected answer')
    mockFetch(() => new Response('<html>', { status: 200 }))
    await expect(listHubTags('nginx')).rejects.toThrow(
      new HubError('Docker Hub sent an unexpected answer: type the tag yourself'),
    )
  })
})

describe('images.tags', () => {
  const api = appRouter.createCaller({
    app: {} as App,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  })

  it('returns the tags of a Docker Hub image', async () => {
    mockFetch(() => json({ results: [{ name: 'alpine', last_updated: '2026-11-01T00:00:00Z' }] }))
    await expect(api.images.tags({ image: 'nginx' })).resolves.toEqual({
      tags: [{ name: 'alpine', updatedAt: Date.parse('2026-11-01T00:00:00Z') }],
    })
  })

  it('turns a Docker Hub problem into a message for the dialog', async () => {
    mockFetch(() => Promise.reject(new TypeError('fetch failed')))
    const err = await api.images.tags({ image: 'nginx' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TRPCError)
    expect(err).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Docker Hub is unreachable: type the tag yourself',
    })

    const fetch = mockFetch(() => json({ results: [] }))
    await expect(api.images.tags({ image: 'quay.io/org/app' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Tags are listed for Docker Hub images only, not quay.io: type the tag yourself',
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('needs an image name', async () => {
    await expect(api.images.tags({ image: '  ' })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })
})

/** The start of a real answer of the repository search for "postgres", checked by hand. */
const POSTGRES = {
  count: 53837,
  next: 'https://hub.docker.com/v2/search/repositories/?page=2&page_size=3&query=postgres',
  previous: null,
  results: [
    {
      repo_name: 'postgres',
      short_description:
        'The PostgreSQL object-relational database system provides reliability and data integrity.',
      star_count: 15074,
      pull_count: 13286955153,
      repo_owner: '',
      is_automated: false,
      is_official: true,
    },
    {
      repo_name: 'cimg/postgres',
      short_description: '',
      star_count: 9,
      pull_count: 903260537,
      repo_owner: '',
      is_automated: false,
      is_official: false,
    },
  ],
}

describe('searchHub', () => {
  it('asks the public repository search, without credentials, and maps the answer', async () => {
    const fetch = mockFetch(() => json(POSTGRES))
    await expect(searchHub('postgres')).resolves.toEqual([
      {
        name: 'postgres',
        description: POSTGRES.results[0]?.short_description,
        stars: 15074,
        pulls: 13286955153,
        official: true,
      },
      { name: 'cimg/postgres', description: '', stars: 9, pulls: 903260537, official: false },
    ])
    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0] as FetchArgs
    const u = new URL(url)
    expect(u.origin).toBe('https://hub.docker.com')
    expect(u.pathname).toBe('/v2/search/repositories/')
    expect(Object.fromEntries(u.searchParams)).toEqual({
      query: 'postgres',
      page_size: String(HUB_SEARCH_LIMIT),
    })
    const headers = new Headers(init.headers)
    expect(headers.get('user-agent')).toBe('space-station')
    expect(headers.has('authorization')).toBe(false)
    expect(headers.has('cookie')).toBe(false)
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('encodes the term and takes the limit given', async () => {
    const fetch = mockFetch(() => json({ results: [] }))
    await expect(searchHub('a b&page_size=1000', { limit: 3 })).resolves.toEqual([])
    const u = new URL((fetch.mock.calls[0] as FetchArgs)[0])
    expect(u.searchParams.get('query')).toBe('a b&page_size=1000')
    expect(u.searchParams.get('page_size')).toBe('3')
  })

  it('reads a result with fields missing or null', async () => {
    mockFetch(() =>
      json({ results: [{ repo_name: 'someone/app', short_description: null, pull_count: null }] }),
    )
    await expect(searchHub('app')).resolves.toEqual([
      { name: 'someone/app', description: '', stars: 0, pulls: 0, official: false },
    ])
  })

  it('throws a HubError when Docker Hub cannot answer', async () => {
    mockFetch(() => Promise.reject(new TypeError('fetch failed')))
    await expect(searchHub('postgres')).rejects.toThrow(new HubError('Docker Hub is unreachable'))
    mockFetch(hang)
    await expect(searchHub('postgres', { timeoutMs: 50 })).rejects.toThrow(
      new HubError('Docker Hub is unreachable (timed out)'),
    )
    mockFetch(() => json({}, 429))
    await expect(searchHub('postgres')).rejects.toThrow(new HubError("Docker Hub's rate limit is used up"))
    mockFetch(() => json({}, 503))
    await expect(searchHub('postgres')).rejects.toThrow(new HubError('Docker Hub answered 503'))
    mockFetch(() => json({}, 404))
    await expect(searchHub('postgres')).rejects.toThrow(new HubError('Docker Hub answered 404'))
    mockFetch(() => json({ results: [{ name: 'postgres' }] }))
    await expect(searchHub('postgres')).rejects.toThrow(new HubError('Docker Hub sent an unexpected answer'))
    mockFetch(() => new Response('<html>', { status: 200 }))
    await expect(searchHub('postgres')).rejects.toThrow(new HubError('Docker Hub sent an unexpected answer'))
  })

  it('passes on an abort by the caller as it is', async () => {
    mockFetch(hang)
    const ctl = new AbortController()
    const pending = searchHub('postgres', { signal: ctl.signal })
    ctl.abort()
    const err = await pending.catch((e: unknown) => e)
    expect(err).not.toBeInstanceOf(HubError)
    expect((err as Error).name).toBe('AbortError')
  })
})

describe('images.search', () => {
  /** A caller whose Docker is a daemon answering `searchImages`, or none at all. */
  function caller(
    searchImages?: (opts: { term: string; limit: number }) => Promise<unknown>,
    signal?: AbortSignal,
  ) {
    const get = vi.fn(() => {
      if (!searchImages) throw new DockerUnavailableError('Docker is not connected')
      return { docker: { searchImages: vi.fn(searchImages) } }
    })
    const api = appRouter.createCaller(
      {
        app: { docker: { get } } as unknown as App,
        user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
        token: 't',
        ip: '127.0.0.1',
        userAgent: 'test',
        secure: false,
        reply: {} as never,
      },
      // the signal a tRPC query gets, which ends with its request
      { signal },
    )
    return { api, get }
  }

  const DAEMON = [
    { name: 'postgres', description: 'The PostgreSQL database', star_count: 15000, is_official: true },
  ]

  it("gives Docker Hub's results with their pulls, without asking Docker", async () => {
    mockFetch(() => json(POSTGRES))
    const { api, get } = caller()
    const results = await api.images.search({ term: 'postgres' })
    expect(results.map((r) => [r.name, r.pulls, r.stars, r.official])).toEqual([
      ['postgres', 13286955153, 15074, true],
      ['cimg/postgres', 903260537, 9, false],
    ])
    expect(get).not.toHaveBeenCalled()
  })

  it('takes an empty answer from Docker Hub as it is', async () => {
    mockFetch(() => json({ results: [] }))
    const { api, get } = caller(() => Promise.resolve(DAEMON))
    await expect(api.images.search({ term: 'nothing-like-it' })).resolves.toEqual([])
    expect(get).not.toHaveBeenCalled()
  })

  it("asks the daemon's search when Docker Hub cannot answer, without pull counts", async () => {
    mockFetch(() => json({}, 503))
    const searchImages = vi.fn(() => Promise.resolve(DAEMON))
    const { api } = caller(searchImages)
    await expect(api.images.search({ term: 'postgres' })).resolves.toEqual([
      { name: 'postgres', description: 'The PostgreSQL database', stars: 15000, pulls: null, official: true },
    ])
    expect(searchImages).toHaveBeenCalledWith({ term: 'postgres', limit: HUB_SEARCH_LIMIT })
  })

  it('gives no suggestions when both fail', async () => {
    mockFetch(() => Promise.reject(new TypeError('fetch failed')))
    await expect(caller().api.images.search({ term: 'postgres' })).resolves.toEqual([])
    await expect(
      caller(() => Promise.reject(new Error('search failed'))).api.images.search({ term: 'postgres' }),
    ).resolves.toEqual([])
  })

  it('ends on an abort without asking the daemon', async () => {
    mockFetch(hang)
    const searchImages = vi.fn(() => Promise.resolve(DAEMON))
    const ctl = new AbortController()
    const { api, get } = caller(searchImages, ctl.signal)
    const pending = api.images.search({ term: 'postgres' }).catch((e: unknown) => e)
    ctl.abort()
    const err = await pending
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(HubError)
    expect(get).not.toHaveBeenCalled()
    expect(searchImages).not.toHaveBeenCalled()
  })
})

describe('compactCount', () => {
  it('says a count in a few characters', () => {
    expect(compactCount(0)).toBe('0')
    expect(compactCount(999)).toBe('999')
    expect(compactCount(1000)).toBe('1K')
    expect(compactCount(1234)).toBe('1.2K')
    expect(compactCount(9_960)).toBe('10K')
    expect(compactCount(12_345)).toBe('12K')
    expect(compactCount(999_499)).toBe('999K')
    expect(compactCount(999_960)).toBe('1M')
    expect(compactCount(1_050_000)).toBe('1.1M')
    expect(compactCount(10_000_000)).toBe('10M')
    expect(compactCount(903_260_537)).toBe('903M')
    expect(compactCount(1_500_000_000)).toBe('1.5B')
    expect(compactCount(13_286_955_153)).toBe('13B')
  })
})
