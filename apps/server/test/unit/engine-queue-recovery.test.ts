import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, normalizeImageRef, type ServiceSpec } from '@space-station/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { Bus } from '#/bus.ts'
import { resolveEnv } from '#/core/env.ts'
import { type DeploymentRow, getProject, getService, listServices, type Service } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { ContainerStates } from '#/docker/state.ts'
import { Engine } from '#/engine/engine.ts'
import { readDeploymentLog } from '#/engine/logger.ts'
import { SecretBox } from '#/security/secretbox.ts'

// The deploy queue and what puts a service back as it was, against an in-memory Docker: deployments of one service
// run in the order they were made (also while one waits for its dependencies), an error after the switch-over does
// not undo it, Stop/Start/Restart set the restart policy, recovery waits for a stop the panel began before it died,
// and a service the startup names sync left out because it was busy is synced once it is idle.

type Labels = Record<string, string>
interface Endpoint {
  Aliases?: string[]
  GwPriority?: number
}
interface Box {
  id: string
  name: string
  labels: Labels
  cmd: string[]
  running: boolean
  exitCode: number
  oom: boolean
  restart: string
  startedAt: string
  networks: Map<string, Endpoint>
}

const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })

/** Just enough of dockerode for deploys, actions and recovery of an image service. */
class FakeDocker {
  readonly calls: string[] = []
  readonly containers = new Map<string, Box>()
  readonly networks = new Map<string, Labels>()
  /** Run inside the named call before it goes through. */
  readonly hooks: {
    inspect?: (name: string) => void
    restart?: (name: string) => Promise<void>
  } = {}
  onStart: (c: Box) => void = () => {}
  #seq = 0

  add(name: string, running: boolean, labels: Labels = {}): Box {
    const c: Box = {
      id: `cid${++this.#seq}`,
      name,
      labels,
      cmd: [],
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
        this.hooks.inspect?.(c.name)
        return {
          Id: c.id,
          Name: `/${c.name}`,
          RestartCount: 0,
          Config: { Labels: c.labels, Cmd: c.cmd },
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
        if (o.RestartPolicy) c.restart = o.RestartPolicy.Name
      },
      stop: async () => {
        const c = get()
        this.calls.push(`stop ${c.name}`)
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
      restart: async () => {
        const c = get()
        this.calls.push(`restart ${c.name}`)
        await this.hooks.restart?.(c.name)
        c.running = true
        c.startedAt = new Date().toISOString()
      },
      // like Docker: answers once the container is not running, or never (here: until the signal aborts)
      wait: async (o: { condition?: string; abortSignal?: AbortSignal } = {}) => {
        const c = get()
        this.calls.push(`wait ${c.name} ${o.condition ?? ''}`.trim())
        while (c.running) {
          if (o.abortSignal?.aborted) throw new Error('aborted')
          await new Promise((r) => setTimeout(r, 5))
        }
        return { StatusCode: c.exitCode }
      },
    }
  }

  async createContainer(o: {
    name: string
    Labels: Labels
    Cmd?: string[]
    NetworkingConfig?: { EndpointsConfig: Record<string, Endpoint> }
  }) {
    this.calls.push(`create ${o.name}`)
    const c = this.add(o.name, false, o.Labels)
    c.cmd = o.Cmd ?? []
    for (const [net, ep] of Object.entries(o.NetworkingConfig?.EndpointsConfig ?? {})) c.networks.set(net, ep)
    return this.getContainer(c.id)
  }

  getImage(ref: string) {
    return {
      inspect: async () => ({
        Id: ref.startsWith('sha256:') ? ref : 'sha256:img',
        RepoDigests: [],
        Config: {},
      }),
    }
  }

  pull(_ref: string, _o: unknown, cb: (err: Error | null) => void) {
    cb(new Error('offline'))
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

  async createNetwork(o: { Name: string; Labels: Labels }) {
    this.networks.set(o.Name, o.Labels)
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

const SERVICE = 'svc_0000000001'
const NAMES = 'p-shop_names'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'panel-eqr-'))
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
  engine.routesChanged = async () => ({ live: true })
  db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', 1, 1)`,
  )
  return { app, docker, engine }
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
const command = (v: string): Partial<ServiceSpec['deploy']> => ({ command: ['sh', '-c', v] })
/** A published host port: deploys recreate the container (no start-first drain to wait for). */
const hostPort: Partial<ServiceSpec> = {
  ports: [
    { containerPort: 80, protocol: 'tcp', name: 'http', proxy: [], host: { hostPort: 18080, hostIp: '' } },
  ],
}

/** Service web, running deployment #1 of `running` in container shop-web-1, with `next` applied. */
function deployed(
  s: Setup,
  running: ServiceSpec,
  next: ServiceSpec,
  previous: { running?: boolean; desired?: 'running' | 'stopped'; restart?: string } = {},
) {
  const { app, docker } = s
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, next_seq, desired_state, created_at, updated_at)
     VALUES (:id, 'prj_shop', 'web', 'Web', :spec, 2, :desired, 1, 1)`,
    { id: SERVICE, spec: storeSpec(app.box, running), desired: previous.desired ?? 'running' },
  )
  const project = getProject(app, 'prj_shop')
  if (!project) throw new Error('no project')
  const env = resolveEnv(app, project, listServices(app, project.id), 'web', { staged: false }).env
  const box = docker.add('shop-web-1', previous.running ?? true, { 'space-station.service-id': SERVICE })
  box.restart = previous.restart ?? running.deploy.restartPolicy
  app.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, strategy, spec, env, image_ref, image_id, container_id, container_name, created_at, started_at, finished_at)
     VALUES ('dep_0000000001', :s, 1, 'active', 'apply', 'recreate', :spec, :env, :ref, 'sha256:img', :cid, 'shop-web-1', 1, 1, 1)`,
    {
      s: SERVICE,
      spec: storeSpec(app.box, running),
      env: app.box.seal(JSON.stringify(env)),
      ref: normalizeImageRef('nginx:alpine'),
      cid: box.id,
    },
  )
  app.db.run(`UPDATE services SET spec = :spec, active_deployment_id = 'dep_0000000001' WHERE id = :id`, {
    spec: storeSpec(app.box, next),
    id: SERVICE,
  })
  return box
}

