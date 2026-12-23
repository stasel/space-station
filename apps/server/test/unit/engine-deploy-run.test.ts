import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, normalizeImageRef, type ServiceSpec } from '@space-station/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { Bus } from '#/bus.ts'
import { resolveEnv } from '#/core/env.ts'
import { type DeploymentRow, getProject, getService, listServices } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { ContainerStates } from '#/docker/state.ts'
import { Engine, type RoutesResult } from '#/engine/engine.ts'
import { imageWorkRunning } from '#/engine/image-tracking.ts'
import { readDeploymentLog } from '#/engine/logger.ts'
import { SecretBox } from '#/security/secretbox.ts'

// what the engine waits for on purpose (the old container's last requests, the next look at its health) takes no real
// time
vi.mock('#/engine/locks.ts', async (importOriginal) => {
  const mod = await importOriginal<typeof import('#/engine/locks.ts')>()
  return { ...mod, sleep: (ms: number, signal?: AbortSignal) => mod.sleep(Math.min(ms, 20), signal) }
})

// The deploy pipeline (Engine #run) against an in-memory Docker: where a cancel takes effect, which step a failed
// health check is recorded on, what a failed deploy does to the previous container, what happens when the proxy does
// not take the new routes, when the private names move to the new container, and the events open views wait for.

type Labels = Record<string, string>
interface Endpoint {
  Aliases?: string[]
  GwPriority?: number
}
interface Box {
  id: string
  name: string
  labels: Labels
  running: boolean
  exitCode: number
  oom: boolean
  restart: string
  startedAt: string
  /** The networks it is on, with its endpoint settings there. */
  networks: Map<string, Endpoint>
}

const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })

/** Just enough of dockerode for a deploy of an image service. */
class FakeDocker {
  readonly calls: string[] = []
  /** Pulls and image inspections, apart from `calls` (the containers and networks). */
  readonly imageCalls: string[] = []
  readonly containers = new Map<string, Box>()
  readonly networks = new Map<string, Labels>()
  /** Networks created with Internal: true. */
  readonly internal = new Set<string>()
  /** Image references Docker has no copy of (inspect answers 404). */
  readonly missingImages = new Set<string>()
  /** Pulls go through (an empty progress stream); by default the registry is offline. */
  pullOk = false
  /**
   * The image a pull that goes through leaves the reference on; null leaves it as it was (Docker already had it, the
   * pull fetched nothing).
   */
  fetches: string | null = null
  /** Image ids by reference, where a pull put another image than the default. */
  readonly imageIds = new Map<string, string>()
  /** RepoDigests by image id, where an image has any. */
  readonly repoDigests = new Map<string, string[]>()
  readonly modem = {
    followProgress: (_stream: unknown, onFinished: (err: Error | null, output: unknown[]) => void) =>
      queueMicrotask(() => onFinished(null, [])),
  }
  /** Run inside the named call before it goes through, e.g. to cancel while it takes its time. */
  readonly hooks: {
    pull?: (ref: string) => void
    stop?: (name: string) => void
    create?: (name: string) => void
    update?: (name: string, o: object) => void
    connect?: (network: string, name: string) => void
  } = {}
  /** What a new container does when it starts. */
  onStart: (c: Box) => void = () => {}
  #seq = 0

  add(name: string, running: boolean, labels: Labels = {}): Box {
    const c: Box = {
      id: `cid${++this.#seq}`,
      name,
      labels,
      running,
      exitCode: 0,
      oom: false,
      restart: 'unless-stopped',
      startedAt: new Date().toISOString(),
      networks: new Map(),
    }
    this.containers.set(c.id, c)
    return c
  }

  byName(name: string): Box {
    const c = [...this.containers.values()].find((x) => x.name === name)
    if (!c) throw new Error(`no container ${name}`)
    return c
  }

  getContainer(ref: string) {
    const get = () => {
      const c = this.containers.get(ref) ?? [...this.containers.values()].find((x) => x.name === ref)
      if (!c) throw dockerError(404, 'no such container')
      return c
    }
    return {
      id: ref,
      inspect: async () => {
        const c = get()
        return {
          Id: c.id,
          Name: `/${c.name}`,
          RestartCount: 0,
          Config: { Labels: c.labels },
          HostConfig: { RestartPolicy: { Name: c.restart } },
          State: {
            Status: c.running ? 'running' : 'exited',
            Running: c.running,
            Restarting: false,
            ExitCode: c.exitCode,
            OOMKilled: c.oom,
            Error: '',
            StartedAt: c.startedAt,
            FinishedAt: '0001-01-01T00:00:00Z',
          },
          NetworkSettings: { Networks: Object.fromEntries(c.networks) },
        }
      },
      update: async (o: { RestartPolicy?: { Name: string } }) => {
        const c = get()
        this.calls.push(`update ${c.name} ${o.RestartPolicy?.Name ?? ''}`.trim())
        this.hooks.update?.(c.name, o)
        if (o.RestartPolicy) c.restart = o.RestartPolicy.Name
      },
      stop: async () => {
        const c = get()
        this.calls.push(`stop ${c.name}`)
        this.hooks.stop?.(c.name)
        if (!c.running) throw dockerError(304, 'not modified')
        c.running = false
      },
      start: async () => {
        const c = get()
        this.calls.push(`start ${c.name}`)
        if (c.running) throw dockerError(304, 'not modified')
        c.running = true
        c.startedAt = new Date().toISOString()
        this.onStart(c)
      },
    }
  }

