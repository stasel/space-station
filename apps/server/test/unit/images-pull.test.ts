import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { TRPCError } from '@trpc/server'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { createSession, validateSession } from '#/auth/sessions.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { imageWorkRunning } from '#/engine/image-tracking.ts'
import { inspectImage, PullError, type PullLayer, pullImage, pullOrLocal } from '#/engine/images.ts'
import { REDACTED, redactUrls } from '#/security/redact.ts'
import { appRouter } from '#/trpc/router.ts'
import { PULL_PROGRESS_MS, type PullUpdate } from '#/trpc/routers/infra.ts'
import { pullAnnouncement, pullProgress, pullStatusText } from '../../../web/src/lib/pull-progress.ts'

// The pull of the New service dialog (images.pull) and of deploys (pullOrLocal), against a fake dockerode whose pulls
// the tests drive event by event; and what the dialog makes of the layers (apps/web/src/lib/pull-progress.ts).

interface PullEvent {
  status?: string
  id?: string
  progressDetail?: { current?: number; total?: number }
  error?: string
  errorDetail?: { message?: string }
}

/** A pull the fake has answered: the stream it gave, and the handlers followProgress put on it. */
interface FakePull {
  ref: string
  opts: { abortSignal?: AbortSignal }
  stream: PassThrough
  output: PullEvent[]
  onProgress?: (e: PullEvent) => void
  onFinished?: (err: Error | null, output: PullEvent[]) => void
}

const dockerError = (statusCode: number, message: string) =>
  Object.assign(new Error(`(HTTP code ${statusCode}) ${message}`), { statusCode, json: { message } })

class FakeDocker {
  /** Images Docker has, by reference, as inspect answers them. */
  images = new Map<string, object>()
  pulls: FakePull[] = []
  /** What a pull request answers at once, before any progress (Docker's own refusal, e.g. no such repository). */
  refuse: Error | null = null
  inspects = 0
  modem = {
    followProgress: (
      stream: PassThrough,
      onFinished: FakePull['onFinished'],
      onProgress: FakePull['onProgress'],
    ) => {
      const pull = this.pulls.find((p) => p.stream === stream)
      if (!pull) throw new Error('not a stream of this fake')
      pull.onFinished = onFinished
      pull.onProgress = onProgress
    },
  }

  pull(ref: string, opts: FakePull['opts'], cb: (err: Error | null, stream?: PassThrough) => void) {
    // like docker-modem, the request is answered later, and only once
    queueMicrotask(() => {
      if (this.refuse) return cb(this.refuse)
      const pull: FakePull = { ref, opts, stream: new PassThrough(), output: [] }
      this.pulls.push(pull)
      cb(null, pull.stream)
    })
  }

  getImage(ref: string) {
    return {
      inspect: async () => {
        this.inspects++
        const image = this.images.get(ref)
        if (!image) throw dockerError(404, `No such image: ${ref}`)
        return image
      },
    }
  }

  get last(): FakePull {
    const p = this.pulls.at(-1)
    if (!p) throw new Error('no pull yet')
    return p
  }

  emit(e: PullEvent) {
    this.last.output.push(e)
    this.last.onProgress?.(e)
  }

  /** Ends the last pull: with an error event (the registry's message), or done, the image in place. */
  finish(error?: string, image?: object) {
    const p = this.last
    if (error) p.output.push({ error, errorDetail: { message: error } })
    else if (image) this.images.set(p.ref, image)
    p.onFinished?.(null, p.output)
  }
}

const image = (id: string, config: object = {}) => ({ Id: id, RepoDigests: [], Config: config })
const NGINX = image('sha256:nginx', {
  ExposedPorts: { '80/tcp': {} },
  Volumes: { '/var/cache/nginx': {} },
  Healthcheck: { Test: ['CMD', 'true'] },
  User: '101',
})

let fake = new FakeDocker()
afterEach(() => {
  vi.useRealTimers()
  fake = new FakeDocker()
})

const dir = mkdtempSync(join(tmpdir(), 'space-station-images-pull-'))
const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => quiet }
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
const db = new Db(join(dir, 'space-station.db'))
afterAll(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})
const app = {
  cfg: { dataDir: dir },
  log: quiet,
  db,
  docker: { get: () => ({ docker: fake }) },
  instanceId: 'images-pull',
} as unknown as App
db.run(
  `INSERT INTO users (id, username, password_hash, created_at, updated_at) VALUES ('u1', 'admin', 'x', 0, 0)`,
)
const { token } = createSession(db, 'u1', '127.0.0.1', 'test', { bound: false })
const credentials = { token, plain: false, key: undefined }
/** Subscriptions go over the WebSocket (no reply); aborting the signal is the browser unsubscribing. */
const ws = (signal?: AbortSignal, on: App = app) =>
  appRouter.createCaller(
    {
      app: on,
      user: validateSession(db, credentials),
      token,
      credentials,
      ip: '127.0.0.1',
      userAgent: 'test',
      secure: false,
      reply: null,
    },
    { signal },
  )