/** Applies `next` to the service (what a promoted draft does). */
const apply = (s: Setup, next: ServiceSpec) =>
  s.app.db.run('UPDATE services SET spec = :spec WHERE id = :id', {
    spec: storeSpec(s.app.box, next),
    id: SERVICE,
  })

const row = (s: Setup, id: string) =>
  s.app.db.get<DeploymentRow>('SELECT * FROM deployments WHERE id = :id', { id }) as DeploymentRow
const svc = (s: Setup) => getService(s.app, SERVICE) as Service
const logOf = (s: Setup, id: string) => readDeploymentLog(s.app, id).map((l) => l.m)
/** The calls on a container, without those of the names sync (it joins the names networks after a restart). */
const containerCalls = (s: Setup, name: string) =>
  s.docker.calls.filter((c) => c.includes(name) && !/^(connect|disconnect) /.test(c))
/** Lets every callback that is already due run. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r))
}
/** Resolves once the work queued on the service's lock so far (a names sync, say) has run. */
const lockDrained = (s: Setup) => s.engine.whenIdle(SERVICE, async () => {})

// ── the order of a service's deployments ────────────────────────────────────────────────────────────────────────

describe("a service's deployments", () => {
  it('run in the order they were made: a later one waits behind one that waits for its dependencies', async () => {
    const s = setup()
    deployed(s, spec(hostPort), spec(hostPort, command('v1')))
    // apply 1: web references db, which deploys first
    const db = Promise.withResolvers<void>()
    const first = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test', after: db.promise })
    // apply 2, a quick fix while db still deploys
    apply(s, spec(hostPort, command('v2')))
    const second = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
    await settle()
    expect([row(s, first).status, row(s, second).status]).toEqual(['queued', 'queued'])
    expect(s.docker.calls).toEqual([])
    expect(s.engine.status(svc(s)).status).toBe('deploying')

    db.resolve()
    await s.engine.whenDone(second)
    expect([row(s, first).status, row(s, second).status]).toEqual(['superseded', 'active'])
    expect(svc(s).activeDeploymentId).toBe(second)
    // the applied settings run
    expect(s.docker.byName('shop-web-3')).toMatchObject({ running: true, cmd: ['sh', '-c', 'v2'] })
    expect(s.docker.calls.filter((c) => c.startsWith('create'))).toEqual([
      'create shop-web-2',
      'create shop-web-3',
    ])
  })

  it('a rollback asked for while an apply waits for its dependencies runs after it, and stays', async () => {
    const s = setup()
    deployed(s, spec(hostPort), spec(hostPort, command('v1')))
    const dependency = Promise.withResolvers<void>()
    const waiting = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test', after: dependency.promise })
    const rollback = s.engine.enqueue(SERVICE, {
      trigger: 'rollback',
      from: row(s, 'dep_0000000001'),
      actor: 'test',
    })
    await settle()
    expect(row(s, rollback).status).toBe('queued')
    dependency.resolve()
    await s.engine.whenDone(rollback)
    expect([row(s, waiting).status, row(s, rollback).status]).toEqual(['superseded', 'active'])
    expect(s.docker.byName('shop-web-3')).toMatchObject({ running: true, cmd: [] })
  })

  it('a cancel of one that waits for its dependencies lets the next one go ahead at once', async () => {
    const s = setup()
    deployed(s, spec(hostPort), spec(hostPort, command('v1')))
    const never = Promise.withResolvers<void>()
    const waiting = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test', after: never.promise })
    // cancelled before its run even began
    expect(s.engine.cancel(waiting)).toBe(true)
    const next = s.engine.enqueue(SERVICE, { trigger: 'redeploy', actor: 'test' })
    await s.engine.whenDone(next)
    expect([row(s, waiting).status, row(s, next).status]).toEqual(['cancelled', 'active'])
    expect(s.engine.busy(SERVICE)).toBe(false)
    // the dependency it no longer waits for finishes later: nothing more happens
    const calls = s.docker.calls.length
    never.resolve()
    await settle()
    expect(s.docker.calls).toHaveLength(calls)
  })
})

