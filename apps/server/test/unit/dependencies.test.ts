import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ContainerSnapshot, defaultSpec, type ServiceSpec } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { resolveEnv } from '#/core/env.ts'
import { getProject, getService, listServices, saveDraft, saveSpec } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { applyStaged, stagedSummary } from '#/engine/apply.ts'
import { cascadePlan, startWithDependencies, stopWithDependents } from '#/engine/dependencies.ts'
import { Engine } from '#/engine/engine.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// Depends on, on the server: the review's checks, the order an apply deploys in, and Start and Stop with what a
// service depends on (engine/dependencies.ts). A throwaway database; Docker is never connected. The engine's start,
// stop and health wait are replaced where a test says so, and its cached container states are a map the tests fill.

const quiet = {
  info() {},
  warn() {},
  debug() {},
  trace() {},
  fatal() {},
  error() {},
  child() {
    return quiet
  },
}

let dir: string
let app: App
let clock: number
let ids: number
let containers: Map<string, ContainerSnapshot>

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('missing')
  return v
}
const nextId = (prefix: string) => `${prefix}_${String(++ids).padStart(10, '0')}`
const spec = (dependsOn: string[] = []): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'nginx:alpine' }),
  dependsOn,
})

const api = () =>
  appRouter.createCaller({
    app,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'panel-dependencies-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  app = {
    cfg: { caddyHttpPort: 80, caddyHttpsPort: 443, port: 3000, dataDir: dir },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus: { change() {}, deploymentDone() {}, deploymentLog() {} },
    settings: new Settings(db),
    docker: new DockerHolder(),
    instanceId: 'unittest',
  } as unknown as App
  containers = new Map()
  app.engine = new Engine(app, { get: (id: string | null) => (id && containers.get(id)) || null } as never)
  clock = 1_000
  ids = 0
})

afterEach(() => {
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
})

function addProject(slug: string): string {
  const id = nextId('prj')
  app.db.run(
    `INSERT INTO projects (id, slug, name, shared_vars, created_at, updated_at) VALUES (:id, :slug, :slug, :v, :t, :t)`,
    { id, slug, v: storeVars(app.box, {}), t: ++clock },
  )
  return id
}

function addStaged(projectId: string, slug: string, s: ServiceSpec): string {
  const id = nextId('svc')
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, created_at, updated_at) VALUES (:id, :p, :slug, :slug, :t, :t)`,
    { id, p: projectId, slug, t: ++clock },
  )
  saveDraft(app, id, s)
  return id
}

/** A service applied and deployed, its container `state` (stopped by the user when not running). */
function addDeployed(
  projectId: string,
  slug: string,
  s: ServiceSpec,
  state: ContainerSnapshot['state'] = 'running',
): string {
  const id = addStaged(projectId, slug, s)
  saveSpec(app, id, s)
  // the env it runs with, as resolved now: the review compares the next deploy's with it
  const env = resolveEnv(app, must(getProject(app, projectId)), listServices(app, projectId), slug, {
    staged: false,
  }).env
  const dep = nextId('dep')
  const container = `ctr_${dep}`
  app.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, container_id, created_at)
     VALUES (:id, :s, :seq, 'active', 'apply', :spec, :env, :c, :t)`,
    {
      id: dep,
      s: id,
      seq: ++clock,
      spec: storeSpec(app.box, s),
      env: app.box.seal(JSON.stringify(env)),
      c: container,
      t: clock,
    },
  )
  app.db.run(
    'UPDATE services SET next_seq = :n, active_deployment_id = :d, desired_state = :ds WHERE id = :s',
    {
      n: clock + 1,
      d: dep,
      ds: state === 'running' ? 'running' : 'stopped',
      s: id,
    },
  )
  containers.set(container, {
    id: container,
    name: container,
    state,
    health: 'none',
    exitCode: state === 'running' ? null : 0,
    oomKilled: false,
    restartCount: 0,
    startedAt: 1,
    finishedAt: null,
  })
  return id
}

const stage = (serviceId: string, change: (s: ServiceSpec) => ServiceSpec) =>
  saveDraft(app, serviceId, change(must(getService(app, serviceId)?.spec)))
const summaryOf = (projectId: string) => stagedSummary(app, must(getProject(app, projectId)))
const slugsOf = (services: { slug: string }[]) => services.map((s) => s.slug)

