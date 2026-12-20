import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, githubSourceSchema, type ServiceSpec, type Source } from '@space-station/shared'
import type { FastifyBaseLogger } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { getService } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import {
  checkAll,
  checkService,
  dueWork,
  FIRST_CHECK_DELAY_MS,
  localClock,
  runAutoUpdates,
  serviceUpdate,
  setAutoUpdate,
  startUpdate,
  stopUpdateWork,
} from '#/engine/updates.ts'
import { SecretBox } from '#/security/secretbox.ts'

// The update checks (engine/updates.ts) on a throwaway database: what a check stores and what the card and sheet are
// told, the automatic pass's rules and the schedule's timing. The registries (and Docker Hub's own API) are a mocked
// fetch, git and the GitHub API mocked modules, Docker a stub that knows one image's digests.

const heads = vi.hoisted(() => ({ value: [] as { name: string; sha: string }[] }))
vi.mock('#/github/git.ts', () => ({ lsRemoteHeads: vi.fn(async () => heads.value) }))
vi.mock('#/github/api.ts', () => ({
  getCommit: vi.fn(async (_repo: string, sha: string) => ({
    sha,
    message: 'Fix the thing',
    author: 'a',
    date: 0,
  })),
}))

const D = (c: string) => `sha256:${c.repeat(64)}`
const quiet = { info() {}, warn() {}, error() {}, debug() {} } as unknown as FastifyBaseLogger

let dir = ''
let app: App
let ids = 0
const newId = (prefix: string) => `${prefix}_${String(++ids).padStart(10, '0')}`
/** Docker's digests of each image id (RepoDigests). */
let images: Map<string, string[]>
/**
 * The registry's answers: tag → digest, the tag list in the order it is listed (`pageSize` tags a page), and when
 * each tag's image was made, which Docker Hub's API gives and elsewhere the image's config.
 */
let registry: {
  digests: Map<string, string>
  tags: string[]
  pageSize: number
  created: Map<string, string>
  status: number
}
let fetches: string[]
let enqueued: { serviceId: string; trigger: string; actor: string }[]
let busy: Set<string>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'space-station-update-checks-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet)
  const db = new Db(file)
  images = new Map()
  registry = { digests: new Map(), tags: [], pageSize: 1000, created: new Map(), status: 200 }
  fetches = []
  enqueued = []
  busy = new Set()
  app = {
    db,
    box: new SecretBox(randomBytes(32)),
    settings: new Settings(db),
    log: quiet,
    bus: { change() {} },
    docker: new DockerHolder(),
  } as unknown as App
  app.docker.conn = {
    docker: {
      getImage: (id: string) => ({
        async inspect() {
          const d = images.get(id)
          if (!d) throw Object.assign(new Error('no such image'), { statusCode: 404 })
          return { Id: id, RepoDigests: d }
        },
      }),
    },
  } as never
  app.engine = {
    enqueue: (serviceId: string, o: { trigger: string; actor: string }) => {
      enqueued.push({ serviceId, trigger: o.trigger, actor: o.actor })
      return newId('dep')
    },
    whenDone: async () => {},
    busy: (id: string) => busy.has(id),
  } as never
  // a registry that needs no token, as Quay's and MCR's
  vi.stubGlobal('fetch', async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    fetches.push(`${method} ${url.pathname}`)
    if (registry.status !== 200) return new Response(null, { status: registry.status })
    const last = (path: string) => decodeURIComponent(path.slice(path.lastIndexOf('/') + 1))
    if (url.host === 'hub.docker.com') {
      const created = registry.created.get(last(url.pathname))
      return created ? Response.json({ last_updated: created }) : new Response(null, { status: 404 })
    }
    if (url.pathname.endsWith('/tags/list')) {
      const after = url.searchParams.get('last')
      const from = after ? registry.tags.indexOf(after) + 1 : 0
      const page = after && from === 0 ? [] : registry.tags.slice(from, from + registry.pageSize)
      const more = page.length > 0 && from + page.length < registry.tags.length
      const link = `<${url.pathname}?n=1000&last=${page.at(-1)}>; rel="next"`
      return Response.json({ tags: page }, { headers: more ? { link } : {} })
    }
    // an image's config, named after its tag
    if (url.pathname.includes('/blobs/'))
      return Response.json({ created: registry.created.get(last(url.pathname)) })
    const tag = last(url.pathname)
    if (method === 'GET')
      return registry.created.has(tag)
        ? Response.json({ config: { digest: `sha256:${tag}` } })
        : new Response(null, { status: 404 })
    const digest = registry.digests.get(tag)
    return digest
      ? new Response(null, { headers: { 'docker-content-digest': digest } })
      : new Response(null, { status: 404 })
  })
})