// ── after the switch-over ───────────────────────────────────────────────────────────────────────────────────────

describe('a Docker error right after the switch-over', () => {
  it('leaves the new deployment active and running, and the previous one stopped', async () => {
    for (const strategy of ['start-first', 'recreate'] as const) {
      const s = setup()
      const ports = strategy === 'recreate' ? hostPort : {}
      deployed(s, spec(ports), spec(ports, command('v2')))
      const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
      let failed = false
      s.docker.hooks.inspect = (name) => {
        if (name === 'shop-web-2' && !failed && row(s, id).status === 'active') {
          failed = true
          throw dockerError(500, 'Internal Server Error')
        }
      }
      await s.engine.whenDone(id)
      expect(failed).toBe(true)
      expect(row(s, id)).toMatchObject({ status: 'active', strategy, error: null })
      expect(svc(s).activeDeploymentId).toBe(id)
      expect(s.docker.byName('shop-web-2')).toMatchObject({ running: true, restart: 'unless-stopped' })
      expect(s.docker.byName('shop-web-1')).toMatchObject({ running: false, restart: 'no' })
      expect(s.docker.calls).not.toContain('stop shop-web-2')
    }
  })
})

// ── actions ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('Stop, Start and Restart', () => {
  it('Stop sets restart policy no before it stops; Start and Restart put back the deployment’s first', async () => {
    const s = setup()
    const box = deployed(s, spec({}, { restartPolicy: 'always' }), spec({}, { restartPolicy: 'always' }))
    await s.engine.stop(SERVICE, 'admin')
    // with 'always', Docker would start it again when the daemon restarts
    expect(s.docker.calls).toEqual(['update shop-web-1 no', 'stop shop-web-1'])
    expect(box).toMatchObject({ running: false, restart: 'no' })
    expect(svc(s).desiredState).toBe('stopped')

    s.docker.calls.length = 0
    await s.engine.start(SERVICE, 'admin')
    expect(s.docker.calls).toEqual(['update shop-web-1 always', 'start shop-web-1'])
    expect(box).toMatchObject({ running: true, restart: 'always' })

    box.restart = 'no'
    s.docker.calls.length = 0
    await s.engine.restart(SERVICE, 'admin')
    expect(s.docker.calls).toEqual(['update shop-web-1 always', 'restart shop-web-1'])
    expect(box.restart).toBe('always')
  })
})

// ── recovery ────────────────────────────────────────────────────────────────────────────────────────────────────