  async createContainer(o: {
    name: string
    Labels: Labels
    NetworkingConfig?: { EndpointsConfig: Record<string, Endpoint> }
  }) {
    this.calls.push(`create ${o.name}`)
    this.hooks.create?.(o.name)
    const c = this.add(o.name, false, o.Labels)
    for (const [net, ep] of Object.entries(o.NetworkingConfig?.EndpointsConfig ?? {})) c.networks.set(net, ep)
    return this.getContainer(c.id)
  }

  getImage(ref: string) {
    return {
      inspect: async () => {
        this.imageCalls.push(`inspect ${ref}`)
        if (this.missingImages.has(ref)) throw dockerError(404, `No such image: ${ref}`)
        const id = ref.startsWith('sha256:') ? ref : (this.imageIds.get(ref) ?? 'sha256:img')
        return { Id: id, RepoDigests: this.repoDigests.get(id) ?? [], Config: {} }
      },
    }
  }

  pull(ref: string, _o: unknown, cb: (err: Error | null, stream?: object) => void) {
    this.imageCalls.push(`pull ${ref}`)
    this.hooks.pull?.(ref)
    if (!this.pullOk) return cb(new Error('offline'))
    if (this.fetches) {
      this.imageIds.set(ref, this.fetches)
      this.missingImages.delete(ref)
    }
    cb(null, {})
  }

  getNetwork(name: string) {
    return {
      inspect: async () => {
        const labels = this.networks.get(name)
        if (!labels) throw dockerError(404, 'no such network')
        return { Name: name, Labels: labels }
      },
      connect: async (o: { Container: string; EndpointConfig: Endpoint }) => {
        const c = this.containers.get(o.Container)
        if (!c) throw dockerError(404, 'no such container')
        if (!this.networks.has(name)) throw dockerError(404, 'no such network')
        if (c.networks.has(name)) throw dockerError(403, `endpoint with name ${c.name} already exists`)
        this.hooks.connect?.(name, c.name)
        this.calls.push(`connect ${name} ${c.name}`)
        c.networks.set(name, o.EndpointConfig)
      },
      disconnect: async (o: { Container: string }) => {
        const c = this.containers.get(o.Container)
        if (!c?.networks.has(name)) throw dockerError(404, 'not connected')
        this.calls.push(`disconnect ${name} ${c.name}`)
        c.networks.delete(name)
      },
    }
  }

  async createNetwork(o: { Name: string; Labels: Labels; Internal?: boolean }) {
    this.networks.set(o.Name, o.Labels)
    if (o.Internal) this.internal.add(o.Name)
  }

  async listContainers() {
    return []
  }
}

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

const DOMAIN = 'dom_0000000001'
const SERVICE = 'svc_0000000001'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'panel-edr-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
  const db = new Db(join(dir, 'space-station.db'))
  cleanup.push(() => db.close())
  const docker = new FakeDocker()
  const holder = new DockerHolder()
  holder.conn = { docker } as never
  holder.error = null
  const settings = new Settings(db)
  const app = {
    cfg: { dataDir: dir },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus: new Bus(),
    settings,
    docker: holder,
    instanceId: settings.get('instanceId'),
  } as unknown as App
  const states = new ContainerStates(app)
  cleanup.push(() => states.stop())
  const engine = new Engine(app, states)
  const routeCalls: RoutesResult[] = []
  let routes: RoutesResult = { live: true }
  engine.routesChanged = async () => {
    routeCalls.push(routes)
    docker.calls.push('routes')
    return routes
  }
  const t = Date.now()
  db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', :t, :t)`,
    {
      t,
    },
  )
  db.run(
    `INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES (:id, 'example.com', 'internal', 1, 1)`,
    { id: DOMAIN },
  )
  return {
    app,
    docker,
    engine,
    routeCalls,
    setRoutes: (r: RoutesResult) => {
      routes = r
    },
  }
}

type Setup = ReturnType<typeof setup>

/** Health checks that pass (or fail) at once, and short stop timeouts. */
function spec(patch: Partial<ServiceSpec> = {}, deploy: Partial<ServiceSpec['deploy']> = {}): ServiceSpec {
  const s = defaultSpec({ type: 'image', image: 'nginx:alpine' })
  return {
    ...s,
    ...patch,
    deploy: {
      ...s.deploy,
      healthcheck: { type: 'uptime', seconds: 0 },
      watchSeconds: 0,
      stopTimeoutSeconds: 1,
      ...deploy,
    },
  }
}

const hostPort: Partial<ServiceSpec> = {
  ports: [{ containerPort: 80, protocol: 'tcp', hostPort: 18080, hostIp: '' }],
}
const proxied = (host: boolean): Partial<ServiceSpec> => ({
  ports: host ? [{ containerPort: 80, protocol: 'tcp', hostPort: 18080, hostIp: '' }] : [],
  routes: [{ domainId: DOMAIN, subdomain: 'web', containerPort: 80, bufferRequests: false, http3: true }],
})

/**
 * Service web, running deployment #1 of `running` in container shop-web-1 (unless `previous` says otherwise), with
 * `next` applied and to be deployed.
 */