afterEach(async () => {
  await stopUpdateWork(app)
  vi.unstubAllGlobals()
  app.db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

const spec = (source: Source): ServiceSpec => defaultSpec(source)
const image = (ref: string): Source => ({ type: 'image', image: ref })

/**
 * A service whose active deployment ran `deployed` (default: its applied settings) from image `imageId` with
 * `repoDigest`; `applied` null for one never applied.
 */
function addService(o: {
  applied: ServiceSpec | null
  deployed?: ServiceSpec
  imageId?: string
  repoDigest?: string | null
  gitSha?: string
  stopped?: boolean
}): string {
  const project = newId('prj')
  app.db.run(`INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, 'P', 0, 0)`, {
    id: project,
    slug: project.replace('_', '-'),
  })
  const id = newId('svc')
  const dep = o.applied ? newId('dep') : null
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, desired_state, spec, active_deployment_id, created_at, updated_at)
     VALUES (:id, :p, 'app', 'App', :state, :spec, :dep, 0, 0)`,
    {
      id,
      p: project,
      state: o.stopped ? 'stopped' : 'running',
      spec: o.applied ? storeSpec(app.box, o.applied) : null,
      dep,
    },
  )
  if (dep && o.applied)
    app.db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, image_id, repo_digest, git_sha, created_at)
       VALUES (:id, :s, 1, 'active', 'apply', :spec, :image, :digest, :sha, 0)`,
      {
        id: dep,
        s: id,
        spec: storeSpec(app.box, o.deployed ?? o.applied),
        image: o.imageId ?? null,
        digest: o.repoDigest ?? null,
        sha: o.gitSha ?? null,
      },
    )
  return id
}