/** Lets the fake's answers and the subscription's queue run (microtasks and immediates, not timers). */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
}

/** Reads images.pull in the background: what it sent, and how it ended. */
async function subscribe(ref: string, signal?: AbortSignal, on: App = app) {
  const items: PullUpdate[] = []
  const stream = await ws(signal, on).images.pull({ ref })
  const ended = (async () => {
    for await (const item of stream) items.push(item)
  })().then(
    () => null,
    (err: TRPCError) => err,
  )
  await settle()
  return { items, ended }
}

const progress = (items: PullUpdate[]) =>
  items.flatMap((i) => (i.type === 'progress' ? [i.layers.map((l) => `${l.id} ${l.status}`)] : []))

describe('images.pull', () => {
  it('sends the layers at most every 250 ms, then what the dialog fills in from', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const sub = await subscribe('nginx:alpine')
    expect(fake.last.ref).toBe('nginx:alpine')
    // "Pulling from" names the tag, no layer; the two layers become the first snapshot at once
    fake.emit({ status: 'Pulling from library/nginx', id: 'alpine' })
    fake.emit({ status: 'Pulling fs layer', id: 'a1', progressDetail: {} })
    fake.emit({ status: 'Pulling fs layer', id: 'b2', progressDetail: {} })
    await vi.advanceTimersByTimeAsync(0)
    expect(progress(sub.items)).toEqual([['a1 Pulling fs layer', 'b2 Pulling fs layer']])

    // a burst of byte ticks: nothing more before 250 ms have passed, then one snapshot with the latest of each layer
    for (let i = 1; i <= 20; i++) {
      fake.emit({ status: 'Downloading', id: 'a1', progressDetail: { current: i * 100, total: 4000 } })
      await vi.advanceTimersByTimeAsync(10)
    }
    fake.emit({ status: 'Downloading', id: 'b2', progressDetail: { current: 50, total: 1000 } })
    expect(sub.items).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(PULL_PROGRESS_MS - 200)
    expect(sub.items).toHaveLength(2)
    expect(sub.items[1]).toEqual({
      type: 'progress',
      layers: [
        { id: 'a1', status: 'Downloading', current: 2000, total: 4000 },
        { id: 'b2', status: 'Downloading', current: 50, total: 1000 },
      ],
    })

    // a step without byte counts keeps the layer's size
    fake.emit({ status: 'Download complete', id: 'a1', progressDetail: {} })
    await vi.advanceTimersByTimeAsync(PULL_PROGRESS_MS)
    expect((sub.items[2] as { layers: PullLayer[] }).layers[0]).toEqual({
      id: 'a1',
      status: 'Download complete',
      current: null,
      total: 4000,
    })

    fake.finish(undefined, NGINX)
    await vi.advanceTimersByTimeAsync(0)
    expect(await sub.ended).toBeNull()
    expect(sub.items.at(-1)).toEqual({
      type: 'done',
      image: {
        ref: 'nginx:alpine',
        id: 'sha256:nginx',
        exposedPorts: [{ port: 80, protocol: 'tcp' }],
        volumes: ['/var/cache/nginx'],
        hasHealthcheck: true,
        user: '101',
      },
      fallback: null,
    })
    expect(sub.items.filter((i) => i.type === 'done')).toHaveLength(1)
  })

  it('adds :latest to a reference without a tag', async () => {
    const sub = await subscribe('redis')
    expect(fake.last.ref).toBe('redis:latest')
    fake.finish(undefined, image('sha256:redis'))
    expect(await sub.ended).toBeNull()
    expect(sub.items.at(-1)).toMatchObject({ type: 'done', image: { ref: 'redis:latest' }, fallback: null })
  })

  it("uses the server's copy when the registry fails, with the registry's message", async () => {
    fake.images.set('nginx:alpine', NGINX)
    const sub = await subscribe('nginx:alpine')
    fake.emit({ status: 'Pulling from library/nginx', id: 'alpine' })
    fake.finish('toomanyrequests: You have reached your pull rate limit')
    expect(await sub.ended).toBeNull()
    expect(sub.items.at(-1)).toEqual({
      type: 'done',
      image: expect.objectContaining({ ref: 'nginx:alpine', id: 'sha256:nginx', user: '101' }),
      fallback: 'toomanyrequests: You have reached your pull rate limit',
    })
  })

  it("fails with the registry's message when there is no copy to use", async () => {
    fake.refuse = dockerError(404, 'pull access denied for nope, repository does not exist')
    const sub = await subscribe('nope:1')
    const err = await sub.ended
    expect(err?.code).toBe('BAD_REQUEST')
    expect(err?.message).toBe('Cannot pull nope:1: pull access denied for nope, repository does not exist')
    expect(sub.items).toEqual([])

    // the same when the refusal comes as the stream's last event
    fake.refuse = null
    const again = await subscribe('ghcr.io/acme/app:2')
    fake.finish('manifest unknown')
    expect((await again.ended)?.message).toBe('Cannot pull ghcr.io/acme/app:2: manifest unknown')
  })

  it('hides what a URL in the registry message carries for access', async () => {
    const sub = await subscribe('nginx:alpine')
    fake.finish(
      'Get "https://user:hunter22@mirror.example.com/v2/blobs/sha256:ab?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA1": EOF',
    )
    const err = await sub.ended
    expect(err?.message).toBe(
      `Cannot pull nginx:alpine: Get "https://user:${REDACTED}@mirror.example.com/v2/blobs/sha256:ab?${REDACTED}": EOF`,
    )
    expect(err?.message).not.toMatch(/hunter22|deadbeef|AKIA1/)
  })

  it('says Docker is unavailable when it is not connected', async () => {
    // a subscription's body runs after the procedure's middleware has returned, so the middleware that says this for
    // queries and mutations cannot: images.pull says it itself
    const holder = new DockerHolder()
    holder.error = 'connect ENOENT /var/run/docker.sock'
    const sub = await subscribe('nginx:alpine', undefined, { ...app, docker: holder } as App)
    const err = await sub.ended
    expect(err?.code).toBe('PRECONDITION_FAILED')
    expect(err?.message).toBe('Docker is unavailable: connect ENOENT /var/run/docker.sock')
    expect(sub.items).toEqual([])
    expect(fake.pulls).toEqual([])
  })

  it('records an image the pull fetched for the cleanup, never the copy a failed pull fell back to', async () => {
    db.run('DELETE FROM tracked_images')
    const sub = await subscribe('redis')
    // the cleanup removes no image while the pull runs
    expect(imageWorkRunning()).toBe(true)
    fake.finish(undefined, image('sha256:redis'))
    expect(await sub.ended).toBeNull()
    expect(imageWorkRunning()).toBe(false)
    expect(db.all('SELECT image_id, ref, kind, unused_since FROM tracked_images')).toEqual([
      { image_id: 'sha256:redis', ref: 'redis:latest', kind: 'pulled', unused_since: null },
    ])

    fake.images.set('nginx:alpine', NGINX)
    const fallback = await subscribe('nginx:alpine')
    fake.finish('toomanyrequests: You have reached your pull rate limit')
    expect(await fallback.ended).toBeNull()
    expect(fallback.items.at(-1)).toMatchObject({ type: 'done', fallback: expect.any(String) })
    expect(db.all('SELECT image_id FROM tracked_images')).toEqual([{ image_id: 'sha256:redis' }])
    expect(imageWorkRunning()).toBe(false)
  })

  it('never records an image the pull found up to date: it may be one the admin pulled for other work', async () => {
    db.run('DELETE FROM tracked_images')
    db.run(
      `INSERT INTO tracked_images (image_id, ref, kind, first_seen_at, unused_since)
       VALUES ('sha256:redis', 'redis:latest', 'backfill', 5, 7)`,
    )
    fake.images.set('nginx:alpine', NGINX)
    fake.images.set('redis:latest', image('sha256:redis'))
    const same = await subscribe('nginx:alpine')
    fake.finish(undefined, NGINX)
    expect(await same.ended).toBeNull()
    expect(same.items.at(-1)).toMatchObject({ type: 'done', fallback: null })
    // an image the table knows from before keeps its kind, and counts as used now
    const known = await subscribe('redis')
    fake.finish(undefined, image('sha256:redis'))
    expect(await known.ended).toBeNull()
    expect(db.all('SELECT image_id, kind, first_seen_at, unused_since FROM tracked_images')).toEqual([
      { image_id: 'sha256:redis', kind: 'backfill', first_seen_at: 5, unused_since: null },
    ])
  })

  it('stops the pull when the browser unsubscribes, and never falls back then', async () => {
    fake.images.set('nginx:alpine', NGINX)
    const ac = new AbortController()
    const sub = await subscribe('nginx:alpine', ac.signal)
    const pull = fake.last
    fake.emit({ status: 'Downloading', id: 'a1', progressDetail: { current: 1, total: 10 } })
    await settle()
    const inspects = fake.inspects
    ac.abort()
    expect(await sub.ended).toBeNull()
    // the request to Docker ends with its signal, and the stream is torn down
    expect(pull.opts.abortSignal?.aborted).toBe(true)
    expect(pull.stream.destroyed).toBe(true)
    // no look for a local copy, and no answer
    expect(fake.inspects).toBe(inspects)
    expect(sub.items.some((i) => i.type === 'done')).toBe(false)
    // the registry's late answer changes nothing
    fake.finish('connection reset')
    await settle()
    expect(sub.items.some((i) => i.type === 'done')).toBe(false)
  })
})