describe('the review', () => {
  it('stages a new list as a live change', async () => {
    const p = addProject('shop')
    addDeployed(p, 'db', spec())
    const web = addDeployed(p, 'web', spec())
    stage(web, (s) => ({ ...s, dependsOn: ['db'] }))
    const item = must((await summaryOf(p)).items.find((i) => i.slug === 'web'))
    expect(item.kind).toBe('update')
    expect(item.strategy).toBe('live')
    expect(item.errors).toEqual([])
    expect(item.changes.map((c) => [c.label, c.after, c.impact])).toEqual([['Depends on', 'db', 'live']])
  })

  it('refuses the service itself, a service the project does not have, and a loop', async () => {
    const p = addProject('shop')
    const db = addDeployed(p, 'db', spec())
    addDeployed(p, 'web', spec(['db']))
    stage(db, (s) => ({ ...s, dependsOn: ['db', 'gone', 'web'] }))
    const item = must((await summaryOf(p)).items.find((i) => i.slug === 'db'))
    expect(item.errors).toEqual([
      'A service cannot depend on itself',
      'Depends on gone, which is not a service of this project',
      'Depends on web, which needs db: db → web → db is a loop',
    ])
  })

  it('refuses to delete a service another one still depends on, until that one drops it', async () => {
    const p = addProject('shop')
    const db = addDeployed(p, 'db', spec())
    const web = addDeployed(p, 'web', spec(['db']))
    addDeployed(p, 'worker', spec(['db']))
    app.db.run('UPDATE services SET pending_delete = 1 WHERE id = :id', { id: db })
    let del = must((await summaryOf(p)).items.find((i) => i.kind === 'delete'))
    expect(del.errors).toEqual(['web, worker depend on db: remove it from their Depends on first'])
    stage(web, (s) => ({ ...s, dependsOn: [] }))
    del = must((await summaryOf(p)).items.find((i) => i.kind === 'delete'))
    expect(del.errors).toEqual(['worker depends on db: remove it from their Depends on first'])
  })
})

describe('the apply', () => {
  it('deploys a service after the services it depends on', async () => {
    app.docker.conn = { docker: { listContainers: async () => [] } } as never
    const p = addProject('shop')
    const db = addDeployed(p, 'db', spec())
    const web = addDeployed(p, 'web', spec())
    stage(db, (s) => ({ ...s, source: { type: 'image', image: 'postgres:17' } }))
    stage(web, (s) => ({ ...s, dependsOn: ['db'], source: { type: 'image', image: 'nginx:1.28' } }))
    const queued: { id: string; after: boolean }[] = []
    const done = new Map<string, () => void>()
    app.engine.enqueue = (serviceId, opts) => {
      queued.push({ id: serviceId, after: !!opts.after })
      return `dep-${serviceId}`
    }
    app.engine.whenDone = (depId) =>
      new Promise<void>((resolve) => {
        done.set(depId, resolve)
      })
    await applyStaged(app, p, 'admin')
    expect(queued).toEqual([
      { id: db, after: false },
      { id: web, after: true },
    ])
  })
})

