import { TRPCError } from '@trpc/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { HUB_TAGS_LIMIT, HubError, hubRepository, listHubTags } from '#/docker/hub.ts'
import { appRouter } from '#/trpc/router.ts'

// Docker Hub's tags API behind the tag picker of the New service dialog. fetch is mocked: no test reaches the network.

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
