import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ContainerSnapshot, defaultSpec, type ServiceSpec, type Variables } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { projectInputs, resolveEnv } from '#/core/env.ts'
import { saveGlobalVars } from '#/core/global-vars.ts'
import { getProject, getService, listServices, saveDraft, saveSharedDraft, saveSpec } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { ApplyError, applyStaged, derivedRedeploys, stagedSummary } from '#/engine/apply.ts'
import { Engine } from '#/engine/engine.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'
import { mapping, route } from '../../../../packages/shared/test/fixtures/ports.ts'

// Edits made while an apply's checks run, rollbacks checked like an apply, redeploys derived from the resolved env (after a rollback, for a GitHub commit,
// in the projects list and on the cards), the predicted strategy and resource limits Docker refuses. A throwaway
// database; Docker is never connected (a stub answers `docker info` where a test says so).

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
const W = 'a'.repeat(40)
const X = 'b'.repeat(40)
const Y = 'c'.repeat(40)

let dir: string
let app: App
let clock: number
let ids: number
/** The engine's cached container states: every active deployment's container runs unless a test says otherwise. */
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
const github = (over: Partial<ServiceSpec> = {}): ServiceSpec => ({
  ...defaultSpec({ type: 'github', repo: 'owner/web', branch: 'main' } as never),
  ...over,
})
/** HTTP addresses of the subdomains, all to one port. */
const routes = (containerPort: number, ...subdomains: string[]) =>
  subdomains.map((s) => route(s, containerPort, DOMAIN))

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
  dir = mkdtempSync(join(tmpdir(), 'panel-apply-staged-'))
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
  db.run(
    `INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES (:id, 'example.com', 'internal', 1, 1)`,
    { id: DOMAIN },
  )
})

afterEach(() => {
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
})

function addProject(slug: string, shared: Variables = {}): string {
  const id = nextId('prj')
  app.db.run(
    `INSERT INTO projects (id, slug, name, shared_vars, created_at, updated_at) VALUES (:id, :slug, :slug, :v, :t, :t)`,
    { id, slug, v: storeVars(app.box, shared), t: ++clock },
  )
  return id
}

/** Applies shared variables directly (as an apply of the shared draft does). */
const setShared = (projectId: string, shared: Variables) =>
  app.db.run('UPDATE projects SET shared_vars = :v WHERE id = :id', {
    v: storeVars(app.box, shared),
    id: projectId,
  })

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

/** A service that was applied and runs a deployment of exactly its spec. */
function addDeployed(projectId: string, slug: string, s: ServiceSpec, env?: Record<string, string>): string {
  const id = addStaged(projectId, slug, s)
  saveSpec(app, id, s)
  record(id, 'active', { env })
  return id
}