function deployed(
  s: Setup,
  running: ServiceSpec,
  next: ServiceSpec,
  previous: { running?: boolean; desired?: 'running' | 'stopped' } = {},
) {
  const { app, docker } = s
  const t = Date.now()
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, next_seq, desired_state, created_at, updated_at)
     VALUES (:id, 'prj_shop', 'web', 'Web', :spec, 2, :desired, :t, :t)`,
    { id: SERVICE, spec: storeSpec(app.box, running), desired: previous.desired ?? 'running', t },
  )
  const project = getProject(app, 'prj_shop')
  if (!project) throw new Error('no project')
  const env = resolveEnv(app, project, listServices(app, project.id), 'web', { staged: false }).env
  const box = docker.add('shop-web-1', previous.running ?? true, { 'space-station.service-id': SERVICE })
  app.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, strategy, spec, env, image_ref, image_id, container_id, container_name, created_at, started_at, finished_at)
     VALUES ('dep_0000000001', :s, 1, 'active', 'apply', 'recreate', :spec, :env, :ref, 'sha256:img', :cid, 'shop-web-1', :t, :t, :t)`,
    {
      s: SERVICE,
      spec: storeSpec(app.box, running),
      env: app.box.seal(JSON.stringify(env)),
      ref: normalizeImageRef('nginx:alpine'),
      cid: box.id,
      t,
    },
  )
  app.db.run(`UPDATE services SET spec = :spec, active_deployment_id = 'dep_0000000001' WHERE id = :id`, {
    spec: storeSpec(app.box, next),
    id: SERVICE,
  })
}

