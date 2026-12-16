import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  describeTarget,
  MAX_TAG_PAGES,
  RegistryClient,
  RegistryError,
  registryTarget,
} from '#/docker/registry.ts'

// The anonymous registry client of the update checks (docker/registry.ts). fetch is mocked: no test reaches the
// network. The answers are shaped like Docker Hub's and GHCR's, as read by hand.

const DIGEST = `sha256:${'a'.repeat(64)}`

interface Call {
  url: string
  method: string
  headers: Record<string, string>
}

function mockFetch(answer: (url: URL, call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fn = vi.fn(async (input: URL | string, init: RequestInit = {}) => {
    const call = {
      url: String(input),
      method: init.method ?? 'GET',
      headers: (init.headers ?? {}) as Record<string, string>,
    }
    calls.push(call)
    return answer(new URL(String(input)), call)
  })
  vi.stubGlobal('fetch', fn)
  return calls
}

const challenge = (realm: string, service: string) =>
  new Response(null, {
    status: 401,
    headers: { 'www-authenticate': `Bearer realm="${realm}",service="${service}"` },
  })

/** A registry that wants an anonymous token from its realm, as Docker Hub and GHCR do. */
function tokenRegistry(
  serve: (url: URL, call: Call) => Response,
  realm = 'https://auth.docker.io/token',
  service = 'registry.docker.io',
) {
  return mockFetch((url, call) => {
    if (url.href.startsWith(realm)) return Response.json({ token: 'anon-token' })
    if (call.headers.authorization !== 'Bearer anon-token') return challenge(realm, service)
    return serve(url, call)
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('registryTarget', () => {
  it("fills in Docker Hub's defaults", () => {
    expect(registryTarget('nginx')).toEqual({
      host: 'registry-1.docker.io',
      repository: 'library/nginx',
      tag: 'latest',
    })
    expect(registryTarget('postgres:17-alpine')).toMatchObject({
      repository: 'library/postgres',
      tag: '17-alpine',
    })
    expect(registryTarget('docker.io/user/app:2')).toMatchObject({
      host: 'registry-1.docker.io',
      repository: 'user/app',
    })
  })

  it('reads another registry from the first component', () => {
    expect(registryTarget('ghcr.io/home-assistant/home-assistant:stable')).toEqual({
      host: 'ghcr.io',
      repository: 'home-assistant/home-assistant',
      tag: 'stable',
    })
    expect(registryTarget('registry.example.com:5000/team/app:1')).toMatchObject({
      host: 'registry.example.com:5000',
      repository: 'team/app',
    })
  })

  it('has nothing to check for a reference pinned to a digest', () => {
    expect(registryTarget(`nginx@${DIGEST}`)).toBeNull()
    expect(registryTarget(`nginx:1.27@${DIGEST}`)).toBeNull()
  })

  it('refuses a reference no registry can have', () => {
    expect(() => registryTarget('User/App:1')).toThrow(RegistryError)
  })

  it('describes a target as one would type it', () => {
    expect(describeTarget(registryTarget('nginx:1.27') as never)).toBe('nginx:1.27')
    expect(describeTarget(registryTarget('ghcr.io/org/app') as never, '2')).toBe('ghcr.io/org/app:2')
  })
})

describe('RegistryClient.digest', () => {
  it('gets an anonymous token for the repository, then HEADs the manifest', async () => {
    const calls = tokenRegistry(() => new Response(null, { headers: { 'docker-content-digest': DIGEST } }))
    const t = registryTarget('nginx:1.27') as NonNullable<ReturnType<typeof registryTarget>>
    const client = new RegistryClient()
    expect(await client.digest(t)).toBe(DIGEST)
    const token = new URL(calls[1]?.url ?? '')
    expect(token.searchParams.get('scope')).toBe('repository:library/nginx:pull')
    expect(token.searchParams.get('service')).toBe('registry.docker.io')
    expect(calls[2]).toMatchObject({
      method: 'HEAD',
      url: 'https://registry-1.docker.io/v2/library/nginx/manifests/1.27',
    })
    expect(calls[2]?.headers.accept).toContain('application/vnd.oci.image.index.v1+json')
    // the token is kept for the repository: another tag needs no new one
    await client.digest(t, '1.27.5')
    expect(calls.length).toBe(4)
    expect(
      calls.every((c) => !c.headers.authorization || c.headers.authorization === 'Bearer anon-token'),
    ).toBe(true)
  })

  it('asks a registry that needs no token directly', async () => {
    const calls = mockFetch(() => new Response(null, { headers: { 'docker-content-digest': DIGEST } }))
    expect(await new RegistryClient().digest(registryTarget('quay.io/prometheus/prometheus') as never)).toBe(
      DIGEST,
    )
    expect(calls.length).toBe(1)
  })

  it('hashes the manifest when a registry other than Docker Hub sends no digest header', async () => {
    const body = '{"schemaVersion":2}'
    mockFetch((_url, call) => new Response(call.method === 'GET' ? body : null))
    const { createHash } = await import('node:crypto')
    expect(await new RegistryClient().digest(registryTarget('example.com/app:1') as never)).toBe(
      `sha256:${createHash('sha256').update(body).digest('hex')}`,
    )
  })

  it('never GETs a manifest from Docker Hub, which would count as a pull', async () => {
    const calls = mockFetch(() => new Response(null))
    await expect(new RegistryClient().digest(registryTarget('nginx') as never)).rejects.toThrow(
      'Docker Hub sent no digest',
    )
    expect(calls.map((c) => c.method)).toEqual(['HEAD'])
  })

  it('says why a check failed, in words', async () => {
    const hub = registryTarget('nginx:nope') as never
    tokenRegistry(() => new Response(null, { status: 404 }))
    await expect(new RegistryClient().digest(hub)).rejects.toThrow(
      new RegistryError('Docker Hub has no nginx:nope', 'not-found'),
    )
    tokenRegistry(() => new Response(null, { status: 429 }))
    await expect(new RegistryClient().digest(hub)).rejects.toMatchObject({ kind: 'rate-limited' })
    tokenRegistry(() => new Response(null, { status: 503 }))
    await expect(new RegistryClient().digest(hub)).rejects.toThrow('Docker Hub answered 503')
    // a private repository, or one that does not exist: Docker Hub refuses the anonymous token's scope
    mockFetch((url) =>
      url.host === 'auth.docker.io'
        ? Response.json({ token: 'anon-token' })
        : challenge('https://auth.docker.io/token', 'registry.docker.io'),
    )
    await expect(new RegistryClient().digest(registryTarget('someone/private') as never)).rejects.toThrow(
      new RegistryError(
        'Docker Hub has no public repository someone/private: Space station checks public images only',
        'denied',
      ),
    )
    // a registry that wants a password
    mockFetch(() => new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="x"' } }))
    await expect(
      new RegistryClient().digest(registryTarget('example.com/app') as never),
    ).rejects.toMatchObject({
      kind: 'denied',
    })
  })

  it('never asks a realm over plain HTTP for a token', async () => {
    const calls = mockFetch(() => challenge('http://example.com/token', 'example.com'))
    await expect(
      new RegistryClient().digest(registryTarget('example.com/app') as never),
    ).rejects.toMatchObject({
      kind: 'denied',
    })
    expect(calls.length).toBe(1)
  })

  it('gives up on a registry that does not answer, and rethrows its own abort', async () => {
    mockFetch(
      () =>
        new Promise<Response>((_, reject) => {
          setTimeout(() => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), 5)
        }),
    )
    await expect(
      new RegistryClient({ timeoutMs: 1 }).digest(registryTarget('nginx') as never),
    ).rejects.toThrow('Docker Hub is unreachable (timed out)')
    const ac = new AbortController()
    ac.abort()
    mockFetch(() => Promise.reject(new DOMException('aborted', 'AbortError')))
    await expect(
      new RegistryClient({ signal: ac.signal }).digest(registryTarget('nginx') as never),
    ).rejects.toThrow('aborted')
  })
})

describe('RegistryClient.tags', () => {
  it('follows the pages a Link header names', async () => {
    const calls = tokenRegistry(
      (url) => {
        const last = url.searchParams.get('last')
        if (!last)
          return Response.json(
            { tags: ['1', '1.2'] },
            { headers: { link: '</v2/org/app/tags/list?last=1.2&n=1000>; rel="next"' } },
          )
        return Response.json({ tags: ['2', 'bad tag!'] })
      },
      'https://ghcr.io/token',
      'ghcr.io',
    )
    expect(await new RegistryClient().tags(registryTarget('ghcr.io/org/app:1') as never)).toEqual({
      tags: ['1', '1.2', '2'],
      complete: true,
    })
    expect(calls.at(-1)?.url).toBe('https://ghcr.io/v2/org/app/tags/list?last=1.2&n=1000')
  })

  it(`stops after ${MAX_TAG_PAGES} pages, and at a link to another host`, async () => {
    let page = 0
    tokenRegistry(() =>
      Response.json(
        { tags: [`t${page}`] },
        { headers: { link: `</v2/library/nginx/tags/list?last=t${page++}>; rel="next"` } },
      ),
    )
    const all = await new RegistryClient().tags(registryTarget('nginx') as never)
    expect(all.tags.length).toBe(MAX_TAG_PAGES)
    expect(all.complete).toBe(false)
    tokenRegistry(() =>
      Response.json(
        { tags: ['1'] },
        { headers: { link: '<https://elsewhere.example/v2/x/tags/list>; rel="next"' } },
      ),
    )
    expect(await new RegistryClient().tags(registryTarget('nginx') as never)).toEqual({
      tags: ['1'],
      complete: true,
    })
  })

  it('takes a null list as none, and refuses an answer that is not one', async () => {
    tokenRegistry(() => Response.json({ name: 'library/nginx', tags: null }))
    expect((await new RegistryClient().tags(registryTarget('nginx') as never)).tags).toEqual([])
    tokenRegistry(() => new Response('<html>'))
    await expect(new RegistryClient().tags(registryTarget('nginx') as never)).rejects.toThrow(
      'Docker Hub sent an unexpected tag list',
    )
  })

  it('refuses an answer that is too large', async () => {
    tokenRegistry(() => new Response('[]', { headers: { 'content-length': String(64 * 1024 * 1024) } }))
    await expect(new RegistryClient().tags(registryTarget('nginx') as never)).rejects.toThrow(
      'unexpectedly large answer',
    )
  })
})