describe('a rollback to other dependencies', () => {
  /** Rolls back through the API; the engine records what it is asked to deploy. */
  async function rollBack(deploymentId: string) {
    app.docker.conn = { docker: { listContainers: async () => [] } } as never
    let from: string | undefined
    app.engine.enqueue = (_serviceId, opts) => {
      from = opts.from?.spec
      return 'dep-rollback'
    }
    const { warnings, problems, changes } = await api().deployments.rollbackPreview({ deploymentId })
    await api().services.rollback({ deploymentId })
    return { warnings, problems, from, changes }
  }
  const active = (serviceId: string) => must(getService(app, serviceId)?.activeDeploymentId)
  const listOf = (serviceId: string) => must(getService(app, serviceId)?.spec).dependsOn

  it('leaves out one that would close a loop now, and says so', async () => {
    const p = addProject('shop')
    const b = addDeployed(p, 'b', spec())
    addDeployed(p, 'c', spec())
    const a = addDeployed(p, 'a', spec(['b', 'c']))
    saveSpec(app, a, spec())
    saveSpec(app, b, spec(['a']))
    const stored = app.db.get<{ spec: string }>('SELECT spec FROM deployments WHERE id = :id', {
      id: active(a),
    })?.spec
    const { warnings, problems, from, changes } = await rollBack(active(a))
    expect(problems).toEqual([])
    expect(warnings).toEqual(['Depends on b is left out: a → b → a would be a loop'])
    // the preview lists what the rollback changes, so not the one it leaves out
    expect(changes).toMatchObject([{ label: 'Depends on', before: '–', after: 'c' }])
    expect(listOf(a)).toEqual(['c'])
    // the deployment itself is the exact snapshot
    expect(from).toBe(stored)
    // nothing refuses the next edit of either
    stage(a, (s) => ({ ...s, resources: { ...s.resources, memoryMb: 512 } }))
    stage(b, (s) => ({ ...s, resources: { ...s.resources, memoryMb: 512 } }))
    expect((await summaryOf(p)).items.map((i) => i.errors)).toEqual([[], []])
  })

  it('leaves out a service deleted since, and keeps one whose settings cannot be read', async () => {
    const p = addProject('shop')
    const broken = addDeployed(p, 'broken', spec())
    const web = addDeployed(p, 'web', spec(['broken', 'cache']))
    app.db.run(`UPDATE services SET spec = '{"source":42}' WHERE id = :id`, { id: broken })
    const { warnings, changes } = await rollBack(active(web))
    expect(warnings).toEqual(['Depends on cache is left out: it is not a service of this project any more'])
    expect(changes).toMatchObject([{ label: 'Depends on', before: 'broken, cache', after: 'broken' }])
    expect(listOf(web)).toEqual(['broken'])
    // what it leaves out is the only difference now: the preview lists no change
    expect((await rollBack(active(web))).changes).toEqual([])
  })

  it('restores a list that is still right as it was', async () => {
    const p = addProject('shop')
    addDeployed(p, 'db', spec())
    const web = addDeployed(p, 'web', spec(['db']))
    saveSpec(app, web, spec())
    expect((await rollBack(active(web))).warnings).toEqual([])
    expect(listOf(web)).toEqual(['db'])
  })
})