/** Deployment #2 of web, cut short by a panel restart, with the steps it had begun. */
function interrupted(s: Setup, steps: { step: string; status: string }[] = []) {
  s.app.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, strategy, spec, env, image_ref, created_at, started_at)
     VALUES ('dep_0000000002', :s, 2, 'deploying', 'apply', 'recreate', :spec, :env, :ref, 1, 1)`,
    {
      s: SERVICE,
      spec: storeSpec(s.app.box, spec()),
      env: s.app.box.seal('{}'),
      ref: normalizeImageRef('nginx:alpine'),
    },
  )
  for (const x of steps)
    s.app.db.run(
      `INSERT INTO deployment_steps (deployment_id, step, status, started_at) VALUES ('dep_0000000002', :step, :status, 1)`,
      x,
    )
}

describe('recovering a deployment cut short while it stopped the previous container', () => {
  const cases = [
    ['its stop step was still running', [{ step: 'stop-previous', status: 'running' }]],
    ['it runs with restart policy no, which its deployment does not say', []],
  ] as const

  for (const [why, steps] of cases)
    it(`waits for the stop Docker still carries out, then starts it with its own policy (${why})`, async () => {
      const s = setup()
      // the deploy set 'no' and asked Docker to stop it; Docker reports it running until the stop timeout ends
      const box = deployed(s, spec(), spec(), { restart: 'no' })
      interrupted(s, [{ step: 'source', status: 'done' }, ...steps])
      setTimeout(() => {
        box.running = false
        box.exitCode = 137
      }, 50)
      await s.engine.recoverInterrupted()
      expect(containerCalls(s, 'shop-web-1')).toEqual([
        'update shop-web-1 unless-stopped',
        'wait shop-web-1 not-running',
        'start shop-web-1',
      ])
      expect(box).toMatchObject({ running: true, restart: 'unless-stopped' })
      expect(row(s, 'dep_0000000002')).toMatchObject({
        status: 'failed',
        error: 'Interrupted by a Space station restart',
      })
      expect(logOf(s, 'dep_0000000002')).toContain('Restarted the previous deployment #1')
    })

  it('leaves a running container whose policy is its own as it is', async () => {
    const s = setup()
    const box = deployed(s, spec(), spec())
    interrupted(s, [{ step: 'source', status: 'done' }])
    await s.engine.recoverInterrupted()
    expect(containerCalls(s, 'shop-web-1')).toEqual(['update shop-web-1 unless-stopped'])
    expect(box.running).toBe(true)
  })

  it('gives a stopped service’s container restart policy no, and leaves it stopped', async () => {
    const s = setup()
    // a failed deploy put the deployment's policy back on it before the panel stopped
    const box = deployed(s, spec({}, { restartPolicy: 'always' }), spec(), {
      running: false,
      desired: 'stopped',
      restart: 'always',
    })
    interrupted(s, [{ step: 'stop-previous', status: 'done' }])
    await s.engine.recoverInterrupted()
    expect(containerCalls(s, 'shop-web-1')).toEqual(['update shop-web-1 no'])
    expect(box).toMatchObject({ running: false, restart: 'no' })
  })
})

// ── the names networks after a restart ──────────────────────────────────────────────────────────────────────────

describe('the startup names sync of a service that was busy', () => {
  /** shop-web-1 from before the names networks: its names on the project network only. */
  const old = (s: Setup) => {
    const box = deployed(s, spec(), spec())
    box.networks.set('p-shop', { Aliases: ['web', 'web.shop.internal'] })
    return box
  }

  it('puts its active container on them once its restart has finished', async () => {
    const s = setup()
    const box = old(s)
    const held = Promise.withResolvers<void>()
    s.docker.hooks.restart = () => held.promise
    const restarting = s.engine.restart(SERVICE, 'admin')
    await settle()
    await s.engine.recoverInterrupted()
    expect(box.networks.has(NAMES)).toBe(false)
    held.resolve()
    await restarting
    await lockDrained(s)
    expect(box.networks.get(NAMES)).toEqual({ Aliases: ['web', 'web.shop.internal'], GwPriority: 1 })
  })

  it('puts it on them once a deployment that waited fails, or is cancelled', async () => {
    for (const end of ['fails', 'is cancelled'] as const) {
      const s = setup()
      const box = old(s)
      s.app.db.run('UPDATE services SET spec = :spec WHERE id = :id', {
        spec: storeSpec(s.app.box, spec({}, command('v2'))),
        id: SERVICE,
      })
      const dependency = Promise.withResolvers<void>()
      const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test', after: dependency.promise })
      await s.engine.recoverInterrupted()
      expect(box.networks.has(NAMES)).toBe(false)
      if (end === 'fails') {
        // its new container is OOM-killed as it starts
        s.docker.onStart = (c) => {
          if (c.name !== 'shop-web-1') {
            c.running = false
            c.oom = true
          }
        }
        dependency.resolve()
      } else s.engine.cancel(id)
      await s.engine.whenDone(id)
      await settle()
      await lockDrained(s)
      expect(row(s, id).status).toBe(end === 'fails' ? 'failed' : 'cancelled')
      expect(svc(s).activeDeploymentId).toBe('dep_0000000001')
      expect(box.networks.get(NAMES), end).toEqual({ Aliases: ['web', 'web.shop.internal'], GwPriority: 1 })
    }
  })
})