/** A second deployment becomes the active one, as a deploy or a rollback leaves it. */
function redeployed(serviceId: string): void {
  const dep = newId('dep')
  const svc = getService(app, serviceId)
  app.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, created_at)
     VALUES (:id, :s, 2, 'active', 'update', :spec, 1)`,
    { id: dep, s: serviceId, spec: storeSpec(app.box, svc?.spec as ServiceSpec) },
  )
  app.db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: dep, s: serviceId })
}

function view(serviceId: string) {
  const svc = getService(app, serviceId)
  if (!svc) throw new Error('no service')
  const active = app.db.get<never>('SELECT * FROM deployments WHERE id = :id', { id: svc.activeDeploymentId })
  return serviceUpdate(app, svc, active ?? null)
}

describe('image checks', () => {
  const ref = 'quay.io/acme/app:1.2'

  it('finds an update within the tag by digest, and names its version', async () => {
    images.set('sha256:img1', [`quay.io/acme/app@${D('a')}`])
    registry.digests = new Map([
      ['1.2', D('b')],
      ['1.2.10', D('b')],
      ['1.2.9', D('a')],
    ])
    registry.tags = ['1.1', '1.2', '1.2.9', '1.2.10', '1.3', '2.0', '2.1', '2.2-rc1']
    const id = addService({
      applied: spec(image(ref)),
      imageId: 'sha256:img1',
      repoDigest: `quay.io/acme/app@${D('a')}`,
    })
    expect(await checkService(app, id)).toBe('available')
    // no dates (the registry gives none): the tags beyond go by their numbers
    expect(view(id)).toMatchObject({
      kind: 'image',
      pinned: false,
      available: true,
      version: '1.2.10',
      newer: ['2.1', '1.3'],
      error: null,
    })
  })

  it('leaves out a tag beyond last pushed long before the current one, as old numberings leave behind', async () => {
    // linuxserver/qbittorrent: 20.04.1 and 14.3.9 are years older than 5.3.1
    registry.digests = new Map([['5.3.1', D('a')]])
    registry.tags = ['4.6.7', '5.3.1', '6.0.0', '14.3.9', '20.04.1', 'latest']
    registry.created = new Map([
      ['5.3.1', '2026-12-13T22:29:15Z'],
      ['6.0.0', '2026-12-18T10:00:00Z'],
      ['14.3.9', '2022-01-06T18:15:27Z'],
      ['20.04.1', '2021-11-29T03:59:15Z'],
    ])
    const id = addService({
      applied: spec(image('linuxserver/qbittorrent:5.3.1')),
      repoDigest: `x@${D('a')}`,
    })
    expect(await checkService(app, id)).toBe('current')
    expect(view(id)?.newer).toEqual(['6.0.0'])
    // on Docker Hub the dates come from its own API: a GET of a manifest would count as a pull
    expect(fetches.filter((f) => f.startsWith('GET') && f.includes('/manifests/'))).toEqual([])
    expect(fetches).toContain('GET /v2/namespaces/linuxserver/repositories/qbittorrent/tags/20.04.1')
  })

  it('reads a long tag list again from the tag, as one listed in push order has the newer versions last', async () => {
    // ghcr.io/immich-app/immich-server: tens of thousands of tags, a tag per commit and per pull request
    const commits = Array.from({ length: 25 }, (_, i) => `commit-${i}`)
    registry.tags = ['v1.36.0', ...commits, 'v3.0.0', 'v3', 'pr-1', 'v3.4.3', 'v4.0.0', 'v4']
    registry.pageSize = 1
    registry.digests = new Map([
      ['v3', D('a')],
      ['v3.4.3', D('a')],
    ])
    const id = addService({
      applied: spec(image('ghcr.io/immich-app/immich-server:v3')),
      repoDigest: `x@${D('a')}`,
    })
    expect(await checkService(app, id)).toBe('current')
    expect(view(id)).toMatchObject({ version: 'v3.4.3', running: 'v3.4.3', newer: ['v4'] })
  })

  it('knows the running version once the tag names it, and keeps it when the tag moves on', async () => {
    images.set('sha256:img1', [`quay.io/acme/app@${D('a')}`])
    registry.digests = new Map([
      ['1.2', D('a')],
      ['1.2.9', D('a')],
    ])
    registry.tags = ['1.2', '1.2.9']
    const id = addService({ applied: spec(image(ref)), imageId: 'sha256:img1' })
    expect(await checkService(app, id)).toBe('current')
    expect(view(id)).toMatchObject({ available: false, version: '1.2.9', running: '1.2.9' })
    registry.digests = new Map([
      ['1.2', D('c')],
      ['1.2.10', D('c')],
    ])
    registry.tags = ['1.2', '1.2.9', '1.2.10']
    expect(await checkService(app, id)).toBe('available')
    expect(view(id)).toMatchObject({ available: true, version: '1.2.10', running: '1.2.9' })
  })

  it('counts a digest Docker knows the image by, or the image id of the containerd store, as running', async () => {
    registry.digests = new Map([['1.2', D('a')]])
    const byId = addService({ applied: spec(image(ref)), imageId: D('a') })
    expect(await checkService(app, byId)).toBe('current')
    const byRecord = addService({
      applied: spec(image(ref)),
      imageId: 'sha256:gone',
      repoDigest: `x@${D('a')}`,
    })
    expect(await checkService(app, byRecord)).toBe('current')
  })

  it('shows facts only for the deployment they were found for', async () => {
    registry.digests = new Map([['1.2', D('b')]])
    const id = addService({ applied: spec(image(ref)), repoDigest: `x@${D('a')}` })
    await checkService(app, id)
    expect(view(id)?.available).toBe(true)
    redeployed(id)
    // not checked for the new deployment yet: the check after the deploy says what it runs
    expect(view(id)).toMatchObject({ available: false, version: null, running: null, checkedAt: null })
  })

  it('claims no update while a failed deploy of other settings left the old deployment active', async () => {
    registry.digests = new Map([['1.3', D('b')]])
    const id = addService({
      applied: spec(image('quay.io/acme/app:1.3')),
      deployed: spec(image(ref)),
      repoDigest: `x@${D('a')}`,
    })
    expect(await checkService(app, id)).toBe('current')
    expect(view(id)?.available).toBe(false)
  })

  it('keeps what it found when a check fails, and says why', async () => {
    registry.digests = new Map([['1.2', D('b')]])
    registry.tags = ['1.2', '2.0']
    const id = addService({ applied: spec(image(ref)), repoDigest: `x@${D('a')}` })
    await checkService(app, id)
    registry.status = 429
    expect(await checkService(app, id)).toBe('failed')
    expect(view(id)).toMatchObject({
      available: true,
      newer: ['2.0'],
      error: "quay.io's rate limit is used up; the next check tries again",
    })
  })

  it('checks nothing for an image pinned to a digest, a service never applied, or one staged for deletion', async () => {
    const pinned = addService({ applied: spec(image(`quay.io/acme/app@${D('a')}`)) })
    expect(await checkService(app, pinned)).toBe('current')
    expect(view(pinned)).toMatchObject({ pinned: true, available: false })
    const never = addService({ applied: null })
    expect(await checkService(app, never)).toBe('skipped')
    expect(view(never)).toBeNull()
    const leaving = addService({ applied: spec(image(ref)) })
    app.db.run('UPDATE services SET pending_delete = 1 WHERE id = :id', { id: leaving })
    expect(await checkService(app, leaving)).toBe('skipped')
    expect(fetches).toEqual([])
  })

  it('asks the registry once per repository in a pass', async () => {
    registry.digests = new Map([
      ['1.2', D('b')],
      ['1.3', D('a')],
    ])
    addService({ applied: spec(image(ref)), repoDigest: `x@${D('a')}` })
    addService({ applied: spec(image(ref)), repoDigest: `x@${D('a')}` })
    addService({ applied: spec(image('quay.io/acme/app:1.3')), repoDigest: `x@${D('a')}` })
    const summary = await checkAll(app)
    expect(summary).toMatchObject({ checked: 3, available: 2, failed: 0 })
    expect(fetches.filter((f) => f.endsWith('/manifests/1.2')).length).toBe(1)
    expect(fetches.filter((f) => f.endsWith('/tags/list')).length).toBe(1)
    expect(app.settings.get('lastUpdateCheck')).toMatchObject({ checked: 3, available: 2 })
  })
})

describe('GitHub checks', () => {
  const source = githubSourceSchema.parse({ type: 'github', repo: 'acme/app', branch: 'main' })
  const SHA1 = '1'.repeat(40)
  const SHA2 = '2'.repeat(40)

  it("finds the branch's newer commit, with its message", async () => {
    heads.value = [{ name: 'main', sha: SHA2 }]
    const id = addService({ applied: spec(source), gitSha: SHA1 })
    expect(await checkService(app, id)).toBe('available')
    expect(view(id)).toMatchObject({
      kind: 'github',
      available: true,
      version: '2222222',
      running: '1111111',
      message: 'Fix the thing',
      newer: [],
    })
    heads.value = [{ name: 'main', sha: SHA1 }]
    expect(await checkService(app, id)).toBe('current')
  })

  it('never checks a pinned commit, and says when the branch is gone', async () => {
    const pinned = addService({ applied: spec({ ...source, commit: SHA1 }), gitSha: SHA1 })
    expect(await checkService(app, pinned)).toBe('current')
    expect(view(pinned)?.pinned).toBe(true)
    heads.value = []
    const gone = addService({ applied: spec(source), gitSha: SHA1 })
    expect(await checkService(app, gone)).toBe('failed')
    expect(view(gone)?.error).toBe('There is no branch main in acme/app')
  })
})

describe('automatic updates', () => {
  const ref = 'quay.io/acme/app:1.2'

  it('updates the services whose switch is on, each new version once', async () => {
    registry.digests = new Map([['1.2', D('b')]])
    const on = addService({ applied: spec(image(ref)), repoDigest: `x@${D('a')}` })
    const off = addService({ applied: spec(image(ref)), repoDigest: `x@${D('a')}` })
    setAutoUpdate(app, on, true)
    expect(await runAutoUpdates(app)).toBe(1)
    expect(enqueued).toEqual([{ serviceId: on, trigger: 'update', actor: 'auto-update' }])
    expect(view(off)?.auto).toBe(false)
    // the update failed its health check and rolled back: the same version is not tried again
    expect(await runAutoUpdates(app)).toBe(0)
    // a newer one is
    registry.digests = new Map([['1.2', D('c')]])
    expect(await runAutoUpdates(app)).toBe(1)
  })

  it('never tries again a version the Update button installed and a rollback undid', async () => {
    registry.digests = new Map([['1.2', D('b')]])
    const id = addService({ applied: spec(image(ref)), repoDigest: `x@${D('a')}` })
    setAutoUpdate(app, id, true)
    await checkService(app, id)
    startUpdate(app, id, 'admin')
    expect(await runAutoUpdates(app)).toBe(0)
  })

  it('leaves a stopped or busy service for another day', async () => {
    registry.digests = new Map([['1.2', D('b')]])
    const stopped = addService({ applied: spec(image(ref)), repoDigest: `x@${D('a')}`, stopped: true })
    const working = addService({ applied: spec(image(ref)), repoDigest: `x@${D('a')}` })
    setAutoUpdate(app, stopped, true)
    setAutoUpdate(app, working, true)
    busy.add(working)
    expect(await runAutoUpdates(app)).toBe(0)
    expect(enqueued).toEqual([])
  })

  it('keeps the switch through checks, and drops its row with the service', async () => {
    registry.digests = new Map([['1.2', D('b')]])
    const id = addService({ applied: spec(image(ref)), repoDigest: `x@${D('a')}` })
    setAutoUpdate(app, id, true)
    await checkService(app, id)
    expect(view(id)?.auto).toBe(true)
    app.db.run('DELETE FROM deployments WHERE service_id = :id', { id })
    app.db.run('DELETE FROM services WHERE id = :id', { id })
    expect(app.db.get('SELECT * FROM service_updates WHERE service_id = :id', { id })).toBeUndefined()
  })
})

describe('the schedule', () => {
  const H = 3_600_000
  const base = {
    startedAt: 0,
    timeZone: 'Europe/Amsterdam',
    autoHour: 4,
    lastAutoDay: null,
    anyAuto: true,
    checkHours: 6,
    lastCheckAt: null,
  }

  it('runs the automatic pass in its hour, once a day, in summer time too', () => {
    // 29 March 2026: the clocks go from 02:00 to 03:00 in Amsterdam; 04:00 CEST is 02:00 UTC
    const at = Date.UTC(2026, 2, 29, 2, 30)
    expect(localClock(at, 'Europe/Amsterdam')).toEqual({ day: '2026-03-29', hour: 4 })
    expect(dueWork({ ...base, now: at })).toEqual({ kind: 'auto', day: '2026-03-29' })
    expect(dueWork({ ...base, now: at, lastAutoDay: '2026-03-29' })).toEqual({ kind: 'check' })
    expect(dueWork({ ...base, now: at, anyAuto: false })).toEqual({ kind: 'check' })
    // 03:30 in winter is not 04:00
    expect(
      dueWork({ ...base, now: Date.UTC(2026, 0, 10, 2, 30), lastCheckAt: Date.UTC(2026, 0, 10, 1) }),
    ).toBeNull()
  })

  it('checks once the interval has passed, not in the first minutes after a start, and never at 0', () => {
    const now = Date.UTC(2026, 5, 1, 12)
    expect(dueWork({ ...base, now, lastCheckAt: now - 5 * H })).toBeNull()
    expect(dueWork({ ...base, now, lastCheckAt: now - 6 * H })).toEqual({ kind: 'check' })
    expect(dueWork({ ...base, now, startedAt: now - FIRST_CHECK_DELAY_MS + 1 })).toBeNull()
    expect(dueWork({ ...base, now, checkHours: 0 })).toBeNull()
    // a clock set back: the last check looks to come
    expect(dueWork({ ...base, now, lastCheckAt: now + H })).toEqual({ kind: 'check' })
  })
})
