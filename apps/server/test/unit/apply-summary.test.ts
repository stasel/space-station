import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ContainerSnapshot, defaultSpec, type ServiceSpec, type Variables } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type App, DockerHolder, DockerUnavailableError } from '#/app.ts'
import { resolveEnv } from '#/core/env.ts'
import { getProject, getService, listServices, saveDraft, saveSharedDraft, saveSpec } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { applyStaged, stagedSummary } from '#/engine/apply.ts'
import { Engine } from '#/engine/engine.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { mapping, route } from '../../../../packages/shared/test/fixtures/ports.ts'

// stagedSummary / applyStaged against a throwaway database. Docker is never connected: nothing here touches it.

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

const DOMAIN = 'dom_0000000001'

let dir: string
let app: App
let clock: number
let ids: number
/** The engine's cached container states (ContainerStates.get): every active deployment's container runs. */
let containers: Map<string, ContainerSnapshot>

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('missing')
  return v
}
const nextId = (prefix: string) => `${prefix}_${String(++ids).padStart(10, '0')}`
const v = (value: string): Variables[string] => ({ value, secret: false, buildArg: false })
const spec = (over: Partial<ServiceSpec> = {}): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'nginx:alpine' }),
  ...over,
})
/** HTTP addresses of the subdomains, all to one port. */
const routes = (containerPort: number, ...subdomains: string[]) =>
  subdomains.map((s) => route(s, containerPort, DOMAIN))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'panel-apply-summary-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  app = {
    cfg: { caddyHttpPort: 80, caddyHttpsPort: 443, port: 3000 },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus: { change() {}, deploymentDone() {} },
    settings: new Settings(db),
    docker: new DockerHolder(),
    instanceId: 'unittest',
  } as unknown as App
  containers = new Map()
  app.engine = new Engine(app, { get: (id: string | null) => (id && containers.get(id)) || null } as never)
  clock = 1_000
  ids = 0
  db.run(
    `INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES (:id, 'example.com', 'internal', 1, 1)`,
    { id: DOMAIN },
  )
})

afterEach(() => {
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
})

function addProject(slug: string): string {
  const id = nextId('prj')
  app.db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, :t, :t)`,
    {
      id,
      slug,
      t: ++clock,
    },
  )
  return id
}

/** A service that was applied and runs a deployment of exactly its spec. */
function addDeployed(projectId: string, slug: string, s: ServiceSpec): string {
  const id = addStaged(projectId, slug, s)
  saveSpec(app, id, s)
  activate(id)
  return id
}

/** A staged (never applied) service. */
function addStaged(projectId: string, slug: string, s: ServiceSpec): string {
  const id = nextId('svc')
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, created_at, updated_at) VALUES (:id, :p, :slug, :slug, :t, :t)`,
    { id, p: projectId, slug, t: ++clock },
  )
  saveDraft(app, id, s)
  return id
}