/** Records a deployment of the service's applied spec, with its env resolved now (or the given one). */
function record(
  serviceId: string,
  status: string,
  opts: { env?: Record<string, string>; gitSha?: string | null; trigger?: string } = {},
): string {
  const svc = must(getService(app, serviceId))
  const project = must(getProject(app, svc.projectId))
  const resolved =
    opts.env ?? resolveEnv(app, project, listServices(app, project.id), svc.slug, { staged: false }).env
  const id = nextId('dep')
  app.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, git_sha, created_at)
     VALUES (:id, :s, :seq, :status, :trigger, :spec, :env, :sha, :t)`,
    {
      id,
      s: serviceId,
      seq: ++clock,
      status,
      trigger: opts.trigger ?? 'apply',
      spec: storeSpec(app.box, must(svc.spec)),
      env: app.box.seal(JSON.stringify(resolved)),
      sha: opts.gitSha ?? null,
      t: clock,
    },
  )
  app.db.run('UPDATE services SET next_seq = :n WHERE id = :s', { n: clock + 1, s: serviceId })
  if (status === 'active') {
    const container = `ctr_${id}`
    containers.set(container, snapshot(container, 'running'))
    app.db.run('UPDATE deployments SET container_id = :c WHERE id = :d', { c: container, d: id })
    app.db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: id, s: serviceId })
  }
  return id
}

const snapshot = (id: string, state: ContainerSnapshot['state']): ContainerSnapshot => ({
  id,
  name: id,
  state,
  health: 'none',
  exitCode: state === 'running' ? null : 0,
  oomKilled: false,
  restartCount: 0,
  startedAt: 1,
  finishedAt: null,
})

const stage = (serviceId: string, change: (s: ServiceSpec) => ServiceSpec) =>
  saveDraft(app, serviceId, change(must(getService(app, serviceId)?.spec)))

const summaryOf = (projectId: string) => stagedSummary(app, must(getProject(app, projectId)))
const kinds = async (projectId: string) =>
  (await summaryOf(projectId)).items.map((i) => [i.kind, i.slug, i.changes.map((c) => c.label)])

/** Rolls back through the API; the engine runs the rollback deployment (it fails at once: no Docker). */
async function rollBack(deploymentId: string): Promise<string> {
  const { deploymentId: id } = await api().services.rollback({ deploymentId })
  await app.engine.whenDone(id)
  return id
}

describe('an apply whose staged changes change while its checks wait for Docker', () => {
  /**
   * web's image and the shared X are staged. `meanwhile` runs while the checks wait for the container list; the apply
   * is refused, and nothing it checked was promoted or deployed.
   */
  async function refusedAfter(
    meanwhile: (p: { shop: string; web: string; other: string; old: string; fresh: string }) => void,
  ) {
    const shop = addProject('shop')
    const web = addDeployed(shop, 'web', spec())
    const other = addDeployed(shop, 'other', spec())
    const old = addDeployed(shop, 'old', spec())
    const fresh = addStaged(shop, 'fresh', spec())
    stage(web, (s) => ({ ...s, source: { type: 'image', image: 'nginx:1.28' } }))
    saveSharedDraft(app, shop, { X: v('1') })
    app.db.run('UPDATE services SET pending_delete = 2 WHERE id = :id', { id: old })
    const p = { shop, web, other, old, fresh }
    app.docker.conn = {
      docker: {
        async listContainers() {
          meanwhile(p)
          return []
        },
      },
    } as never
    const deleted = vi.spyOn(app.engine, 'deleteService')
    const queued = vi.spyOn(app.engine, 'enqueue')
    const err = await applyStaged(app, shop, 'admin').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApplyError)
    expect((err as ApplyError).problems).toEqual([
      'The staged changes changed while they were checked: review them and deploy again',
    ])
    expect(deleted).not.toHaveBeenCalled()
    expect(queued).not.toHaveBeenCalled()
    expect(must(getService(app, web)).draft?.source).toEqual({ type: 'image', image: 'nginx:1.28' })
    expect(must(getProject(app, shop)).shared).toEqual({})
    return p
  }

  it('is refused for an edit of another service, which stays staged', async () => {
    const { other } = await refusedAfter((p) =>
      stage(p.other, (s) => ({ ...s, source: { type: 'image', image: 'nginx:3' } })),
    )
    expect(must(getService(app, other)).spec?.source).toEqual({ type: 'image', image: 'nginx:alpine' })
    expect(must(getService(app, other)).draft?.source).toEqual({ type: 'image', image: 'nginx:3' })
  })

  it('is refused for a shared variable, which is not lost', async () => {
    const { shop } = await refusedAfter((p) => saveSharedDraft(app, p.shop, { X: v('1'), Y: v('2') }))
    expect(must(getProject(app, shop)).sharedDraft).toEqual({ X: v('1'), Y: v('2') })
  })

  it('is refused when a staged deletion is taken back, and deletes nothing', async () => {
    const { old } = await refusedAfter((p) =>
      app.db.run('UPDATE services SET pending_delete = 0 WHERE id = :id', { id: p.old }),
    )
    expect(must(getService(app, old)).pendingDelete).toBe(0)
  })

  it('is refused when a new service is discarded or another one is staged', async () => {
    await refusedAfter((p) => app.db.run('DELETE FROM services WHERE id = :id', { id: p.fresh }))
    app.db.run('DELETE FROM services')
    app.db.run('DELETE FROM projects')
    await refusedAfter((p) => addStaged(p.shop, 'late', spec()))
  })

  it('goes ahead when only a name or a place on the canvas changed', async () => {
    const shop = addProject('shop')
    const web = addDeployed(shop, 'web', spec())
    stage(web, (s) => ({ ...s, source: { type: 'image', image: 'nginx:1.28' } }))
    app.docker.conn = {
      docker: {
        async listContainers() {
          app.db.run("UPDATE services SET name = 'Site', canvas_x = 1, canvas_y = 2, updated_at = 5")
          return []
        },
      },
    } as never
    app.engine.enqueue = (serviceId) => `dep-${serviceId}`
    app.engine.whenDone = async () => {}
    expect((await applyStaged(app, shop, 'admin')).deploymentIds).toEqual([`dep-${web}`])
  })
})

describe('a rollback is checked like an apply', () => {
  /** old-web served app.example.com in deployment #1; the hostname moved to new-web since. */
  function movedHostname() {
    const shop = addProject('shop')
    const oldWeb = addDeployed(shop, 'old-web', spec({ routes: routes(80, 'app') }))
    const first = must(getService(app, oldWeb)?.activeDeploymentId)
    saveSpec(app, oldWeb, spec())
    record(oldWeb, 'active')
    const newWeb = addDeployed(shop, 'new-web', spec({ routes: routes(80, 'app') }))
    return { shop, oldWeb, newWeb, first }
  }

  it('refuses to take back a hostname another service serves now, and the preview says so', async () => {
    const { oldWeb, first } = movedHostname()
    const before = must(getService(app, oldWeb)).spec
    const preview = await api().deployments.rollbackPreview({ deploymentId: first })
    expect(preview.problems).toEqual(['app.example.com is already used by shop/new-web'])
    await expect(api().services.rollback({ deploymentId: first })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'app.example.com is already used by shop/new-web',
    })
    // nothing changed and nothing was deployed
    expect(must(getService(app, oldWeb)).spec).toEqual(before)
    expect(
      app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM deployments WHERE trigger = 'rollback'")?.n,
    ).toBe(0)
  })

  it('also counts a hostname another service has staged, and Space station’s own', async () => {
    const shop = addProject('shop')
    const web = addDeployed(shop, 'web', spec({ routes: routes(80, 'app', 'panel') }))
    const first = must(getService(app, web)?.activeDeploymentId)
    saveSpec(app, web, spec())
    record(web, 'active')
    const other = addDeployed(shop, 'other', spec())
    stage(other, (s) => ({ ...s, routes: routes(80, 'app') }))
    app.settings.set('panelRoute', { domainId: DOMAIN, subdomain: 'panel' })
    expect((await api().deployments.rollbackPreview({ deploymentId: first })).problems).toEqual([
      'app.example.com is already used by shop/other (staged)',
      "panel.example.com is Space station's own hostname",
    ])
  })

  it('refuses a host port another service publishes now, and a shared network deleted since', async () => {
    const shop = addProject('shop')
    app.db.run(`INSERT INTO networks (id, slug, created_at) VALUES ('net_0000000001', 'backend', 1)`)
    const db = addDeployed(
      shop,
      'db',
      spec({
        ports: [mapping(5432, 15432)],
        networking: { mode: 'bridge', shared: ['backend'] },
      }),
    )
    const first = must(getService(app, db)?.activeDeploymentId)
    saveSpec(app, db, spec())
    record(db, 'active')
    addDeployed(addProject('blog'), 'pg', spec({ ports: [mapping(5432, 15432)] }))
    app.db.run("DELETE FROM networks WHERE slug = 'backend'")
    await expect(api().services.rollback({ deploymentId: first })).rejects.toThrow(
      'Host port 15432/tcp is already used by service pg\nShared network backend does not exist',
    )
  })

  it('keeps an edit staged while its checks wait for Docker: the rollback is refused', async () => {
    const shop = addProject('shop')
    const web = addDeployed(shop, 'web', spec({ variables: { V: v('1') } }))
    const first = must(getService(app, web)?.activeDeploymentId)
    saveSpec(app, web, spec({ variables: { V: v('2') } }))
    record(web, 'active')
    app.docker.conn = {
      docker: {
        async listContainers() {
          stage(web, (s) => ({ ...s, variables: { V: v('3') } }))
          return []
        },
      },
    } as never
    await expect(api().services.rollback({ deploymentId: first })).rejects.toThrow(
      'Discard or apply the staged changes of this service first',
    )
    expect(must(getService(app, web)).draft?.variables).toEqual({ V: v('3') })
    expect(must(getService(app, web)).spec?.variables).toEqual({ V: v('2') })
  })

  it('goes ahead when nothing clashes, its own hostnames and ports included', async () => {
    const shop = addProject('shop')
    const web = addDeployed(
      shop,
      'web',
      spec({ ports: [mapping(80, 8080)], routes: routes(80, 'app'), variables: { V: v('1') } }),
    )
    const first = must(getService(app, web)?.activeDeploymentId)
    saveSpec(
      app,
      web,
      spec({ ports: [mapping(80, 8080)], routes: routes(80, 'app'), variables: { V: v('2') } }),
    )
    record(web, 'active')
    expect((await api().deployments.rollbackPreview({ deploymentId: first })).problems).toEqual([])
    const id = await rollBack(first)
    expect(
      app.db.get<{ trigger: string }>('SELECT trigger FROM deployments WHERE id = :id', { id })?.trigger,
    ).toBe('rollback')
    expect(must(getService(app, web)).spec?.variables).toEqual({ V: v('1') })
  })
})

describe('after a rollback of the service itself', () => {
  it('stages nothing, and only a staged edit it references redeploys it', async () => {
    const shop = addProject('shop', { API_URL: v('https://v1') })
    const web = addDeployed(shop, 'web', spec({ variables: { URL: v('${{shared.API_URL}}') } }))
    const first = must(getService(app, web)?.activeDeploymentId)
    const other = addDeployed(shop, 'other', spec({ variables: { A: v('1') } }))
    setShared(shop, { API_URL: v('https://v2') })
    record(web, 'active')
    // web broke on v2: back to #1, which runs with v1 again
    await rollBack(first)
    expect((await summaryOf(shop)).count).toBe(0)
    expect((await api().projects.list()).find((p) => p.id === shop)?.staged).toBe(0)

    // an unrelated edit does not take web along (it would deploy v2 again)
    stage(other, (s) => ({ ...s, variables: { A: v('2') } }))
    expect(await kinds(shop)).toEqual([['update', 'other', ['A']]])
    // a staged edit of what it references does
    saveSharedDraft(app, shop, { API_URL: v('https://v3') })
    expect(await kinds(shop)).toEqual([
      ['update', 'other', ['A']],
      ['redeploy', 'web', ['URL']],
    ])
  })

  it('lists every restored value the redeploy for a staged edit replaces', async () => {
    const shop = addProject('shop', { API_URL: v('https://v1'), TOKEN: v('one') })
    const web = addDeployed(
      shop,
      'web',
      spec({ variables: { URL: v('${{shared.API_URL}}'), T: v('${{shared.TOKEN}}') } }),
    )
    const first = must(getService(app, web)?.activeDeploymentId)
    setShared(shop, { API_URL: v('https://v2'), TOKEN: v('one') })
    record(web, 'active')
    await rollBack(first)
    expect((await summaryOf(shop)).count).toBe(0)
    // the redeploy resolves URL to v2 again, not only T
    saveSharedDraft(app, shop, { API_URL: v('https://v2'), TOKEN: v('two') })
    expect(await kinds(shop)).toEqual([['redeploy', 'web', ['T', 'URL']]])
    // a staged edit back to what the rollback deployed redeploys nothing
    saveSharedDraft(app, shop, { API_URL: v('https://v1'), TOKEN: v('one') })
    expect(await kinds(shop)).toEqual([])
  })

  it('does not block other applies with a reference that no longer resolves; it is a warning', async () => {
    const shop = addProject('shop', { API_URL: v('https://v1') })
    const web = addDeployed(shop, 'web', spec({ variables: { URL: v('${{shared.API_URL}}') } }))
    const first = must(getService(app, web)?.activeDeploymentId)
    const other = addDeployed(shop, 'other', spec({ variables: { A: v('1') } }))
    // the shared key was renamed since
    setShared(shop, { API_BASE: v('https://v2') })
    saveSpec(app, web, spec({ variables: { URL: v('${{shared.API_BASE}}') } }))
    record(web, 'active')
    await rollBack(first)
    stage(other, (s) => ({ ...s, variables: { A: v('2') } }))
    const summary = await stagedSummary(app, must(getProject(app, shop)), { forApply: true })
    expect(summary.errors).toEqual([])
    expect(summary.warnings).toEqual(['web → URL: ${{shared.API_URL}} is not defined in shared variables'])
    expect(summary.items.map((i) => [i.kind, i.slug, i.errors])).toEqual([['update', 'other', []]])
  })

  it('still blocks an apply whose staged edits break a reference', async () => {
    const shop = addProject('shop', { API_URL: v('https://v1') })
    addDeployed(shop, 'web', spec({ variables: { URL: v('${{shared.API_URL}}') } }))
    saveSharedDraft(app, shop, { API_BASE: v('https://v1') })
    const summary = await summaryOf(shop)
    expect(summary.items.map((i) => [i.kind, i.slug, i.errors])).toEqual([
      ['redeploy', 'web', ['URL: ${{shared.API_URL}} is not defined in shared variables']],
    ])
    expect(summary.warnings).toEqual([])
  })
})

describe('a GitHub service whose variables reference its commit', () => {
  const release = () => github({ variables: { RELEASE: v('${{SPACE_STATION_GIT_SHA}}') } })
  const envAt = (sha: string) => ({ RELEASE: sha, SPACE_STATION_GIT_SHA: sha })

  function runningW() {
    const shop = addProject('shop', { TOKEN: v('one') })
    const web = addStaged(shop, 'web', release())
    saveSpec(app, web, release())
    record(web, 'active', { env: { ...resolvedNow(web), ...envAt(W) }, gitSha: W })
    expect(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM deployments')?.n).toBe(1)
    return { shop, web }
  }
  const resolvedNow = (serviceId: string) => {
    const svc = must(getService(app, serviceId))
    const project = must(getProject(app, svc.projectId))
    return resolveEnv(app, project, listServices(app, project.id), svc.slug, { staged: false, gitSha: '' })
      .env
  }

  it('stages nothing while a build of a newer commit runs or after it failed', async () => {
    const { shop, web } = runningW()
    record(web, 'failed', { env: { ...resolvedNow(web), ...envAt(X) }, gitSha: X })
    expect((await summaryOf(shop)).count).toBe(0)
    record(web, 'building', { env: { ...resolvedNow(web), ...envAt(Y) }, gitSha: Y, trigger: 'redeploy' })
    expect((await summaryOf(shop)).count).toBe(0)
  })

  it('stages nothing while the commit of a redeploy is not known yet, or after it ended before', async () => {
    const { shop, web } = runningW()
    // withCommit(env, ''): the references are blank and SPACE_STATION_GIT_SHA is left out
    record(web, 'queued', { env: { ...resolvedNow(web), RELEASE: '' }, trigger: 'redeploy' })
    expect((await summaryOf(shop)).count).toBe(0)
    expect((await api().projects.list())[0]?.staged).toBe(0)
  })

  it('stages nothing for a commit deploy that is still queued (its row has no git_sha yet)', async () => {
    const { shop, web } = runningW()
    record(web, 'queued', { env: { ...resolvedNow(web), ...envAt(Y) }, trigger: 'commit' })
    expect((await summaryOf(shop)).count).toBe(0)
  })

  it('is still redeployed for a staged edit it references', async () => {
    const { shop, web } = runningW()
    saveSpec(app, web, { ...release(), variables: { ...release().variables, T: v('${{shared.TOKEN}}') } })
    record(web, 'failed', { env: { ...resolvedNow(web), ...envAt(X) }, gitSha: X })
    saveSharedDraft(app, shop, { TOKEN: v('two') })
    expect(await kinds(shop)).toEqual([['redeploy', 'web', ['T']]])
  })
})

describe('a service redeployed for its resolved variables alone', () => {
  it('is staged in the projects list and marked on its card', async () => {
    const shop = addProject('shop')
    const db = addDeployed(shop, 'db', spec({ variables: { PASSWORD: v('one') } }))
    const first = must(getService(app, db)?.activeDeploymentId)
    const apiSvc = addDeployed(shop, 'api', spec({ variables: { DB_PASS: v('${{db.PASSWORD}}') } }))
    saveSpec(app, db, spec({ variables: { PASSWORD: v('two') } }))
    record(db, 'active')
    record(apiSvc, 'active')
    expect((await api().projects.list())[0]?.staged).toBe(0)

    await rollBack(first)
    expect(await kinds(shop)).toEqual([['redeploy', 'api', ['DB_PASS']]])
    const list = await api().projects.list()
    const project = await api().projects.get({ slug: 'shop' })
    expect(list[0]?.staged).toBe(1)
    expect(project.stagedCount).toBe(1)
    expect(project.services.map((s) => [s.slug, s.staged, s.redeployStaged])).toEqual([
      ['db', false, false],
      ['api', false, true],
    ])
  })
})

describe('resolving many services of a project', () => {
  /** A project where values go through every scope, applied and staged, some of them broken. */
  function mixed(): string {
    const secret = (value: string) => ({ ...v(value), secret: true })
    saveGlobalVars(app, { TZ: v('UTC'), ROOT: secret('/srv/data'), PATH: v('${{ROOT}}/media') })
    const shop = addProject('shop', {
      TAG: v('1.27'),
      WEB: v('${{web.SPACE_STATION_GIT_SHA}}'),
      A: v('${{B}}'),
    })
    addDeployed(
      shop,
      'web',
      github({
        routes: routes(80, 'www'),
        variables: {
          SHA: v('${{SPACE_STATION_GIT_SHA}}'),
          TZ: v('${{global.TZ}}'),
          DB: secret('${{db.URL}}'),
        },
      }),
    )
    record(must(serviceId('web')), 'active', { gitSha: W })
    addDeployed(
      shop,
      'db',
      spec({
        source: { type: 'image', image: 'postgres:${{shared.TAG}}' },
        mounts: [{ type: 'bind', source: '${{global.PATH}}', target: '/data', readOnly: false }],
        variables: { URL: secret('db://${{SPACE_STATION_PRIVATE_DOMAIN}}'), constructor: v('${{web.SHA}}') },
      }),
    )
    // references to nothing, to itself in a circle, and to a service that is staged for deletion
    addDeployed(
      shop,
      'broken',
      spec({ variables: { X: v('${{shared.GONE}}'), Y: v('${{Y}}'), Z: v('${{old.X}}') } }),
    )
    addDeployed(
      shop,
      'old',
      spec({ variables: { X: v('${{shared.WEB}} ${{web.SPACE_STATION_PUBLIC_DOMAIN}}') } }),
    )
    app.db.run('UPDATE services SET pending_delete = 1 WHERE slug = :s', { s: 'old' })
    addStaged(shop, 'fresh', github({ variables: { A: v('${{shared.A}}'), WEB: v('${{shared.WEB}}') } }))
    stage(must(serviceId('db')), (s) => ({ ...s, variables: { ...s.variables, URL: v('${{global.TZ}}') } }))
    saveSharedDraft(app, shop, { TAG: v('17'), WEB: v('${{web.SHA}}'), B: v('${{global.PATH}}') })
    return shop
  }
  const serviceId = (slug: string) =>
    app.db.get<{ id: string }>('SELECT id FROM services WHERE slug = :s', { s: slug })?.id

  it('gives each the same from an input prepared once as from one of its own', () => {
    const project = must(getProject(app, mixed()))
    const services = listServices(app, project.id)
    const inputs = projectInputs(app, project, services)
    const resolved = (slug: string, opts: Parameters<typeof resolveEnv>[4]) => {
      try {
        return resolveEnv(app, project, services, slug, opts)
      } catch (err) {
        return (err as Error).message
      }
    }
    // the prepared one is used for all of them, a commit of one service's own (gitSha) in between
    for (const staged of [false, true])
      for (const gitSha of [undefined, X, '', undefined])
        for (const { slug } of services)
          expect(resolved(slug, { staged, gitSha, inputs }), `${slug}, staged ${staged}, ${gitSha}`).toEqual(
            resolved(slug, { staged, gitSha }),
          )
    // the values are there, so equal is not equally empty
    const web = resolveEnv(app, project, services, 'web', { staged: false, inputs })
    expect(web.env).toMatchObject({ SHA: W, TZ: 'UTC', DB: 'db://db.shop.internal' })
    const built = resolveEnv(app, project, services, 'web', { staged: false, gitSha: X, inputs })
    expect(built.env).toMatchObject({ SHA: X, SPACE_STATION_GIT_SHA: X })
    const db = resolveEnv(app, project, services, 'db', { staged: true, inputs })
    expect(db.templates).toMatchObject({ image: 'postgres:17', mounts: [{ source: '/srv/data/media' }] })
    expect(db.env).toMatchObject({ URL: 'UTC', constructor: W })
    const broken = resolveEnv(app, project, services, 'broken', { staged: true, inputs })
    expect(broken.errors.map((e) => e.key)).toEqual(['X', 'Y', 'Z'])
    expect(resolved('old', { staged: true, inputs })).toBe('Service old has no spec to resolve')
  })

  it('reads the variables of the project once, not once per service', async () => {
    const project = must(getProject(app, mixed()))
    const services = listServices(app, project.id)
    const settings = vi.spyOn(app.settings, 'get')
    const reads = () => settings.mock.calls.filter(([key]) => key === 'globalVars').length
    derivedRedeploys(app, project, services)
    expect(reads()).toBe(1)
    settings.mockClear()
    await stagedSummary(app, project)
    // with everything staged and, for what broke before, as applied; the mounts' own resolver reads its project too
    expect(reads()).toBeLessThanOrEqual(4)
  })

  it('says of every service that a server-wide value cannot be opened', async () => {
    const shop = addProject('shop')
    for (const slug of ['web', 'api']) addStaged(shop, slug, spec({ variables: { TZ: v('${{global.TZ}}') } }))
    const other = new SecretBox(randomBytes(32))
    app.settings.set('globalVars', { TZ: v(other.seal('UTC')) })
    const { items } = await summaryOf(shop)
    expect(items.map((i) => i.errors)).toEqual([
      [expect.stringMatching(/^Cannot resolve the variables: /)],
      [expect.stringMatching(/^Cannot resolve the variables: /)],
    ])
  })
})

describe('the predicted strategy', () => {
  const strategyOf = async (projectId: string) => (await summaryOf(projectId)).items.map((i) => i.strategy)

  it('is none for a service without a running deployment (its first deploy failed)', async () => {
    const shop = addProject('shop')
    const web = addStaged(shop, 'web', spec())
    saveSpec(app, web, spec())
    record(web, 'failed')
    stage(web, (s) => ({ ...s, deploy: { ...s.deploy, healthcheck: { type: 'uptime', seconds: 9 } } }))
    expect(await strategyOf(shop)).toEqual([null])
    // nor for a new service
    addStaged(shop, 'new', spec())
    expect(await strategyOf(shop)).toEqual([null, null])
  })

  it('recreates when the container of the active deployment is gone or stopped', async () => {
    const shop = addProject('shop')
    const web = addDeployed(shop, 'web', spec({ variables: { A: v('1') } }))
    const container = must(app.db.get<{ c: string }>('SELECT container_id AS c FROM deployments')).c
    stage(web, (s) => ({ ...s, variables: { A: v('2') } }))
    expect(await strategyOf(shop)).toEqual(['start-first'])
    containers.set(container, snapshot(container, 'exited'))
    expect(await strategyOf(shop)).toEqual(['recreate'])

    // a live update needs the container
    stage(web, (s) => ({ ...s, resources: { ...s.resources, memoryMb: 512 } }))
    containers.set(container, snapshot(container, 'exited'))
    expect(await strategyOf(shop)).toEqual(['live'])
    containers.delete(container)
    expect(await strategyOf(shop)).toEqual(['recreate'])
  })

  it('compares with what runs, not with the applied settings whose deploy failed', async () => {
    const shop = addProject('shop')
    const running = spec({
      source: { type: 'image', image: 'postgres:17' },
      mounts: [{ type: 'volume', volume: 'pg', target: '/data', readOnly: false }],
    })
    const db = addDeployed(shop, 'db', running)
    const live = (s: ServiceSpec): ServiceSpec => ({ ...s, resources: { ...s.resources, memoryMb: 512 } })
    stage(db, live)
    expect(await strategyOf(shop)).toEqual(['live'])

    // the deploy of another image failed, so the old container still runs: a limit alone brings the new image along
    saveSpec(app, db, { ...running, source: { type: 'image', image: 'postgres:18' } })
    record(db, 'failed')
    stage(db, live)
    expect(await strategyOf(shop)).toEqual(['recreate'])
    expect(await kinds(shop)).toEqual([['update', 'db', ['Memory limit']]])

    // and an edit back to what runs needs no new container
    saveDraft(app, db, live(running))
    expect(await strategyOf(shop)).toEqual(['live'])
    expect(await kinds(shop)).toEqual([['update', 'db', ['Source', 'Memory limit']]])
  })

  it('compares mounts with references as they are written', async () => {
    const shop = addProject('shop', { ROOT: v('/srv') })
    const files = addDeployed(
      shop,
      'files',
      spec({
        mounts: [{ type: 'bind', source: '${{shared.ROOT}}/files', target: '/data', readOnly: false }],
      }),
    )
    app.db.run("UPDATE deployments SET container_name = 'shop-files-1', mounts = :m", {
      m: JSON.stringify([{ type: 'bind', source: '/srv/files', target: '/data', readOnly: false }]),
    })
    stage(files, (s) => ({ ...s, resources: { ...s.resources, memoryMb: 512 } }))
    expect(await strategyOf(shop)).toEqual(['live'])
  })
})

describe('GPUs this server does not seem to have', () => {
  const GPU_WARNING = {
    level: 'warning',
    path: 'advanced.gpus',
    message:
      'Docker shows no GPU on this server, so the deploy will probably fail. An NVIDIA GPU needs the NVIDIA Container Toolkit',
  }
  /** A new connection each time: docker/host.ts keeps an answer per connection. */
  const withRuntimes = (...names: string[]) => {
    const info = vi.fn(async () => ({ Runtimes: Object.fromEntries(names.map((n) => [n, {}])) }))
    app.docker.conn = { apiVersion: '1.52', docker: { info, listContainers: async () => [] } } as never
    return info
  }
  const gpus = (s: ServiceSpec): ServiceSpec => ({ ...s, advanced: { ...s.advanced, gpus: { type: 'all' } } })

  it('are a warning in the review, never an error, and the deploy recreates', async () => {
    const shop = addProject('shop')
    const web = addDeployed(shop, 'web', spec())
    stage(web, gpus)
    withRuntimes('runc')
    const item = (await summaryOf(shop)).items[0]
    expect(item?.warnings).toEqual([GPU_WARNING])
    expect(item?.errors).toEqual([])
    expect(item?.strategy).toBe('recreate')
    expect(item?.changes.map((c) => [c.label, c.before, c.after])).toEqual([['GPUs', 'none', 'all GPUs']])
    withRuntimes('runc', 'nvidia')
    expect((await summaryOf(shop)).items[0]?.warnings).toEqual([])
  })

  it('are asked about only when a service wants one, and in a rollback too', async () => {
    const shop = addProject('shop')
    const web = addDeployed(shop, 'web', gpus(spec()))
    const first = must(getService(app, web)?.activeDeploymentId)
    saveSpec(app, web, spec())
    record(web, 'active')
    const info = withRuntimes('runc')
    stage(web, (s) => ({ ...s, variables: { A: v('2') } }))
    expect((await summaryOf(shop)).items[0]?.warnings).toEqual([])
    expect(info).not.toHaveBeenCalled()
    const preview = await api().deployments.rollbackPreview({ deploymentId: first })
    expect(preview.warnings).toEqual([GPU_WARNING.message])
  })
})

describe('resource limits Docker refuses', () => {
  /** A new connection each time: docker/host.ts keeps an answer per connection. */
  const withInfo = (info: () => Promise<{ NCPU: number; MemTotal: number }>) => {
    app.docker.conn = { docker: { info, listContainers: async () => [] } } as never
  }
  const GB = 1024 ** 3

  it('flags more CPUs than the server has, and skips the check while Docker does not answer', async () => {
    const shop = addProject('shop')
    const web = addDeployed(shop, 'web', spec())
    stage(web, (s) => ({ ...s, resources: { ...s.resources, cpus: 16 } }))
    withInfo(async () => {
      throw new Error('connect ENOENT /var/run/docker.sock')
    })
    expect((await summaryOf(shop)).items[0]?.errors).toEqual([])
    withInfo(async () => ({ NCPU: 8, MemTotal: 16 * GB }))
    expect((await summaryOf(shop)).items[0]?.errors).toEqual([
      'CPU limit 16 is above the 8 CPUs of this server',
    ])
    stage(web, (s) => ({ ...s, resources: { ...s.resources, cpus: 8 } }))
    expect((await summaryOf(shop)).items[0]?.errors).toEqual([])
  })

  it('warns of more memory than the server has, which Docker takes', async () => {
    const shop = addProject('shop')
    const web = addDeployed(shop, 'web', spec())
    withInfo(async () => ({ NCPU: 8, MemTotal: 4 * GB }))
    stage(web, (s) => ({ ...s, resources: { ...s.resources, memoryMb: 6144, memoryReservationMb: 5120 } }))
    const item = (await summaryOf(shop)).items[0]
    expect(item?.errors).toEqual([])
    expect(item?.warnings.filter((w) => w.path === 'resources')).toEqual([
      {
        level: 'warning',
        path: 'resources',
        message:
          'Memory limit 6144 MB is above the 4096 MB of memory of this server: the container can use all of it',
      },
      {
        level: 'warning',
        path: 'resources',
        message: 'Memory reservation 5120 MB is above the 4096 MB of memory of this server',
      },
    ])
    // all of it is no more than it has
    stage(web, (s) => ({ ...s, resources: { ...s.resources, memoryMb: 4096, memoryReservationMb: null } }))
    expect((await summaryOf(shop)).items[0]?.warnings.filter((w) => w.path === 'resources')).toEqual([])
  })

  it('warns of limits the kernel of the server does not have, which Docker leaves out', async () => {
    const shop = addProject('shop')
    const web = addDeployed(shop, 'web', spec())
    const kernel = (flags: Record<string, boolean>) =>
      withInfo(async () => ({ NCPU: 8, MemTotal: 4 * GB, ...flags }))
    const warned = async () =>
      (await summaryOf(shop)).items[0]?.warnings.filter((w) => w.path === 'resources').map((w) => w.message)
    stage(web, (s) => ({
      ...s,
      resources: { ...s.resources, memoryMb: 512, memoryReservationMb: 256, pidsLimit: 100 },
    }))
    kernel({ MemoryLimit: false, SwapLimit: false, PidsLimit: false })
    expect(await warned()).toEqual([
      "Memory limit 512 MB has no effect: this server's kernel does not support memory limits",
      "Memory reservation 256 MB has no effect: this server's kernel does not support memory limits",
      "Process limit 100 has no effect: this server's kernel does not support process limits",
    ])
    kernel({ MemoryLimit: true, SwapLimit: false, PidsLimit: true })
    expect(await warned()).toEqual([
      "The container can use swap on top of its memory limit: this server's kernel does not support swap limits",
    ])
    // swap is allowed on purpose
    stage(web, (s) => ({ ...s, resources: { ...s.resources, memoryMb: 512, allowSwap: true } }))
    expect(await warned()).toEqual([])
    kernel({ MemoryLimit: true, SwapLimit: true, PidsLimit: true })
    stage(web, (s) => ({ ...s, resources: { ...s.resources, memoryMb: 512, pidsLimit: 100 } }))
    expect(await warned()).toEqual([])
  })

  it('asks Docker for the server size once per review, however many services have a limit', async () => {
    // a Docker that does not answer keeps no answer: asked per service, each would wait out the deadline in turn
    const shop = addProject('shop')
    for (const slug of ['web', 'api', 'worker'])
      stage(addDeployed(shop, slug, spec()), (s) => ({ ...s, resources: { ...s.resources, memoryMb: 512 } }))
    const info = vi.fn(async () => {
      throw new Error('context deadline exceeded')
    })
    withInfo(info)
    expect((await summaryOf(shop)).items.map((i) => i.errors)).toEqual([[], [], []])
    expect(info).toHaveBeenCalledTimes(1)
  })

  it('checks a rollback the same way: more CPUs refuses it, more memory is a warning', async () => {
    const shop = addProject('shop')
    const web = addDeployed(
      shop,
      'web',
      spec({ resources: { ...spec().resources, cpus: 16, memoryMb: 6144 } }),
    )
    const first = must(getService(app, web)?.activeDeploymentId)
    saveSpec(app, web, spec())
    record(web, 'active')
    withInfo(async () => ({ NCPU: 8, MemTotal: 4 * GB }))
    const cpus = 'CPU limit 16 is above the 8 CPUs of this server'
    const preview = await api().deployments.rollbackPreview({ deploymentId: first })
    expect(preview.problems).toEqual([cpus])
    expect(preview.warnings).toEqual([
      'Memory limit 6144 MB is above the 4096 MB of memory of this server: the container can use all of it',
    ])
    // the memory warning does not stop it, the CPUs do
    await expect(api().services.rollback({ deploymentId: first })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: cpus,
    })
    expect(must(getService(app, web)).spec?.resources).toEqual(spec().resources)
  })

  it('refuses the edit when it is staged', async () => {
    const shop = addProject('shop')
    const web = addDeployed(shop, 'web', spec())
    const resources = { ...spec().resources, memoryMb: 512, memoryReservationMb: 1024 }
    await expect(
      api().services.update({ id: web, change: { section: 'resources', value: resources } }),
    ).rejects.toThrow('resources.memoryReservationMb: The reservation cannot be above the memory limit')
    expect(must(getService(app, web)).draft).toBeNull()
  })
})