/** A service that was applied and never deployed. */
function fresh(s: Setup, next: ServiceSpec) {
  const t = Date.now()
  s.app.db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, next_seq, created_at, updated_at)
     VALUES (:id, 'prj_shop', 'web', 'Web', :spec, 1, :t, :t)`,
    { id: SERVICE, spec: storeSpec(s.app.box, next), t },
  )
}

const row = (s: Setup, id: string) =>
  s.app.db.get<DeploymentRow>('SELECT * FROM deployments WHERE id = :id', { id }) as DeploymentRow
const stepsOf = (s: Setup, id: string) =>
  s.app.db.all<{ step: string; status: string; detail: string | null }>(
    'SELECT step, status, detail FROM deployment_steps WHERE deployment_id = :d ORDER BY id',
    { d: id },
  )
const logOf = (s: Setup, id: string) => readDeploymentLog(s.app, id).map((l) => l.m)

/** Queues a deploy of the service; it runs from the next tick, so listeners attached right away see all of it. */
function deploy(s: Setup, after?: Promise<unknown>) {
  const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test', after })
  return { id, done: s.engine.whenDone(id) }
}

const oom = (c: Box) => {
  c.running = false
  c.oom = true
}
/** Every new container is OOM-killed as it starts; the previous one (shop-web-1) starts fine. */
const oomOnStart = (c: Box) => {
  if (c.name !== 'shop-web-1') oom(c)
}

describe('a failed health check', () => {
  it('is recorded on the health step, not as a finished step', async () => {
    const s = setup()
    fresh(s, spec())
    // a first deployment, so its container is shop-web-1
    s.docker.onStart = oom
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({
      status: 'failed',
      error: 'The container ran out of memory (OOM killed)',
    })
    expect(stepsOf(s, id)).toEqual([
      { step: 'source', status: 'done', detail: null },
      { step: 'infrastructure', status: 'done', detail: null },
      { step: 'create', status: 'done', detail: null },
      { step: 'start', status: 'done', detail: null },
      { step: 'health', status: 'failed', detail: 'The container ran out of memory (OOM killed)' },
    ])
  })
})

describe('the pull at the start of a deploy (pullOrLocal, the rule images.pull follows too)', () => {
  const fallbackLine = 'Pull failed (offline); using the local image img'

  it('logs the image a pull that goes through got', async () => {
    const s = setup()
    fresh(s, spec())
    s.docker.pullOk = true
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({ status: 'active', image_id: 'sha256:img' })
    expect(logOf(s, id)).toEqual(expect.arrayContaining(['Pulling nginx:alpine', 'Image img']))
    expect(logOf(s, id)).not.toContain(fallbackLine)
  })

  it("uses the server's copy when the registry fails, with a line saying why", async () => {
    const s = setup()
    fresh(s, spec())
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({ status: 'active', image_id: 'sha256:img' })
    expect(logOf(s, id)).toEqual(expect.arrayContaining(['Pulling nginx:alpine', fallbackLine]))
  })

  it("fails with the registry's message when the server has no copy", async () => {
    const s = setup()
    fresh(s, spec())
    s.docker.missingImages.add('nginx:alpine')
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({ status: 'failed', error: 'Pull failed: offline' })
    expect(stepsOf(s, id)).toEqual([{ step: 'source', status: 'failed', detail: 'Pull failed: offline' }])
    expect(s.docker.calls.filter((c) => c.startsWith('create'))).toEqual([])
  })

  it('fails when the pull goes through but leaves no image behind', async () => {
    const s = setup()
    fresh(s, spec())
    s.docker.pullOk = true
    s.docker.missingImages.add('nginx:alpine')
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({
      status: 'failed',
      error: 'Image nginx:alpine is missing after the pull',
    })
  })

  const tracked = (s: Setup) =>
    s.app.db.all<{
      image_id: string
      ref: string
      kind: string
      first_seen_at: number
      unused_since: number | null
      written: string | null
    }>('SELECT * FROM tracked_images')

  it('records an image a pull fetched as one Space station pulled, for the cleanup', async () => {
    const s = setup()
    fresh(s, spec())
    s.docker.pullOk = true
    s.docker.fetches = 'sha256:new'
    // while the source step runs, the cleanup removes no image
    let during: boolean | null = null
    s.docker.hooks.pull = () => {
      during = imageWorkRunning()
    }
    await deploy(s).done
    expect(during).toBe(true)
    expect(imageWorkRunning()).toBe(false)
    expect(tracked(s)).toEqual([
      {
        image_id: 'sha256:new',
        ref: 'nginx:alpine',
        kind: 'pulled',
        first_seen_at: expect.any(Number),
        unused_since: null,
        written: null,
      },
    ])
  })

  it('never records the local image a failed pull fell back to', async () => {
    const s = setup()
    fresh(s, spec())
    const { id, done } = deploy(s)
    await done
    expect(row(s, id).status).toBe('active')
    expect(tracked(s)).toEqual([])
    expect(imageWorkRunning()).toBe(false)
  })

  it('turns an image known from before tracking into a pulled one, keeping when it was first seen', async () => {
    const s = setup()
    fresh(s, spec())
    s.app.db.run(
      `INSERT INTO tracked_images (image_id, ref, kind, first_seen_at, unused_since)
       VALUES ('sha256:new', 'nginx:alpine', 'backfill', 5, 7)`,
    )
    s.docker.pullOk = true
    s.docker.fetches = 'sha256:new'
    await deploy(s).done
    expect(tracked(s)).toEqual([
      {
        image_id: 'sha256:new',
        ref: 'nginx:alpine',
        kind: 'pulled',
        first_seen_at: 5,
        unused_since: null,
        written: null,
      },
    ])
  })

  it('never records an image a pull found up to date, and keeps a known one as it was, used now', async () => {
    const s = setup()
    fresh(s, spec())
    s.docker.pullOk = true
    const { id, done } = deploy(s)
    await done
    expect(row(s, id).status).toBe('active')
    // Docker had the image already: perhaps one the admin pulled for other work
    expect(tracked(s)).toEqual([])

    s.app.db.run(
      `INSERT INTO tracked_images (image_id, ref, kind, first_seen_at, unused_since)
       VALUES ('sha256:img', 'nginx:alpine', 'backfill', 5, 7)`,
    )
    // a redeploy pulls again, and Docker answers that the image is up to date
    const again = s.engine.enqueue(SERVICE, { trigger: 'redeploy', actor: 'test' })
    await s.engine.whenDone(again)
    expect(s.docker.imageCalls.filter((c) => c === 'pull nginx:alpine')).toHaveLength(2)
    expect(tracked(s)).toEqual([
      {
        image_id: 'sha256:img',
        ref: 'nginx:alpine',
        kind: 'backfill',
        first_seen_at: 5,
        unused_since: null,
        written: null,
      },
    ])
  })

  it('keeps the name as written with an image whose name reaches a secret, for the cleanup', async () => {
    const s = setup()
    const share = (secret: boolean) =>
      s.app.db.run("UPDATE projects SET shared_vars = :v WHERE id = 'prj_shop'", {
        v: storeVars(s.app.box, { TAG: { value: 'alpine', secret, buildArg: false } }),
      })
    share(false)
    fresh(s, spec({ source: { type: 'image', image: 'nginx:${{shared.TAG}}' } }))
    s.docker.pullOk = true
    s.docker.fetches = 'sha256:new'
    await deploy(s).done
    expect(tracked(s)).toMatchObject([{ image_id: 'sha256:new', ref: 'nginx:alpine', written: null }])
    share(true)
    const again = s.engine.enqueue(SERVICE, { trigger: 'redeploy', actor: 'test' })
    await s.engine.whenDone(again)
    expect(tracked(s)).toMatchObject([{ ref: 'nginx:alpine', written: 'nginx:${{shared.TAG}}' }])
    // a later deployment that names the image without the secret does not bring its tag back into view
    s.app.db.run('UPDATE services SET spec = :spec WHERE id = :id', {
      spec: storeSpec(s.app.box, spec()),
      id: SERVICE,
    })
    const plain = s.engine.enqueue(SERVICE, { trigger: 'redeploy', actor: 'test' })
    await s.engine.whenDone(plain)
    expect(row(s, plain).status).toBe('active')
    expect(tracked(s)).toMatchObject([{ written: 'nginx:${{shared.TAG}}' }])
  })

  it('keeps that name also when an apply takes the variable away during the pull', async () => {
    const s = setup()
    const written = 'nginx:${{TAG}}'
    const variables = { TAG: { value: 'alpine', secret: true, buildArg: false } }
    fresh(s, spec({ source: { type: 'image', image: written }, variables }))
    s.docker.pullOk = true
    s.docker.fetches = 'sha256:new'
    s.docker.hooks.pull = () => {
      s.app.db.run('UPDATE services SET spec = :spec WHERE id = :id', {
        spec: storeSpec(s.app.box, spec({ source: { type: 'image', image: 'nginx:1.29' } })),
        id: SERVICE,
      })
    }
    const { id, done } = deploy(s)
    await done
    expect(row(s, id).status).toBe('active')
    expect(tracked(s)).toMatchObject([{ ref: 'nginx:alpine', written }])
  })

  it('starts the week of a tracked image again when a deployment uses it without a pull', async () => {
    const s = setup()
    fresh(s, spec())
    s.app.db.run(
      `INSERT INTO tracked_images (image_id, ref, kind, first_seen_at, unused_since)
       VALUES ('sha256:img', 'nginx:alpine', 'pulled', 5, 7)`,
    )
    // the registry is offline: the deploy uses the local copy, which a pass had found unused long ago
    const { id, done } = deploy(s)
    await done
    expect(row(s, id).status).toBe('active')
    expect(tracked(s)).toEqual([
      {
        image_id: 'sha256:img',
        ref: 'nginx:alpine',
        kind: 'pulled',
        first_seen_at: 5,
        unused_since: null,
        written: null,
      },
    ])
  })

  it("is cancelled when the deployment is, and never falls back to the server's copy then", async () => {
    const s = setup()
    fresh(s, spec())
    const { id, done } = deploy(s)
    let cancelled: boolean | null = null
    // the cancel arrives while Docker pulls; the registry's failure that follows must not count as one
    s.docker.hooks.pull = () => {
      cancelled = s.engine.cancel(id)
    }
    await done
    expect(cancelled).toBe(true)
    expect(row(s, id).status).toBe('cancelled')
    expect(logOf(s, id)).not.toContain(fallbackLine)
    // no look for a local copy after the pull (the one before it only tells whether the pull fetched anything)
    const calls = s.docker.imageCalls
    expect(calls).toContain('pull nginx:alpine')
    expect(calls.slice(calls.indexOf('pull nginx:alpine'))).not.toContain('inspect nginx:alpine')
    expect(s.docker.calls.filter((c) => c.startsWith('create'))).toEqual([])
  })
})

describe('the pull of an update', () => {
  // with a host port, so a deploy stops the running container first (and no test waits for the drain of a start-first)
  const OLD = 'sha256:img'
  const NEW = 'sha256:new'
  /** Queues an update to the image with the digest `digest`, as startUpdate does. */
  const update = (s: Setup, digest?: string) => {
    const id = s.engine.enqueue(SERVICE, { trigger: 'update', actor: 'test', digest })
    return { id, done: s.engine.whenDone(id) }
  }

  it('fails when it does not go through, and leaves the running container alone', async () => {
    const s = setup()
    deployed(s, spec(hostPort), spec(hostPort))
    const { id, done } = update(s, NEW)
    await done
    // no image: the automatic pass takes the version as not tried (engine/updates.ts)
    expect(row(s, id)).toMatchObject({ status: 'failed', error: 'Pull failed: offline', image_id: null })
    expect(stepsOf(s, id)).toEqual([{ step: 'source', status: 'failed', detail: 'Pull failed: offline' }])
    expect(s.docker.calls.filter((c) => /^(stop|create|start|update) /.test(c))).toEqual([])
    expect(getService(s.app, SERVICE)?.activeDeploymentId).toBe('dep_0000000001')
  })

  it('never installs another local image in its place, as the tag still names one a rollback undid', async () => {
    const s = setup()
    deployed(s, spec(hostPort), spec(hostPort))
    s.docker.imageIds.set('nginx:alpine', 'sha256:undone')
    const { id, done } = update(s, NEW)
    await done
    expect(row(s, id)).toMatchObject({ status: 'failed', error: 'Pull failed: offline' })
    // nor when no check said what the update is for
    const unknown = update(s)
    await unknown.done
    expect(row(s, unknown.id).status).toBe('failed')
  })

  it('goes on with a local copy that is the image it is for, which another service pulled', async () => {
    const s = setup()
    deployed(s, spec(hostPort), spec(hostPort))
    s.docker.imageIds.set('nginx:alpine', NEW)
    const { id, done } = update(s, NEW)
    await done
    expect(row(s, id)).toMatchObject({ status: 'active', image_id: NEW })
    expect(logOf(s, id)).toContain('Pull failed (offline); using the local image new')

    // known by the digest it was pulled with, on the classic image store
    const s2 = setup()
    deployed(s2, spec(hostPort), spec(hostPort))
    s2.docker.imageIds.set('nginx:alpine', NEW)
    s2.docker.repoDigests.set(NEW, ['nginx@sha256:index'])
    const second = update(s2, 'sha256:index')
    await second.done
    expect(row(s2, second.id)).toMatchObject({ status: 'active', repo_digest: 'nginx@sha256:index' })
  })

  it('is no matter for a redeploy, which goes on with the image that runs', async () => {
    const s = setup()
    deployed(s, spec(hostPort), spec(hostPort))
    const id = s.engine.enqueue(SERVICE, { trigger: 'redeploy', actor: 'test' })
    await s.engine.whenDone(id)
    expect(row(s, id)).toMatchObject({ status: 'active', image_id: OLD })
  })
})

describe('cancelling a running deployment', () => {
  it('while the previous container stops: the new one is never created, the previous one runs again', async () => {
    const s = setup()
    deployed(s, spec(hostPort), spec(hostPort, { command: ['nginx', '-g', 'daemon off;'] }))
    let cancelled: boolean | null = null
    const { id, done } = deploy(s)
    s.docker.hooks.stop = (name) => {
      if (name === 'shop-web-1' && cancelled === null) cancelled = s.engine.cancel(id)
    }
    await done
    expect(cancelled).toBe(true)
    expect(row(s, id).status).toBe('cancelled')
    expect(s.docker.calls.filter((c) => c.startsWith('create'))).toEqual([])
    expect(s.docker.calls).toEqual(
      expect.arrayContaining(['stop shop-web-1', 'update shop-web-1 unless-stopped', 'start shop-web-1']),
    )
    expect(s.docker.byName('shop-web-1').running).toBe(true)
    expect(stepsOf(s, id).map((x) => x.step)).toEqual(['source', 'infrastructure', 'stop-previous'])
  })

  it('between create and start: the new container is never started', async () => {
    const s = setup()
    deployed(s, spec(), spec({}, { command: ['nginx', '-g', 'daemon off;'] }))
    let cancelled: boolean | null = null
    const { id, done } = deploy(s)
    s.docker.hooks.create = () => {
      cancelled = s.engine.cancel(id)
    }
    await done
    expect(cancelled).toBe(true)
    expect(row(s, id)).toMatchObject({ status: 'cancelled', strategy: 'start-first' })
    expect(s.docker.calls).not.toContain('start shop-web-2')
    // start-first: the previous container was never touched
    expect(s.docker.calls).not.toContain('stop shop-web-1')
    expect(s.docker.byName('shop-web-1').running).toBe(true)
  })

  it('is refused once a live update has begun, and the update completes', async () => {
    const s = setup()
    const running = spec()
    deployed(s, running, { ...running, resources: { ...running.resources, cpus: 0.5 } })
    let cancelled: boolean | null = null
    const { id, done } = deploy(s)
    s.docker.hooks.update = (name, o) => {
      // the live update: new limits on the running container
      if (name === 'shop-web-1' && 'NanoCpus' in o) cancelled = s.engine.cancel(id)
    }
    await done
    expect(cancelled).toBe(false)
    expect(row(s, id)).toMatchObject({ status: 'active', strategy: 'live' })
  })
})

describe('a failed recreate', () => {
  it('leaves a service that was stopped stopped, with restart policy no (a reboot does not start it)', async () => {
    const s = setup()
    deployed(s, spec(hostPort), spec(hostPort, { command: ['nginx', '-g', 'daemon off;'] }), {
      running: false,
      desired: 'stopped',
    })
    s.docker.onStart = oomOnStart
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({ status: 'failed', strategy: 'recreate' })
    const prev = s.docker.byName('shop-web-1')
    expect(prev).toMatchObject({ running: false, restart: 'no' })
    expect(s.docker.calls).not.toContain('start shop-web-1')
    expect(getService(s.app, SERVICE)?.desiredState).toBe('stopped')
    expect(logOf(s, id)).toContain(
      'The previous deployment stays stopped, as the service was before this deployment',
    )
  })

  it('starts the previous container again when the service should be running', async () => {
    const s = setup()
    // e.g. it had crashed: not running, but the service is meant to run
    deployed(s, spec(hostPort), spec(hostPort, { command: ['nginx', '-g', 'daemon off;'] }), {
      running: false,
    })
    s.docker.onStart = oomOnStart
    const { id, done } = deploy(s)
    await done
    expect(row(s, id).status).toBe('failed')
    expect(s.docker.byName('shop-web-1')).toMatchObject({ running: true, restart: 'unless-stopped' })
    expect(logOf(s, id)).toContain('The previous deployment was restarted')
  })
})

describe('when the proxy does not take the new routes', () => {
  const invalid = { live: false, error: 'The new proxy config is invalid: boom' }

  it('a start-first deploy fails and leaves the previous container serving', async () => {
    const s = setup()
    s.setRoutes(invalid)
    deployed(s, spec(proxied(false)), spec(proxied(false), { command: ['nginx', '-g', 'daemon off;'] }))
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({ status: 'failed', strategy: 'start-first' })
    expect(row(s, id).error).toBe(
      'The proxy did not switch to the new container, so the previous one keeps serving: The new proxy config is invalid: boom',
    )
    expect(stepsOf(s, id).at(-1)).toMatchObject({ step: 'activate', status: 'failed' })
    // the previous deployment is the active one again, and its container was never stopped
    expect(row(s, 'dep_0000000001').status).toBe('active')
    expect(getService(s.app, SERVICE)).toMatchObject({
      activeDeploymentId: 'dep_0000000001',
      desiredState: 'running',
    })
    expect(s.docker.calls).not.toContain('stop shop-web-1')
    expect(s.docker.byName('shop-web-1').running).toBe(true)
    expect(s.docker.byName('shop-web-2').running).toBe(false)
    // tried twice, then once more with the previous deployment back in place
    expect(s.routeCalls).toHaveLength(3)
  })

  it('a recreate deploy goes on (the previous container is already stopped) and says so', async () => {
    const s = setup()
    s.setRoutes(invalid)
    deployed(s, spec(proxied(true)), spec(proxied(true), { command: ['nginx', '-g', 'daemon off;'] }))
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({ status: 'active', strategy: 'recreate' })
    expect(logOf(s, id)).toContain(
      'The proxy has not switched to the new container yet (The new proxy config is invalid: boom); it will once its config applies',
    )
  })

  it('a service without proxied hostnames does not wait for it', async () => {
    const s = setup()
    s.setRoutes(invalid)
    deployed(s, spec(), spec({}, { command: ['nginx', '-g', 'daemon off;'] }))
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({ status: 'active', strategy: 'start-first' })
    expect(s.routeCalls).toHaveLength(1)
    expect(s.docker.calls).toContain('stop shop-web-1')
  })
})

describe('events for open views', () => {
  it('a queued deployment that is cancelled ends its log stream, with a line saying so', async () => {
    const s = setup()
    fresh(s, spec())
    const gate = Promise.withResolvers<void>()
    const { id, done } = deploy(s, gate.promise)
    let ended = 0
    s.app.bus.onDeploymentDone(id, () => ended++)
    expect(row(s, id).status).toBe('queued')
    expect(s.engine.cancel(id)).toBe(true)
    expect(ended).toBe(1)
    expect(logOf(s, id)).toEqual(['Cancelled before it started'])
    // its run then finds it cancelled and tells again (harmless: views stop at the first)
    gate.resolve()
    await done
    expect(ended).toBe(2)
    expect(row(s, id).status).toBe('cancelled')
    expect(s.docker.calls).toEqual([])
  })

  it('every step shows as running and as finished while the deployment runs', async () => {
    const s = setup()
    fresh(s, spec())
    const seen: string[] = []
    const { id, done } = deploy(s)
    s.app.bus.onChange((c) => {
      if (c.kind !== 'deployment' || c.deploymentId !== id) return
      const last = stepsOf(s, id).at(-1)
      if (last) seen.push(`${last.step}:${last.status}`)
    })
    await done
    expect(row(s, id).status).toBe('active')
    for (const step of ['source', 'infrastructure', 'create', 'start', 'health', 'activate'])
      expect(seen).toEqual(expect.arrayContaining([`${step}:running`, `${step}:done`]))
  })

  it('without Docker the deployment fails with that reason instead of staying queued', async () => {
    const s = setup()
    fresh(s, spec())
    s.app.docker.conn = null
    s.app.docker.error = 'connect ENOENT /var/run/docker.sock'
    const { id, done } = deploy(s)
    let ended = 0
    s.app.bus.onDeploymentDone(id, () => ended++)
    await done
    expect(row(s, id)).toMatchObject({ status: 'failed', error: 'connect ENOENT /var/run/docker.sock' })
    expect(ended).toBe(1)
  })
})

describe('the private names (names networks)', () => {
  const NAMES = 'p-shop_names'
  const ALIASES = ['web', 'web.shop.internal']
  const onNames = { Aliases: ALIASES, GwPriority: 1 }
  /** shop-web-1 as an active container is: on the project's names network. */
  const named = (s: Setup) => s.docker.byName('shop-web-1').networks.set(NAMES, onNames)
  const at = (s: Setup, call: string) => {
    const i = s.docker.calls.indexOf(call)
    expect(i, `${call} in: ${s.docker.calls.join(', ')}`).toBeGreaterThanOrEqual(0)
    return i
  }
  const networkCalls = (s: Setup) => s.docker.calls.filter((c) => /^(connect|disconnect) /.test(c))
  const command = { command: ['nginx', '-g', 'daemon off;'] }

  it('start-first: move once the new container is healthy and the proxy switched; the old one leaves once stopped', async () => {
    const s = setup()
    deployed(s, spec(proxied(false)), spec(proxied(false), command))
    named(s)
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({ status: 'active', strategy: 'start-first' })
    const created = s.docker.byName('shop-web-2')
    // created with the names on the project network only, where the names network shadows them
    expect(created.networks.get('p-shop')).toEqual({ Aliases: ALIASES })
    expect(stepsOf(s, id).find((x) => x.step === 'health')?.status).toBe('done')
    expect(at(s, 'start shop-web-2')).toBeLessThan(at(s, 'routes'))
    expect(at(s, 'routes')).toBeLessThan(at(s, `connect ${NAMES} shop-web-2`))
    // both answer while the old one drains; it leaves only once it has stopped, so no connection is cut
    expect(at(s, `connect ${NAMES} shop-web-2`)).toBeLessThan(at(s, 'stop shop-web-1'))
    expect(at(s, 'stop shop-web-1')).toBeLessThan(at(s, `disconnect ${NAMES} shop-web-1`))
    expect(created.networks.get(NAMES)).toEqual(onNames)
    expect(s.docker.byName('shop-web-1').networks.has(NAMES)).toBe(false)
    expect(s.docker.internal).toEqual(new Set([NAMES]))
    expect(logOf(s, id)).toEqual(
      expect.arrayContaining([
        `This container joined ${NAMES}: the private names lead to it now`,
        `The previous container left ${NAMES}`,
      ]),
    )
  })

  it('never lead to a new container that fails its health check', async () => {
    const s = setup()
    deployed(s, spec(), spec({}, command))
    named(s)
    s.docker.onStart = oomOnStart
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({ status: 'failed', strategy: 'start-first' })
    expect(networkCalls(s)).toEqual([])
    expect(s.docker.byName('shop-web-1').networks.get(NAMES)).toEqual(onNames)
  })

  it('stay with the previous container when the proxy does not switch', async () => {
    const s = setup()
    s.setRoutes({ live: false, error: 'boom' })
    deployed(s, spec(proxied(false)), spec(proxied(false), command))
    named(s)
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({ status: 'failed', strategy: 'start-first' })
    expect(networkCalls(s)).toEqual([])
    expect(s.docker.byName('shop-web-1').networks.get(NAMES)).toEqual(onNames)
  })

  it('recreate: move once the new container is active; a failed recreate keeps them on the previous one', async () => {
    const s = setup()
    deployed(s, spec(hostPort), spec(hostPort, command))
    named(s)
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({ status: 'active', strategy: 'recreate' })
    expect(at(s, 'stop shop-web-1')).toBeLessThan(at(s, `connect ${NAMES} shop-web-2`))
    expect(at(s, `connect ${NAMES} shop-web-2`)).toBeLessThan(at(s, `disconnect ${NAMES} shop-web-1`))

    const f = setup()
    deployed(f, spec(hostPort), spec(hostPort, command))
    named(f)
    f.docker.onStart = oomOnStart
    const failed = deploy(f)
    await failed.done
    expect(row(f, failed.id)).toMatchObject({ status: 'failed', strategy: 'recreate' })
    // started again as it was, names included
    expect(f.docker.byName('shop-web-1')).toMatchObject({ running: true })
    expect(f.docker.byName('shop-web-1').networks.get(NAMES)).toEqual(onNames)
    expect(networkCalls(f)).toEqual([])
  })

  it('a live update puts a container off them on the names networks, and follows its shared networks', async () => {
    const s = setup()
    const running = spec()
    const withData: ServiceSpec = { ...running, networking: { mode: 'bridge', shared: ['data'] } }
    s.app.db.run(`INSERT INTO networks (id, slug, created_at) VALUES ('net_0000000001', 'data', 1)`)
    deployed(s, running, withData)
    // off the names networks: its names on the project network only
    s.docker.byName('shop-web-1').networks.set('p-shop', { Aliases: ALIASES })
    const first = deploy(s)
    await first.done
    expect(row(s, first.id)).toMatchObject({ status: 'active', strategy: 'live' })
    const c = s.docker.byName('shop-web-1')
    expect(Object.fromEntries(c.networks)).toEqual({
      'p-shop': { Aliases: ALIASES },
      's-data': { Aliases: ['web.shop.internal'] },
      [NAMES]: onNames,
      's-data_names': { Aliases: ['web.shop.internal'], GwPriority: 1 },
    })

    s.app.db.run('UPDATE services SET spec = :spec WHERE id = :id', {
      spec: storeSpec(s.app.box, running),
      id: SERVICE,
    })
    const second = deploy(s)
    await second.done
    expect(row(s, second.id)).toMatchObject({ status: 'active', strategy: 'live' })
    expect([...c.networks.keys()]).toEqual(['p-shop', NAMES])
  })

  it('never make or join the names network of a shared network Space station has no record of', async () => {
    const s = setup()
    s.app.db.run(`INSERT INTO networks (id, slug, created_at) VALUES ('net_0000000001', 'data', 1)`)
    // settings that name a shared network deleted since they were applied, say
    const shared = spec({ networking: { mode: 'bridge', shared: ['data', 'gone'] } }, command)
    deployed(s, spec(), shared)
    named(s)
    const { id, done } = deploy(s)
    await done
    expect(row(s, id)).toMatchObject({ status: 'active', strategy: 'start-first' })
    const created = s.docker.byName('shop-web-2')
    expect([...created.networks.keys()].filter((n) => n.endsWith('_names'))).toEqual([NAMES, 's-data_names'])
    expect(s.docker.networks.has('s-gone_names')).toBe(false)
    expect(s.docker.internal).toEqual(new Set([NAMES, 's-data_names']))
    expect(logOf(s, id)).toEqual(
      expect.arrayContaining([
        `This container joined ${NAMES}, s-data_names: the private names lead to it now`,
        expect.stringContaining(
          'This container: could not update its names networks (s-gone_names: the shared network gone no longer exists)',
        ),
      ]),
    )
  })

  it('after a Space station restart: the active container joins them, a cut-short deployment leaves them', async () => {
    const s = setup()
    deployed(s, spec(), spec())
    // off the names networks
    s.docker.byName('shop-web-1').networks.set('p-shop', { Aliases: ALIASES })
    // a start-first deploy cut short by the restart, its container already on the names network
    const cut = s.docker.add('shop-web-2', true, { 'space-station.service-id': SERVICE })
    cut.networks.set(NAMES, onNames)
    s.app.db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, strategy, spec, env, image_ref, container_id, container_name, created_at, started_at)
       VALUES ('dep_0000000002', :s, 2, 'deploying', 'apply', 'start-first', :spec, :env, :ref, :cid, 'shop-web-2', 1, 1)`,
      {
        s: SERVICE,
        spec: storeSpec(s.app.box, spec()),
        env: s.app.box.seal('{}'),
        ref: normalizeImageRef('nginx:alpine'),
        cid: cut.id,
      },
    )
    await s.engine.recoverInterrupted()
    expect(row(s, 'dep_0000000002').status).toBe('failed')
    expect(cut.running).toBe(false)
    expect(at(s, 'stop shop-web-2')).toBeLessThan(at(s, `disconnect ${NAMES} shop-web-2`))
    expect(cut.networks.has(NAMES)).toBe(false)
    expect(s.docker.byName('shop-web-1').networks.get(NAMES)).toEqual(onNames)
  })

  it('after a Space station restart: a container that a deploy replaced while the others were synced is left alone', async () => {
    const s = setup()
    deployed(s, spec(), spec())
    const API = 'svc_0000000002'
    s.app.db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, next_seq, desired_state, created_at, updated_at)
       VALUES (:id, 'prj_shop', 'api', 'Api', :spec, 3, 'running', 1, 1)`,
      { id: API, spec: storeSpec(s.app.box, spec()) },
    )
    const activate = (service: string, dep: string, seq: number, name: string) => {
      const box = s.docker.add(name, true, { 'space-station.service-id': service })
      s.app.db.run(
        `INSERT INTO deployments (id, service_id, seq, status, trigger, strategy, spec, env, image_ref, image_id, container_id, container_name, created_at, started_at, finished_at)
         VALUES (:id, :s, :seq, 'active', 'apply', 'start-first', :spec, :env, :ref, 'sha256:img', :cid, :name, 1, 1, 1)`,
        {
          id: dep,
          s: service,
          seq,
          spec: storeSpec(s.app.box, spec()),
          env: s.app.box.seal('{}'),
          ref: normalizeImageRef('nginx:alpine'),
          cid: box.id,
          name,
        },
      )
      s.app.db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: dep, s: service })
    }
    activate(API, 'dep_0000000011', 1, 'shop-api-1')
    // while the first active container joins its names network, a deploy of the other service ends: its container
    // was replaced (and stopped, and named by that deploy)
    let replaced = ''
    s.docker.hooks.connect = (_net, name) => {
      if (replaced) return
      const [service, dep, old, next] =
        name === 'shop-web-1'
          ? [API, 'dep_0000000012', 'shop-api-1', 'shop-api-2']
          : [SERVICE, 'dep_0000000002', 'shop-web-1', 'shop-web-2']
      s.docker.byName(old).running = false
      activate(service, dep, 2, next)
      replaced = old
    }
    await s.engine.recoverInterrupted()
    expect(replaced).not.toBe('')
    expect(networkCalls(s)).toHaveLength(1)
    expect(s.docker.byName(replaced).networks.has(NAMES)).toBe(false)
  })
})