/** Records a deployment of the service's applied spec, with its env resolved now (or the given one). */
function record(serviceId: string, status: string, env?: Record<string, string>): string {
  const svc = must(getService(app, serviceId))
  const project = must(getProject(app, svc.projectId))
  const resolved =
    env ?? resolveEnv(app, project, listServices(app, project.id), svc.slug, { staged: false }).env
  const id = nextId('dep')
  app.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, created_at)
     VALUES (:id, :s, :seq, :status, 'apply', :spec, :env, :t)`,
    {
      id,
      s: serviceId,
      seq: ++clock,
      status,
      spec: storeSpec(app.box, must(svc.spec)),
      env: app.box.seal(JSON.stringify(resolved)),
      t: clock,
    },
  )
  if (status === 'active') {
    const container = `ctr_${id}`
    containers.set(container, {
      id: container,
      name: `${svc.slug}-${clock}`,
      state: 'running',
      health: 'none',
      exitCode: null,
      oomKilled: false,
      restartCount: 0,
      startedAt: clock,
      finishedAt: null,
    })
    app.db.run('UPDATE deployments SET container_id = :c WHERE id = :d', { c: container, d: id })
    app.db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: id, s: serviceId })
  }
  return id
}

/** Records an active deployment of the service's applied spec, with its env resolved now (or the given one). */
const activate = (serviceId: string, env?: Record<string, string>) => record(serviceId, 'active', env)

const stage = (serviceId: string, change: (s: ServiceSpec) => ServiceSpec) =>
  saveDraft(app, serviceId, change(must(getService(app, serviceId)?.spec)))

async function summaryOf(projectId: string) {
  return stagedSummary(app, must(getProject(app, projectId)))
}

async function errorsOf(projectId: string, serviceId: string): Promise<string[]> {
  return (await summaryOf(projectId)).items.find((i) => i.serviceId === serviceId)?.errors ?? []
}

describe('hostname uniqueness', () => {
  it('flags a hostname an older service takes from a newer one that serves it', async () => {
    const shop = addProject('shop')
    const a = addDeployed(shop, 'a', spec())
    addDeployed(shop, 'b', spec({ routes: routes(80, 'app') }))
    stage(a, (s) => ({ ...s, routes: routes(80, 'app') }))
    expect(await errorsOf(shop, a)).toEqual(['app.example.com is already used by shop/b'])
  })

  it('flags a hostname a newer service takes from an older one', async () => {
    const shop = addProject('shop')
    addDeployed(shop, 'a', spec({ routes: routes(80, 'app') }))
    const b = addDeployed(shop, 'b', spec())
    stage(b, (s) => ({ ...s, routes: routes(80, 'app') }))
    expect(await errorsOf(shop, b)).toEqual(['app.example.com is already used by shop/a'])
  })

  it('flags a hostname held by a service with the same slug in another project, in either order', async () => {
    const x = addProject('x')
    const y = addProject('y')
    const older = addDeployed(x, 'web', spec())
    addDeployed(y, 'web', spec({ routes: routes(80, 'shop') }))
    stage(older, (s) => ({ ...s, routes: routes(80, 'shop') }))
    expect(await errorsOf(x, older)).toEqual(['shop.example.com is already used by y/web'])

    saveDraft(app, older, null)
    const z = addProject('z')
    const newer = addStaged(z, 'web', spec({ routes: routes(80, 'shop') }))
    expect(await errorsOf(z, newer)).toEqual(['shop.example.com is already used by y/web'])
  })

  it('flags two staged services claiming the same hostname', async () => {
    const shop = addProject('shop')
    addStaged(shop, 'a', spec({ routes: routes(80, 'app') }))
    addStaged(shop, 'b', spec({ routes: routes(80, 'app') }))
    const summary = await summaryOf(shop)
    expect(summary.items.flatMap((i) => i.errors)).toEqual(['app.example.com is already used by shop/a'])
  })

  it('flags the same hostname on two ports of one service, through two domains', async () => {
    // lan of example.com and the bare lan.example.com: two HTTP addresses to the schema, one hostname to the proxy
    const LAN = 'dom_0000000002'
    app.db.run(
      `INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES (:id, 'lan.example.com', 'internal', 1, 1)`,
      { id: LAN },
    )
    const shop = addProject('shop')
    const app1 = addStaged(shop, 'app', spec({ routes: [...routes(80, 'lan'), route('@', 8080, LAN)] }))
    expect(await errorsOf(shop, app1)).toEqual(['lan.example.com is proxied to two ports (80 and 8080)'])
  })

  it("flags Space station's own hostname on the service that claims it, not by slug", async () => {
    app.settings.set('panelRoute', { domainId: DOMAIN, subdomain: 'panel' })
    const shop = addProject('shop')
    const blog = addProject('blog')
    addDeployed(blog, 'web', spec())
    const web = addStaged(shop, 'web', spec({ routes: routes(80, 'panel') }))
    expect(await errorsOf(shop, web)).toEqual(["panel.example.com is Space station's own hostname"])
  })

  it('flags a hostname that a LAN host forwards', async () => {
    app.settings.set('externalRoutes', [
      {
        id: 'lan_0000000001',
        domainId: DOMAIN,
        subdomain: 'dns2',
        target: '10.0.1.11:80',
        upstreamTls: false,
        createdAt: 1,
      },
    ])
    try {
      const shop = addProject('shop')
      const web = addStaged(shop, 'web', spec({ routes: routes(80, 'dns2') }))
      expect(await errorsOf(shop, web)).toEqual([
        'dns2.example.com is a LAN host that goes to 10.0.1.11:80 (Domains → LAN hosts)',
      ])
    } finally {
      app.settings.set('externalRoutes', [])
    }
  })

  it('lets a service keep its own hostname and move it to another port', async () => {
    const shop = addProject('shop')
    const a = addDeployed(shop, 'a', spec({ routes: routes(80, 'app') }))
    stage(a, (s) => ({ ...s, routes: routes(8080, 'app') }))
    expect(await errorsOf(shop, a)).toEqual([])
  })
})

describe('redeploys and predicted strategy', () => {
  it.each(['failed', 'deploying'])(
    'does not re-run a %s deploy of the applied spec with an unrelated apply',
    async (status) => {
      const shop = addProject('shop')
      const api = addDeployed(shop, 'api', spec({ variables: { LOG_LEVEL: v('info') } }))
      const web = addDeployed(shop, 'web', spec({ variables: { FOO: v('a') } }))
      // the LOG_LEVEL=debug deploy failed or still runs: the spec moved on, the active deployment did not
      saveSpec(app, api, spec({ variables: { LOG_LEVEL: v('debug') } }))
      record(api, status)
      stage(web, (s) => ({ ...s, variables: { FOO: v('b') } }))
      const summary = await summaryOf(shop)
      expect(summary.items.map((i) => `${i.kind} ${i.slug}`)).toEqual(['update web'])
      expect(summary.count).toBe(1)
    },
  )

  it('redeploys, and counts, a service whose referenced service was rolled back', async () => {
    const shop = addProject('shop')
    const db = addDeployed(shop, 'db', spec({ variables: { PASSWORD: v('two') } }))
    addDeployed(shop, 'api', spec({ variables: { DB_PASS: v('${{db.PASSWORD}}') } }))
    // services.rollback: db's spec goes back to an older deployment's, and only db is deployed
    saveSpec(app, db, spec({ variables: { PASSWORD: v('one') } }))
    activate(db)
    const summary = await summaryOf(shop)
    expect(summary.items.map((i) => [i.kind, i.slug, i.changes.map((c) => c.label)])).toEqual([
      ['redeploy', 'api', ['DB_PASS']],
    ])
    // nothing else is staged: the pill, the palette and the Deploy button still show it
    expect(summary.count).toBe(1)
  })

  it('redeploys the services a staged shared variable reaches, and counts them', async () => {
    const shop = addProject('shop')
    app.db.run('UPDATE projects SET shared_vars = :v WHERE id = :id', {
      v: storeVars(app.box, { TOKEN: v('one') }),
      id: shop,
    })
    addDeployed(shop, 'api', spec({ variables: { API_TOKEN: v('${{shared.TOKEN}}') } }))
    addDeployed(shop, 'web', spec())
    saveSharedDraft(app, shop, { TOKEN: v('two') })
    const summary = await summaryOf(shop)
    expect(summary.items.map((i) => [i.kind, i.slug, i.changes.map((c) => c.label)])).toEqual([
      ['redeploy', 'api', ['API_TOKEN']],
    ])
    expect(summary.items[0]?.changes[0]).toMatchObject({ after: 'resolved value changes', secret: true })
    // one shared variable edit and one redeployed service: the pill and the Deploy button say 2
    expect(summary.count).toBe(2)
  })

  it('predicts a new container when a live-only edit comes with a resolved env change', async () => {
    const shop = addProject('shop')
    const app1 = addDeployed(
      shop,
      'app',
      spec({
        routes: routes(3000, 'app'),
        mounts: [{ type: 'volume', volume: 'app-data', target: '/data', readOnly: false }],
        variables: { APP_URL: v('https://${{SPACE_STATION_PUBLIC_DOMAIN}}') },
      }),
    )
    stage(app1, (s) => ({ ...s, routes: routes(3000, 'web') }))
    const [item] = (await summaryOf(shop)).items
    expect(item?.strategy).toBe('recreate')
    expect(item?.changes.map((c) => [c.label, c.impact])).toEqual([
      ['HTTP app.example.com', 'live'],
      ['HTTP web.example.com', 'live'],
      ['APP_URL', 'restart'],
    ])
    // the derived entry is not a staged edit: the two HTTP addresses are
    expect((await summaryOf(shop)).count).toBe(2)
  })

  it('predicts a new container for a resource-only edit when a referenced shared variable is staged', async () => {
    const shop = addProject('shop')
    app.db.run('UPDATE projects SET shared_vars = :v WHERE id = :id', {
      v: storeVars(app.box, { TOKEN: v('one') }),
      id: shop,
    })
    const api = addDeployed(shop, 'api', spec({ variables: { API_TOKEN: v('${{shared.TOKEN}}') } }))
    stage(api, (s) => ({ ...s, resources: { ...s.resources, memoryMb: 512 } }))
    saveSharedDraft(app, shop, { TOKEN: v('two') })
    const summary = await summaryOf(shop)
    expect(summary.items.map((i) => [i.kind, i.strategy])).toEqual([['update', 'start-first']])
    expect(summary.count).toBe(2)
  })

  it('keeps a live prediction when only the commit SHA of the running build differs', async () => {
    const shop = addProject('shop')
    const api = addStaged(shop, 'api', spec())
    saveSpec(app, api, spec())
    const p = must(getProject(app, shop))
    const env = resolveEnv(app, p, listServices(app, shop), 'api', { staged: false, gitSha: 'abc1234' }).env
    expect(env.SPACE_STATION_GIT_SHA).toBe('abc1234')
    activate(api, env)
    stage(api, (s) => ({ ...s, resources: { ...s.resources, memoryMb: 512 } }))
    const summary = await summaryOf(shop)
    expect(summary.items.map((i) => [i.kind, i.strategy, i.changes.length])).toEqual([['update', 'live', 1]])
  })
})

describe('review warnings', () => {
  const exposed = (hostIp: string, hostPort = 5432) =>
    spec({ ports: [mapping(hostPort, hostPort, { hostIp })] })

  it('warns that a host port binds to every interface while no LAN IP is set', async () => {
    const shop = addProject('shop')
    addStaged(shop, 'db', exposed(''))
    const [item] = (await summaryOf(shop)).items
    expect(item?.warnings).toEqual([
      expect.objectContaining({ level: 'danger', message: expect.stringMatching(/no server LAN IP is set/) }),
    ])
    app.settings.set('serverLanIp', '192.168.1.10')
    expect((await summaryOf(shop)).items[0]?.warnings).toEqual([])
  })

  it('repeats the LAN IP warning on updates and redeploys, since it depends on the settings', async () => {
    const shop = addProject('shop')
    app.db.run('UPDATE projects SET shared_vars = :v WHERE id = :id', {
      v: storeVars(app.box, { TOKEN: v('one') }),
      id: shop,
    })
    const db = addDeployed(shop, 'db', { ...exposed(''), variables: { T: v('${{shared.TOKEN}}') } })
    const cache = addDeployed(shop, 'cache', {
      ...exposed('', 6379),
      variables: { T: v('${{shared.TOKEN}}') },
    })
    stage(db, (s) => ({ ...s, resources: { ...s.resources, memoryMb: 512 } }))
    saveSharedDraft(app, shop, { TOKEN: v('two') })
    const summary = await summaryOf(shop)
    for (const id of [db, cache])
      expect(summary.items.find((i) => i.serviceId === id)?.warnings.map((w) => w.level)).toEqual(['danger'])
  })

  it('warns when a staged service mounts a volume another service mounts, of this project or another', async () => {
    const shop = addProject('shop')
    const data = { type: 'volume' as const, volume: 'data', target: '/data', readOnly: false }
    const redis = addDeployed(shop, 'redis', spec({ mounts: [data] }))
    const vault = addStaged(shop, 'vault', spec({ mounts: [data] }))
    // volumes are server-wide: a volume of the same name in another project is the same folder
    const blog = addProject('blog')
    addDeployed(blog, 'pg', spec({ mounts: [data] }))
    // one on its way out (staged for deletion) is not named
    const old = addDeployed(blog, 'old', spec({ mounts: [data] }))
    app.db.run('UPDATE services SET pending_delete = 1 WHERE id = :id', { id: old })
    const summary = await summaryOf(shop)
    expect(summary.items.find((i) => i.serviceId === vault)?.warnings.map((w) => w.message)).toEqual([
      'Volume data is also mounted by redis, blog/pg: they read and write the same files',
    ])
    // a warning, never an error: sharing can be on purpose
    expect(summary.items.find((i) => i.serviceId === vault)?.errors).toEqual([])

    // sharing that was already applied is not repeated on every later edit
    saveSpec(app, vault, spec({ mounts: [data] }))
    stage(redis, (s) => ({ ...s, resources: { ...s.resources, memoryMb: 512 } }))
    expect((await summaryOf(shop)).items.flatMap((i) => i.warnings)).toEqual([])
  })
})

describe('applyStaged', () => {
  const deploymentsOf = (serviceId: string) =>
    app.db.all<{ status: string; trigger: string }>(
      'SELECT status, trigger FROM deployments WHERE service_id = :s ORDER BY seq',
      { s: serviceId },
    )

  /** Docker connected for applyStaged's check; every other call fails, like a daemon that went away. */
  function dockerConnected() {
    const docker = new Proxy({ listContainers: async () => [] } as Record<PropertyKey, unknown>, {
      get: (target, key) => {
        if (key in target || typeof key === 'symbol') return target[key]
        throw new Error('Docker went away')
      },
    })
    app.docker.conn = { docker } as never
  }

  it('queues the deployments before any staged delete runs, and a failed delete stops nothing else', async () => {
    dockerConnected()
    const shop = addProject('shop')
    const api = addDeployed(shop, 'api', spec({ variables: { V: v('1') } }))
    const oldWorker = addDeployed(shop, 'old-worker', spec())
    const cron = addDeployed(shop, 'cron', spec())
    stage(api, (s) => ({ ...s, source: { type: 'image', image: 'nginx:1.28' } }))
    app.db.run('UPDATE services SET pending_delete = 1 WHERE id IN (:a, :b)', { a: oldWorker, b: cron })

    const seen: string[] = []
    let release = () => {}
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    app.engine.deleteService = async (serviceId) => {
      // the deployment of api is already recorded when the first delete starts
      seen.push(`${serviceId === oldWorker ? 'old-worker' : 'cron'}:${deploymentsOf(api).length - 1}`)
      if (serviceId === oldWorker) {
        await blocked
        throw new Error('cannot remove container: could not kill')
      }
      app.db.run('DELETE FROM services WHERE id = :id', { id: serviceId })
      return { keptVolumes: [], failedVolumes: [] }
    }
    const applying = applyStaged(app, shop, 'admin')
    await expect.poll(() => seen.length).toBe(1)
    const queued = app.db.get<{ id: string }>(
      "SELECT id FROM deployments WHERE service_id = :s AND trigger = 'apply' AND status = 'queued'",
      { s: api },
    )
    expect(queued).toBeDefined()
    // the deploy waits for the deletes (a host port or hostname they free must be free first)
    const started = await Promise.race([
      app.engine.whenDone(must(queued).id).then(() => true),
      new Promise((r) => setTimeout(() => r(false), 50)),
    ])
    expect(started).toBe(false)

    release()
    const result = await applying
    expect(result.deploymentIds).toEqual([must(queued).id])
    expect(result.deleteErrors).toEqual(['old-worker: cannot remove container: could not kill'])
    expect(seen).toEqual(['old-worker:1', 'cron:1'])
    expect(must(getService(app, api)).spec?.source).toEqual({ type: 'image', image: 'nginx:1.28' })
    await app.engine.whenDone(must(queued).id)

    // the delete that failed is still staged; nothing else is
    const after = await summaryOf(shop)
    expect(after.items.map((i) => `${i.kind} ${i.slug}`)).toEqual(['delete old-worker'])
  })

  it('passes on the volumes a delete kept or could not remove, apart from the deletes that failed', async () => {
    dockerConnected()
    const shop = addProject('shop')
    const db = addDeployed(shop, 'db', spec())
    const cache = addDeployed(shop, 'cache', spec())
    // both staged for deletion with their volumes
    app.db.run('UPDATE services SET pending_delete = 2 WHERE id IN (:a, :b)', { a: db, b: cache })
    const asked: string[] = []
    app.engine.deleteService = async (serviceId, withVolumes) => {
      asked.push(`${serviceId === db ? 'db' : 'cache'} ${withVolumes}`)
      app.db.run('DELETE FROM services WHERE id = :id', { id: serviceId })
      return serviceId === db
        ? { keptVolumes: ['pg (used by blog/pg)'], failedVolumes: ['logs (Still in use by the container x)'] }
        : { keptVolumes: [], failedVolumes: [] }
    }

    const result = await applyStaged(app, shop, 'admin')

    expect(asked.sort()).toEqual(['cache true', 'db true'])
    // the services are gone: only their volumes are left, never reported as a failed delete
    expect(result.deleteErrors).toEqual([])
    expect(result.keptVolumes).toEqual([{ service: 'db', volume: 'pg (used by blog/pg)' }])
    expect(result.volumeErrors).toEqual([{ service: 'db', volume: 'logs (Still in use by the container x)' }])
    expect((await summaryOf(shop)).items).toEqual([])
  })

  /** What applyStaged queues, in order, and whether each waits for others. */
  function recordQueue() {
    const queued: string[] = []
    app.engine.enqueue = (serviceId, opts) => {
      queued.push(`${must(getService(app, serviceId)).slug}${opts.after ? ' waits' : ''}`)
      return `dep-${serviceId}`
    }
    app.engine.whenDone = async () => {}
    return queued
  }
  const DB_URL = 'postgres://${{db.SPACE_STATION_PRIVATE_DOMAIN}}/app'

  it('deploys a service after the one a staged shared variable makes it refer to', async () => {
    dockerConnected()
    const shop = addProject('shop')
    app.db.run('UPDATE projects SET shared_vars = :v WHERE id = :id', {
      v: storeVars(app.box, { DB: v('sqlite') }),
      id: shop,
    })
    addDeployed(shop, 'web', spec({ variables: { URL: v('${{shared.DB}}') } }))
    const db = addDeployed(shop, 'db', spec())
    stage(db, (s) => ({ ...s, source: { type: 'image', image: 'postgres:18' } }))
    saveSharedDraft(app, shop, { DB: v(DB_URL) })
    const queued = recordQueue()
    await applyStaged(app, shop, 'admin')
    expect(queued).toEqual(['db', 'web waits'])
  })

  it('does so in the first deploy of a project too, and not for a reference taken out', async () => {
    dockerConnected()
    const shop = addProject('shop')
    const web = addStaged(shop, 'web', spec({ variables: { URL: v('${{shared.DB}}') } }))
    const db = addStaged(shop, 'db', spec())
    saveSharedDraft(app, shop, { DB: v(DB_URL) })
    const queued = recordQueue()
    await applyStaged(app, shop, 'admin')
    expect(queued).toEqual(['db', 'web waits'])

    // both run now; the shared variable names another host
    activate(web)
    activate(db)
    queued.length = 0
    stage(db, (s) => ({ ...s, source: { type: 'image', image: 'postgres:18' } }))
    saveSharedDraft(app, shop, { DB: v('postgres://db.example.com/app') })
    await applyStaged(app, shop, 'admin')
    expect(queued.sort()).toEqual(['db', 'web'])
  })

  it('refuses while Docker is unavailable, and leaves every change staged', async () => {
    const shop = addProject('shop')
    const api = addDeployed(shop, 'api', spec())
    const old = addDeployed(shop, 'old', spec())
    stage(api, (s) => ({ ...s, source: { type: 'image', image: 'nginx:1.28' } }))
    app.db.run('UPDATE services SET pending_delete = 1 WHERE id = :id', { id: old })
    const draft = must(getService(app, api)).draft

    await expect(applyStaged(app, shop, 'admin')).rejects.toBeInstanceOf(DockerUnavailableError)
    // the same once it was connected and went away since
    dockerConnected()
    app.docker.unreachable = 'connect ENOENT /var/run/docker.sock'
    await expect(applyStaged(app, shop, 'admin')).rejects.toBeInstanceOf(DockerUnavailableError)
    await expect(applyStaged(app, shop, 'admin')).rejects.toThrow('connect ENOENT /var/run/docker.sock')
    expect(deploymentsOf(api)).toHaveLength(1)
    expect(must(getService(app, api)).draft).toEqual(draft)
    expect(must(getService(app, old)).pendingDelete).toBe(1)
    const after = await summaryOf(shop)
    expect(after.items.map((i) => `${i.kind} ${i.slug}`).sort()).toEqual(['delete old', 'update api'])
  })
})