describe('the digest of a local image (inspectImage)', () => {
  it("is its own repository's, also when the reference spells out Docker Hub", async () => {
    // one image pulled from two registries: Docker lists a digest for each, by its short name for Docker Hub
    const RepoDigests = ['ghcr.io/acme/app@sha256:1', 'acme/app@sha256:2', 'nginx@sha256:3']
    const digestOf = async (ref: string) => {
      fake.images.set(ref, { ...image('sha256:app'), RepoDigests })
      return (await inspectImage(fake as never, ref))?.repoDigest
    }
    expect(await digestOf('acme/app:1')).toBe('acme/app@sha256:2')
    expect(await digestOf('docker.io/acme/app:1')).toBe('acme/app@sha256:2')
    expect(await digestOf('docker.io/library/nginx:1')).toBe('nginx@sha256:3')
    expect(await digestOf('ghcr.io/acme/app:1')).toBe('ghcr.io/acme/app@sha256:1')
    // under no name of its own (one tagged by hand): the first, as before
    expect(await digestOf('mine:1')).toBe('ghcr.io/acme/app@sha256:1')
  })
})

describe('pullOrLocal, the pull rule of deploys and the dialog', () => {
  it('pulls, and reports no fallback', async () => {
    const pulled = pullOrLocal(fake as never, 'nginx:alpine')
    await settle()
    fake.finish(undefined, NGINX)
    expect(await pulled).toMatchObject({ info: { id: 'sha256:nginx' }, fallback: null, fetched: true })
  })

  it('tells a pull that found the image up to date from one that brought it', async () => {
    fake.images.set('nginx:alpine', NGINX)
    const same = pullOrLocal(fake as never, 'nginx:alpine')
    await settle()
    fake.finish(undefined, NGINX)
    expect(await same).toMatchObject({ info: { id: 'sha256:nginx' }, fallback: null, fetched: false })
    // the tag moved to another image: that one was fetched
    const moved = pullOrLocal(fake as never, 'nginx:alpine')
    await settle()
    fake.finish(undefined, image('sha256:newer'))
    expect(await moved).toMatchObject({ info: { id: 'sha256:newer' }, fetched: true })
  })

  it('a cancelled pull fails as cancelled, even with a local copy', async () => {
    fake.images.set('nginx:alpine', NGINX)
    const ac = new AbortController()
    const pulled = pullOrLocal(fake as never, 'nginx:alpine', { signal: ac.signal })
    await settle()
    ac.abort()
    const err = await pulled.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PullError)
    expect(err).toMatchObject({ kind: 'cancelled', message: 'Cancelled' })
    expect(fake.last.stream.destroyed).toBe(true)
  })

  it('does not ask Docker at all when the signal has already aborted', async () => {
    const ac = new AbortController()
    ac.abort()
    await expect(pullImage(fake as never, 'nginx:alpine', { signal: ac.signal })).rejects.toThrow('Cancelled')
    await settle()
    expect(fake.pulls).toEqual([])
  })

  it('fails without a local copy, with the registry message', async () => {
    const pulled = pullOrLocal(fake as never, 'nginx:alpine')
    await settle()
    fake.finish('manifest unknown')
    await expect(pulled).rejects.toMatchObject({ kind: 'failed', message: 'manifest unknown' })
  })

  it('fails as missing when the pull ends without the image in place', async () => {
    const pulled = pullOrLocal(fake as never, 'nginx:alpine')
    await settle()
    // Docker said the pull went through, but has no image by that name
    fake.finish()
    const err = await pulled.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PullError)
    expect(err).toMatchObject({ kind: 'missing', message: 'Image nginx:alpine is missing after the pull' })
  })

  it('still writes the readable lines a deploy log shows', async () => {
    const lines: string[] = []
    const layers: string[] = []
    const pulled = pullImage(fake as never, 'nginx:alpine', {
      onLine: (l) => lines.push(l),
      onLayer: (l) => layers.push(`${l.id} ${l.status} ${l.current}/${l.total}`),
    })
    await settle()
    fake.emit({ status: 'Pulling from library/nginx', id: 'alpine' })
    fake.emit({ status: 'Pulling fs layer', id: 'a1', progressDetail: {} })
    fake.emit({ status: 'Downloading', id: 'a1', progressDetail: { current: 5, total: 10 } })
    fake.emit({ status: 'Downloading', id: 'a1', progressDetail: { current: 6, total: 10 } })
    fake.emit({ status: 'Pull complete', id: 'a1', progressDetail: {} })
    fake.emit({ status: 'Digest: sha256:abc' })
    fake.finish(undefined, NGINX)
    await pulled
    expect(lines).toEqual([
      'alpine: Pulling from library/nginx',
      'a1: Pulling fs layer',
      'a1: Downloading 50%',
      'a1: Pull complete',
      'Digest: sha256:abc',
    ])
    expect(layers).toEqual([
      'a1 Pulling fs layer null/null',
      'a1 Downloading 5/10',
      'a1 Downloading 6/10',
      'a1 Pull complete null/10',
    ])
  })
})