describe('Start and Stop with dependencies', () => {
  /** web → api → (db, cache); worker → db. */
  function stack(states: Partial<Record<string, ContainerSnapshot['state']>> = {}) {
    const p = addProject('shop')
    const ids = {
      db: addDeployed(p, 'db', spec(), states.db),
      cache: addDeployed(p, 'cache', spec(), states.cache),
      api: addDeployed(p, 'api', spec(['db', 'cache']), states.api),
      web: addDeployed(p, 'web', spec(['api']), states.web),
      worker: addDeployed(p, 'worker', spec(['db']), states.worker),
    }
    return { p, ids }
  }

  /** The engine's start, stop and health wait, recorded instead of run. */
  function recordActions(unhealthy: string[] = []) {
    const done: string[] = []
    const slug = (id: string) => must(getService(app, id)).slug
    app.engine.start = async (id, _actor, opts = {}) => {
      done.push(`start ${slug(id)}${opts.via ? ` via ${opts.via}` : ''}`)
    }
    app.engine.stop = async (id, _actor, opts = {}) => {
      done.push(`stop ${slug(id)}${opts.via ? ` via ${opts.via}` : ''}`)
    }
    app.engine.waitHealthy = async (id) => {
      done.push(`wait ${slug(id)}`)
      return unhealthy.includes(slug(id)) ? { ok: false, reason: 'Not healthy after 120s' } : { ok: true }
    }
    return done
  }

  it('plans the stopped services a start needs, deepest first, and the running ones a stop stops', () => {
    const { ids } = stack({ db: 'exited', cache: 'exited', api: 'exited', web: 'exited' })
    expect(slugsOf(cascadePlan(app, ids.web, 'start'))).toEqual(['db', 'cache', 'api'])
    // worker is the only one of db's that runs
    expect(slugsOf(cascadePlan(app, ids.db, 'stop'))).toEqual(['worker'])
  })

  it('leaves out what runs for a start, and what is stopped for a stop', () => {
    const { ids } = stack()
    expect(cascadePlan(app, ids.web, 'start')).toEqual([])
    const stopping = slugsOf(cascadePlan(app, ids.db, 'stop'))
    expect([...stopping].sort()).toEqual(['api', 'web', 'worker'])
    expect(stopping.indexOf('web')).toBeLessThan(stopping.indexOf('api'))
  })

  it('leaves out a service with no deployment', () => {
    const p = addProject('shop')
    addStaged(p, 'db', spec())
    const web = addDeployed(p, 'web', spec(['db']), 'exited')
    expect(cascadePlan(app, web, 'start')).toEqual([])
  })

  it('starts what a service needs first, each healthy before the next', async () => {
    const { ids } = stack({ db: 'exited', api: 'exited', web: 'exited' })
    const done = recordActions()
    await startWithDependencies(app, ids.web, 'admin')
    expect(done).toEqual(['start db via web', 'wait db', 'start api via web', 'wait api', 'start web'])
  })

  it('stops at a service that does not pass its health check, and does not start the one asked for', async () => {
    const { ids } = stack({ db: 'exited', api: 'exited', web: 'exited' })
    const done = recordActions(['db'])
    await expect(startWithDependencies(app, ids.web, 'admin')).rejects.toThrow(
      'db did not pass its health check (Not healthy after 120s), so web was not started',
    )
    expect(done).toEqual(['start db via web', 'wait db'])
  })

  it('hides the secrets of that service in what its check printed, which the browser gets', async () => {
    const p = addProject('shop')
    const base = spec()
    const db = addDeployed(p, 'db', {
      ...base,
      variables: { PW: { value: 'old-hunter2', secret: true, buildArg: false } },
      deploy: {
        ...base.deploy,
        healthTimeoutSeconds: 10,
        healthcheck: { type: 'command', command: ['check'], intervalSeconds: 5 },
      },
    })
    app.docker.conn = {
      docker: {
        getContainer: (id: string) => ({
          id,
          inspect: async () => ({
            Config: {},
            RestartCount: 0,
            State: {
              Running: true,
              StartedAt: new Date().toISOString(),
              Health: {
                Status: 'starting',
                Log: [{ ExitCode: 1, Output: 'login failed for app:old-hunter2' }],
              },
            },
          }),
        }),
      },
    } as never
    // changed since, but not deployed yet
    const now = must(getService(app, db)?.spec)
    saveSpec(app, db, {
      ...now,
      variables: { PW: { value: 'new-swordfish', secret: true, buildArg: false } },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const waited = app.engine.waitHealthy(db)
    await vi.advanceTimersByTimeAsync(15_000)
    vi.useRealTimers()
    expect((await waited).reason).toContain('exited with code 1: login failed for app:••••••')
  })

  it('waits for uptime when the image says HEALTHCHECK NONE, as its deploy did', async () => {
    const p = addProject('shop')
    const base = spec()
    const db = addDeployed(p, 'db', { ...base, deploy: { ...base.deploy, healthcheck: { type: 'image' } } })
    // Docker reports no health status for it, so waiting for "healthy" would only end at the timeout
    app.docker.conn = {
      docker: {
        getContainer: (id: string) => ({
          id,
          inspect: async () => ({
            Config: { Healthcheck: { Test: ['NONE'] } },
            RestartCount: 0,
            State: { Running: true, StartedAt: new Date(Date.now() - 60_000).toISOString() },
          }),
        }),
      },
    } as never
    await expect(app.engine.waitHealthy(db)).resolves.toEqual({ ok: true })
  })

  it('stops what needs a service first, the top-most first', async () => {
    const { ids } = stack()
    const done = recordActions()
    await stopWithDependents(app, ids.api, 'admin')
    expect(done).toEqual(['stop web via api', 'stop api'])
  })

  it('names the other services in services.cascade', async () => {
    const { ids } = stack({ db: 'exited', cache: 'exited' })
    expect(await api().services.cascade({ id: ids.api, action: 'start' })).toEqual([
      { id: ids.db, slug: 'db', name: 'db' },
      { id: ids.cache, slug: 'cache', name: 'cache' },
    ])
    expect(await api().services.cascade({ id: ids.cache, action: 'stop' })).toEqual([
      { id: ids.web, slug: 'web', name: 'web' },
      { id: ids.api, slug: 'api', name: 'api' },
    ])
  })
})

describe('duplicate', () => {
  it('keeps in another project only the services of the same names there', async () => {
    const shop = addProject('shop')
    const blog = addProject('blog')
    addDeployed(shop, 'db', spec())
    addDeployed(shop, 'cache', spec())
    const web = addDeployed(shop, 'web', spec(['db', 'cache']))
    addDeployed(blog, 'db', spec())
    const same = await api().services.duplicate({ id: web, name: 'web two' })
    expect(must(getService(app, same.id)).draft?.dependsOn).toEqual(['db', 'cache'])
    const other = await api().services.duplicate({ id: web, name: 'web', projectId: blog })
    expect(must(getService(app, other.id)).draft?.dependsOn).toEqual(['db'])
  })
})