describe('redactUrls', () => {
  it('hides passwords and query strings of URLs, and leaves the rest', () => {
    expect(redactUrls('Head "https://u:p4ss@host.example/v2/x": denied')).toBe(
      `Head "https://u:${REDACTED}@host.example/v2/x": denied`,
    )
    expect(redactUrls('Get https://cdn.example/blob?sig=1&exp=2 failed')).toBe(
      `Get https://cdn.example/blob?${REDACTED} failed`,
    )
    const plain = 'Get "http://127.0.0.1:5999/v2/": dial tcp 127.0.0.1:5999: connect: connection refused'
    expect(redactUrls(plain)).toBe(plain)
    expect(redactUrls('manifest unknown')).toBe('manifest unknown')
  })
})

describe("the dialog's progress (pullProgress)", () => {
  const layer = (id: string, status: string, current: number | null, total: number | null) => ({
    id,
    status,
    current,
    total,
  })

  it('is indeterminate until every layer still to come has a size', () => {
    expect(pullProgress([])).toEqual({ layers: 0, complete: 0, percent: null, extracting: false })
    const waiting = pullProgress([
      layer('a', 'Downloading', 50, 100),
      layer('b', 'Waiting', null, null),
      layer('c', 'Already exists', null, null),
    ])
    expect(waiting).toEqual({ layers: 3, complete: 1, percent: null, extracting: false })
    expect(pullStatusText('postgres:17', waiting)).toBe('Pulling postgres:17 · 1 of 3 layers')
  })

  it('is the share of the bytes once the sizes are known; layers already here do not count', () => {
    const p = pullProgress([
      layer('a', 'Downloading', 50, 100),
      layer('b', 'Pull complete', null, 300),
      layer('c', 'Already exists', null, null),
      // a tiny layer that never said its size: here, and too small to matter
      layer('d', 'Download complete', null, null),
    ])
    expect(p).toEqual({ layers: 4, complete: 2, percent: 87, extracting: false })
  })

  it('says when everything is downloaded and Docker unpacks the rest', () => {
    const p = pullProgress([layer('a', 'Extracting', 10, 100), layer('b', 'Pull complete', null, 100)])
    expect(p).toEqual({ layers: 2, complete: 1, percent: 100, extracting: true })
    expect(pullStatusText('redis:7', p)).toBe('Extracting redis:7 · 1 of 2 layers')
    expect(pullStatusText('redis:7', pullProgress([layer('a', 'Waiting', null, null)]))).toBe(
      'Pulling redis:7 · 0 of 1 layer',
    )
  })

  it('announces the image, then each quarter of the download, not every tick', () => {
    const at = (current: number) =>
      pullAnnouncement('nginx:1', pullProgress([layer('a', 'Downloading', current, 100)]))
    expect(pullAnnouncement('nginx:1', pullProgress([]))).toBe('Pulling nginx:1')
    expect(at(10)).toBe('Pulling nginx:1')
    expect(at(30)).toBe('Pulling nginx:1, 25% downloaded')
    expect(at(49)).toBe(at(30))
    expect(at(99)).toBe('Pulling nginx:1, 75% downloaded')
    expect(pullAnnouncement('nginx:1', pullProgress([layer('a', 'Extracting', 1, 100)]))).toBe(
      'Extracting nginx:1',
    )
  })
})
