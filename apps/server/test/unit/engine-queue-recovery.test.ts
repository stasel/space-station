import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, downReason, isDown, normalizeImageRef, type ServiceSpec } from '@space-station/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { Bus } from '#/bus.ts'
import { resolveEnv } from '#/core/env.ts'
import { type DeploymentRow, getProject, getService, listServices, type Service } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { ContainerStates } from '#/docker/state.ts'
import { DeployError, Engine } from '#/engine/engine.ts'
import { deploymentLogDir, readDeploymentLog } from '#/engine/logger.ts'
import { Notifier } from '#/notify/notifier.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// The deploy queue and what puts a service back as it was, against an in-memory Docker: deployments of one service
// run in the order they were made (also while one waits for its dependencies), one that throws before it runs is failed,
// an error after the switch-over does not undo it, Stop/Start/Restart set the restart policy and tell open pages also
// when they fail, a start of a container that is gone fails, recovery waits for a stop the panel began before it died,
// and a service the startup names sync left out because it was busy is synced once it is idle. And what a deploy that
// failed says never shows a secret: in its log, on its page, in the bell and in a message.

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
  /** Why Docker refused its last start. */
  error: string
  /** What its health check says, as Docker has it. */
  health?: { Status: string; Log: { ExitCode: number; Output: string }[] }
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
    start?: (name: string) => void
    stop?: (name: string) => void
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
      error: '',
      networks: new Map(),
    }
    this.containers.set(c.id, c)
    return c
  }

  /**
   * A start or restart up to its hook: one Docker refuses leaves its reason on the container, one that works none. Not
   * what it refuses before it tries (a 400), as a host folder it cannot look up.
   */
  async #starts(c: Box, hook: ((name: string) => unknown) | undefined) {
    try {
      await hook?.(c.name)
      c.error = ''
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 400) c.error = (err as Error).message
      throw err
    }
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
            Error: c.error,
            StartedAt: c.startedAt,
            FinishedAt: '0001-01-01T00:00:00Z',
            Health: c.health,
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
        this.hooks.stop?.(c.name)
        if (!c.running) throw dockerError(304, 'not modified')
        c.running = false
      },
      start: async () => {
        const c = get()
        this.calls.push(`start ${c.name}`)
        await this.#starts(c, this.hooks.start)
        if (c.running) throw dockerError(304, 'not modified')
        c.running = true
        c.startedAt = new Date().toISOString()
        this.onStart(c)
      },
      restart: async () => {
        const c = get()
        this.calls.push(`restart ${c.name}`)
        await this.#starts(c, this.hooks.restart)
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
  ports: [{ containerPort: 80, protocol: 'tcp', hostPort: 18080, hostIp: '' }],
}
const plain = (value: string) => ({ value, secret: false, buildArg: false })
const secret = (value: string) => ({ value, secret: true, buildArg: false })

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
/** The API as a signed-in browser calls it. */
const apiOf = (s: Setup) =>
  appRouter.createCaller({
    app: s.app,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  })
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

describe('a deployment that throws before it runs', () => {
  it.skipIf(process.getuid?.() === 0)(
    'is failed with the reason, so the service does not read as deploying until the next start',
    async () => {
      const s = setup()
      deployed(s, spec(hostPort), spec(hostPort, command('v2')))
      // its log file cannot be opened (a data folder restored with another owner, say)
      const logs = deploymentLogDir(s.app)
      mkdirSync(logs, { recursive: true })
      chmodSync(logs, 0o500)
      cleanup.push(() => chmodSync(logs, 0o700))
      const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
      let ended = false
      s.app.bus.onDeploymentDone(id, () => {
        ended = true
      })
      await s.engine.whenDone(id)
      expect(row(s, id)).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('EACCES'),
        finished_at: expect.any(Number),
      })
      expect(ended).toBe(true)
      expect(s.engine.status(svc(s)).status).not.toBe('deploying')
      expect(s.engine.cancel(id)).toBe(false)
      expect(s.docker.calls).toEqual([])

      // the next one goes through
      chmodSync(logs, 0o700)
      const next = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
      await s.engine.whenDone(next)
      expect(row(s, next).status).toBe('active')
    },
  )
})

/** The engine with a notifier whose one channel only collects; `ended` has each call with the row as it was then. */
function listening() {
  const s = setup()
  const ended: { id: string; status: string }[] = []
  const messages: string[] = []
  Object.assign(s.app, { engine: s.engine, cfg: { ...s.app.cfg, port: 3000 } })
  s.app.db.run(
    `INSERT INTO notification_channels (id, type, name, config, events)
     VALUES ('c1', 'webhook', 'c1', '{"url":"http://x"}', '["deploy-failed"]')`,
  )
  s.app.notify = new Notifier(s.app, async (_t, m) => {
    messages.push(m.message)
    return { ok: true, message: '' }
  })
  cleanup.push(() => void s.app.notify.stop())
  s.engine.deploymentEnded = (id) => {
    ended.push({ id, status: row(s, id).status })
    s.app.notify.deploymentEnded(id)
  }
  return { ...s, ended, messages }
}

describe('the hook at the end of a deployment (deploymentEnded), which the notifications follow', () => {
  it('is called once the row says how it went, and a failed one is told with what runs now', async () => {
    const s = listening()
    deployed(s, spec(hostPort), spec(hostPort, command('v2')))
    s.docker.hooks.start = (name) => {
      if (name === 'shop-web-2') throw dockerError(500, 'port is already allocated')
    }
    const failed = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
    await s.engine.whenDone(failed)
    const good = s.engine.enqueue(SERVICE, { trigger: 'redeploy', actor: 'test' })
    await s.engine.whenDone(good)
    await settle()
    expect(s.ended).toEqual([
      { id: failed, status: 'failed' },
      { id: good, status: 'active' },
    ])
    expect(s.messages).toEqual([
      expect.stringMatching(
        /^Deployment #2 failed\.\n.*port is already allocated.*\nThe previous version was started again\.$/,
      ),
    ])
  })

  it('is called at once for one whose variables do not resolve, and names the reference, also of a secret', async () => {
    const s = listening()
    const broken = spec({ ...hostPort, variables: { A: secret('${{shared.NOPE}}') } })
    deployed(s, spec(hostPort), spec(hostPort))
    apply(s, broken)
    const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
    expect(s.ended).toEqual([{ id, status: 'failed' }])
    await settle()
    expect(s.messages).toEqual([expect.stringContaining('A: ${{shared.NOPE}} is not defined')])
    expect((await apiOf(s).deployments.get({ id })).error).toContain('${{shared.NOPE}}')
  })

  it('is called for one a restart cut short, once its service is recovered', async () => {
    const s = listening()
    deployed(s, spec(), spec(), { running: false })
    interrupted(s, [{ step: 'stop-previous', status: 'done' }])
    await s.engine.recoverInterrupted()
    await settle()
    expect(s.ended).toEqual([{ id: 'dep_0000000002', status: 'failed' }])
    expect(s.messages).toEqual([
      'Deployment #2 was cut short by a restart of Space station.\nThe previous version was started again.',
    ])
  })

  it('never makes a deployment fail', async () => {
    const s = listening()
    deployed(s, spec(hostPort), spec(hostPort))
    s.app.db.exec('DROP TABLE notified')
    const warned: string[] = []
    Object.assign(s.app, { log: { ...quiet, warn: (_o: object, text: string) => void warned.push(text) } })
    // an automatic update, which is told of when it works too: the notifier reads its table for it, and breaks. The
    // image is here already, under the digest the update is for
    const id = s.engine.enqueue(SERVICE, {
      trigger: 'update',
      actor: 'auto-update',
      digest: 'sha256:img',
    })
    await s.engine.whenDone(id)
    await settle()
    expect(row(s, id)).toMatchObject({ status: 'active', error: null })
    expect(s.ended).toEqual([{ id, status: 'active' }])
    expect(warned).toContain('telling of a deployment failed')
  })
})

describe('what a failed deploy says', () => {
  const OLD = 'old-hunter2'
  /** A whole command in one word: Docker looks for a program of that name, and quotes it. */
  const REASON = `exec: "server --password=${OLD}": executable file not found in $PATH`
  const with_ = (PW: ServiceSpec['variables'][string]) => spec({ ...hostPort, variables: { PW } })

  /** A redeploy of web that fails with `reason`; `meanwhile` runs while it does. */
  async function failed(
    running: ServiceSpec,
    opts: { reason?: string; draft?: ServiceSpec; meanwhile?: (s: Setup) => void } = {},
  ) {
    const s = listening()
    deployed(s, running, running)
    if (opts.draft)
      s.app.db.run('UPDATE services SET draft = :d WHERE id = :id', {
        d: storeSpec(s.app.box, opts.draft),
        id: SERVICE,
      })
    s.docker.hooks.start = (name) => {
      // the one before starts again
      if (name === 'shop-web-1') return
      opts.meanwhile?.(s)
      throw dockerError(500, opts.reason ?? REASON)
    }
    const id = s.engine.enqueue(SERVICE, { trigger: 'redeploy', actor: 'test' })
    await s.engine.whenDone(id)
    await settle()
    expect(row(s, id).status).toBe('failed')
    return { s, id }
  }
  /** What the app shows of it: on its page, in the list of deployments and in the bell's list. */
  async function shown(s: Setup, id: string) {
    const api = apiOf(s)
    const page = await api.deployments.get({ id })
    const [listed] = await api.deployments.list({ serviceId: SERVICE })
    const { items } = await api.inbox.list({})
    return [page.error, page.steps.find((x) => x.step === 'start')?.detail, listed?.error, items[0]?.message]
  }

  it('is hidden wherever it shows once the variable is secret, also when that gets another value', async () => {
    const { s, id } = await failed(with_(plain(OLD)))
    s.app.db.run('UPDATE projects SET shared_vars = :v', {
      v: storeVars(s.app.box, { PW: secret('new-swordfish') }),
    })
    // not a secret yet, so its owner can read it
    for (const text of await shown(s, id)) expect(text).toContain(OLD)
    const save = (column: 'spec' | 'draft', next: ServiceSpec) => {
      s.app.db.run('UPDATE services SET draft = NULL')
      s.app.db.run(`UPDATE services SET ${column} = :v WHERE id = :id`, {
        v: storeSpec(s.app.box, next),
        id: SERVICE,
      })
    }
    for (const [column, next] of [
      ['draft', with_(secret(OLD))],
      // who sees a password in an error changes it too
      ['draft', with_(secret('new-swordfish'))],
      ['spec', with_(secret('new-swordfish'))],
      // or moves it to a secret of the project
      ['spec', with_(plain('${{shared.PW}}'))],
    ] as const) {
      save(column, next)
      for (const text of await shown(s, id)) {
        expect(text).toContain('server --password=••••••')
        expect(text).not.toContain(OLD)
      }
    }
  })

  it('is hidden from the start when the variable is secret only in a staged edit', async () => {
    // an automatic update deploys the settings that are applied, whatever is staged
    const { s, id } = await failed(with_(plain(OLD)), { draft: with_(secret(OLD)) })
    expect(row(s, id).error).toContain('server --password=••••••')
    expect([row(s, id).error, ...logOf(s, id), ...s.messages].join('\n')).not.toContain(OLD)
  })

  it('has no part of a secret where the line of a failed check is cut', async () => {
    const s = setup()
    const long = 'tk_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'
    const checked = spec(
      { ...hostPort, variables: { PW: secret(long) } },
      { healthcheck: { type: 'command', command: ['check'], intervalSeconds: 5 }, healthTimeoutSeconds: 10 },
    )
    deployed(s, checked, checked)
    s.docker.onStart = (c) => {
      c.health = { Status: 'starting', Log: [{ ExitCode: 1, Output: `${'x'.repeat(180)} ${long}` }] }
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const id = s.engine.enqueue(SERVICE, { trigger: 'redeploy', actor: 'test' })
    await vi.advanceTimersByTimeAsync(20_000)
    vi.useRealTimers()
    await s.engine.whenDone(id)
    expect(row(s, id).error).toMatch(/exited with code 1: x+ ••••••\)$/)
  })

  it('is hidden in the message when the variable was made secret while it ran', async () => {
    const { s } = await failed(with_(plain(OLD)), { meanwhile: (t) => apply(t, with_(secret(OLD))) })
    expect(s.messages[0]).toContain('server --password=••••••')
  })

  it('hides the secrets of the one before too, in why Docker does not start that again', async () => {
    const s = setup()
    deployed(s, with_(secret(OLD)), with_(secret('new-swordfish')))
    s.docker.hooks.start = () => {
      throw dockerError(500, 'exec: "old-hunter2 new-swordfish": executable file not found in $PATH')
    }
    const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
    await s.engine.whenDone(id)
    expect(logOf(s, id)).toContain(
      'Could not restart the previous deployment: exec: "•••••• ••••••": executable file not found in $PATH',
    )
  })

  it('loses the password of an address in the message, also of one that is no secret', async () => {
    const address = 'postgres://app:hun/ter#2@db:5432/shop'
    const { s, id } = await failed(with_(plain(address)), { reason: `parse "${address}": invalid port` })
    expect(row(s, id).error).toContain(address)
    expect(s.messages[0]).toContain('parse "postgres://app:••••••@db:5432/shop": invalid port')
  })

  it('still shows when the settings of a deployment cannot be read any more', async () => {
    const { s, id } = await failed(with_(secret('new-swordfish')), { reason: 'port is already allocated' })
    s.app.db.run("UPDATE deployments SET spec = '{}' WHERE id = :id", { id })
    const [listed] = await apiOf(s).deployments.list({ serviceId: SERVICE })
    expect(listed?.error).toBe('port is already allocated')
  })
})

describe('a rollback after a secret was changed that a plain variable refers to', () => {
  const OLD = 'old-hunter2'
  const REASON = `exec: "postgres://app:${OLD}@db": no such file or directory`

  /** One whose container Docker refuses to start, with an error that quotes the variable. */
  async function rolledBack() {
    const s = setup()
    Object.assign(s.app, { engine: s.engine })
    const save = (value: string) =>
      s.app.db.run('UPDATE projects SET shared_vars = :v', {
        v: storeVars(s.app.box, { PW: { value, secret: true, buildArg: false } }),
      })
    save(OLD)
    const URL = { value: 'postgres://app:${{shared.PW}}@db', secret: false, buildArg: false }
    const running = spec({ ...hostPort, variables: { URL } })
    deployed(s, running, running)
    save('new-swordfish')
    s.docker.hooks.start = (name) => {
      // the one before starts again
      if (name !== 'shop-web-1') throw dockerError(500, REASON)
    }
    const from = row(s, 'dep_0000000001')
    const id = s.engine.enqueue(SERVICE, { trigger: 'rollback', from, actor: 'test' })
    await s.engine.whenDone(id)
    return { s, id }
  }

  it('hides the value it had in its log, and in its error, which a notification has too', async () => {
    const { s, id } = await rolledBack()
    expect(row(s, id)).toMatchObject({
      status: 'failed',
      error: 'exec: "postgres://app:••••••@db": no such file or directory',
    })
    expect(logOf(s, id).join('\n')).not.toContain(OLD)
  })

  it('hides it on its page too, where an earlier Space station stored it readable', async () => {
    const { s, id } = await rolledBack()
    s.app.db.run(`UPDATE deployment_steps SET detail = :d WHERE deployment_id = :id AND step = 'start'`, {
      d: REASON,
      id,
    })
    const steps = JSON.stringify((await apiOf(s).deployments.get({ id })).steps)
    expect(steps).toContain('postgres://app:••••••@db')
    expect(steps).not.toContain(OLD)
  })
})

describe('a container Docker has just created', () => {
  it('is recorded with its deployment before Docker is asked anything else about it', async () => {
    const s = setup()
    deployed(s, spec(hostPort), spec(hostPort, command('v2')))
    // the socket drops right after the create
    s.docker.hooks.inspect = (name) => {
      if (name === 'shop-web-2') throw new Error('socket hang up')
    }
    const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
    await s.engine.whenDone(id)
    // retention, a volume's delete and the recovery find it by this record
    expect(row(s, id)).toMatchObject({
      status: 'failed',
      container_id: s.docker.byName('shop-web-2').id,
      container_name: 'shop-web-2',
    })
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
    // which project's web: slugs are unique only within a project
    expect(listAudit(s.app.db, 3).map((a) => `${a.action} ${a.target}`)).toEqual([
      'service.restart shop/web',
      'service.start shop/web',
      'service.stop shop/web',
    ])
  })

  it('Start fails when the container, or a network of it, is gone, rather than report it started', async () => {
    const s = setup()
    const box = deployed(s, spec(), spec(), { running: false, desired: 'stopped' })
    // `docker network prune`: Docker answers a start of a container that is still there with 404 too
    s.docker.hooks.start = () => {
      throw dockerError(404, 'network p-shop not found')
    }
    const start = () => s.engine.start(SERVICE, 'admin')
    await expect(start()).rejects.toThrow(
      new DeployError(
        'Docker cannot start the container: network p-shop not found. Redeploy the service to create it again.',
      ),
    )
    expect(box.running).toBe(false)

    // `docker container prune`
    s.docker.containers.clear()
    await expect(start()).rejects.toThrow(
      'Docker cannot start the container: no such container. Redeploy the service to create it again.',
    )
    expect(listAudit(s.app.db, 5).filter((a) => a.action === 'service.start')).toEqual([])

    // one that runs already is as asked
    const t = setup()
    deployed(t, spec(), spec())
    await expect(t.engine.start(SERVICE, 'admin')).resolves.toBeUndefined()
  })

  it('Restart says the same when the container, or a network of it, is gone', async () => {
    const s = setup()
    deployed(s, spec(), spec())
    s.docker.hooks.restart = () => {
      throw dockerError(404, 'network p-shop not found')
    }
    await expect(s.engine.restart(SERVICE, 'admin')).rejects.toThrow(
      new DeployError(
        'Docker cannot start the container: network p-shop not found. Redeploy the service to create it again.',
      ),
    )
    expect(listAudit(s.app.db, 5).filter((a) => a.action === 'service.restart')).toEqual([])
  })

  it('show why Docker refused a start or restart: no event tells of it, so the container is read again', async () => {
    const s = setup()
    const box = deployed(s, spec(), spec(), { running: false })
    await s.engine.states.inspect(box.id)
    const seen: (boolean | undefined)[] = []
    s.app.bus.onChange((c) => {
      if (c.kind === 'service') seen.push(s.engine.status(svc(s)).container?.startFailed)
    })
    const refuse = () => {
      throw dockerError(500, 'port is already allocated')
    }
    s.docker.hooks.start = refuse
    await expect(s.engine.start(SERVICE, 'admin')).rejects.toThrow('port is already allocated')
    expect(seen).toEqual([true])

    // one that works clears it
    s.docker.hooks.start = undefined
    await s.engine.start(SERVICE, 'admin')
    s.docker.hooks.restart = async () => refuse()
    await expect(s.engine.restart(SERVICE, 'admin')).rejects.toThrow('port is already allocated')
    expect(seen).toEqual([true, false, true])

    // when the container cannot be read either, the error is still the start's
    s.docker.hooks.inspect = () => {
      throw dockerError(500, 'no answer')
    }
    await expect(s.engine.restart(SERVICE, 'admin')).rejects.toThrow('port is already allocated')
  })

  it('a live update that must start the container says the same when a network of it is gone', async () => {
    const s = setup()
    // it crashed or was stopped outside Space station: its service should run
    const box = deployed(s, spec(), spec({}, { restartPolicy: 'always' }), { running: false })
    s.docker.hooks.start = () => {
      throw dockerError(404, 'network s-data not found')
    }
    const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
    await s.engine.whenDone(id)
    expect(row(s, id)).toMatchObject({
      status: 'failed',
      strategy: 'live',
      error:
        'Docker cannot start the container: network s-data not found. Redeploy the service to create it again.',
    })
    expect(box.running).toBe(false)
  })

  describe('show that Docker refused also when it leaves no word of it on the container', () => {
    const STALE = 'invalid mount config for type "bind": stat /mnt/nas/films: stale NFS file handle'
    const refuse = (s: Setup) => {
      s.docker.hooks.start = () => {
        throw dockerError(400, STALE)
      }
    }
    /** What the service's page and a notification say, and the error the page adds. */
    const says = (s: Setup, box: Box) => {
      const { status, container } = s.engine.status(svc(s))
      return [isDown(status) && downReason(status, container), s.engine.states.refusedWith(box.id)]
    }
    const REFUSED = ['Docker could not start its container.', STALE]

    it('after Start', async () => {
      const s = setup()
      const box = deployed(s, spec(), spec(), { running: false })
      // it ended by itself: without the refusal the service would read Stopped
      box.exitCode = 0
      await s.engine.states.inspect(box.id)
      refuse(s)
      await expect(s.engine.start(SERVICE, 'admin')).rejects.toThrow(STALE)
      expect(says(s, box)).toEqual(REFUSED)
    })

    it('after a deploy that failed, whose previous container it does not start again', async () => {
      const s = setup()
      const box = deployed(s, spec(hostPort), spec(hostPort))
      s.docker.hooks.stop = () => {
        box.exitCode = 143
      }
      refuse(s)
      const id = s.engine.enqueue(SERVICE, { trigger: 'redeploy', actor: 'test' })
      await s.engine.whenDone(id)
      expect(row(s, id).status).toBe('failed')
      expect(says(s, box)).toEqual(REFUSED)
    })

    it('after a live update that has to start it', async () => {
      const s = setup()
      const box = deployed(s, spec(), spec({}, { restartPolicy: 'always' }), { running: false })
      box.exitCode = 143
      refuse(s)
      const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
      await s.engine.whenDone(id)
      expect(row(s, id)).toMatchObject({ status: 'failed', strategy: 'live', error: STALE })
      expect(says(s, box)).toEqual(REFUSED)
    })

    it('after the recovery of a deployment that was cut short', async () => {
      const s = setup()
      const box = deployed(s, spec(), spec(), { running: false })
      box.exitCode = 143
      interrupted(s, [{ step: 'stop-previous', status: 'done' }])
      refuse(s)
      await s.engine.recoverInterrupted()
      expect(says(s, box)).toEqual(REFUSED)
    })
  })

  it('a live update with another memory limit forgets what ran out of the one before, any other does not', async () => {
    const s = setup()
    const limited = (memoryMb: number, deploy: Partial<ServiceSpec['deploy']> = {}) => {
      const base = spec({}, deploy)
      return { ...base, resources: { ...base.resources, memoryMb } }
    }
    const box = deployed(s, limited(512), limited(512, { restartPolicy: 'always' }))
    await s.engine.states.inspect(box.id)
    const forgotten = vi.spyOn(s.engine.states, 'forgetRestarts')
    const deploy = async () => {
      const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
      await s.engine.whenDone(id)
      expect(row(s, id)).toMatchObject({ status: 'active', strategy: 'live' })
    }
    await deploy()
    expect(forgotten).not.toHaveBeenCalled()
    apply(s, limited(1024, { restartPolicy: 'always' }))
    await deploy()
    expect(forgotten).toHaveBeenCalledExactlyOnceWith(box.id)
  })

  it('tell open pages once they are over, also when they fail', async () => {
    const s = setup()
    const box = deployed(s, spec(), spec())
    await s.engine.states.inspect(box.id)
    const seen: string[] = []
    s.app.bus.onChange((c) => {
      if (c.kind === 'service') seen.push(s.engine.status(svc(s)).status)
    })
    s.docker.hooks.stop = () => {
      // what a page that refetches on Docker's own event sees meanwhile
      expect(s.engine.status(svc(s)).status).toBe('deploying')
      throw dockerError(500, 'tried to kill container, but did not receive an exit event')
    }
    await expect(s.engine.stop(SERVICE, 'admin')).rejects.toThrow('did not receive an exit event')
    expect(svc(s).desiredState).toBe('stopped')
    expect(seen).toHaveLength(1)
    expect(seen).not.toContain('deploying')

    s.docker.hooks.stop = undefined
    seen.length = 0
    await s.engine.stop(SERVICE, 'admin')
    expect(seen).toEqual(['stopped'])
  })
})

// ── recovery ────────────────────────────────────────────────────────────────────────────────────────────────────

/** Deployment #2 of web, cut short by a panel restart, with the steps it had begun. */
function interrupted(s: Setup, steps: { step: string; status: string }[] = [], deploying = spec()) {
  s.app.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, strategy, spec, env, image_ref, created_at, started_at)
     VALUES ('dep_0000000002', :s, 2, 'deploying', 'apply', 'recreate', :spec, :env, :ref, 1, 1)`,
    {
      s: SERVICE,
      spec: storeSpec(s.app.box, deploying),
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

  it('does not say it was restarted when a network of it is gone, and shows that Docker refused', async () => {
    const s = setup()
    const box = deployed(s, spec(), spec(), { running: false })
    interrupted(s, [{ step: 'stop-previous', status: 'done' }])
    s.docker.hooks.start = () => {
      throw dockerError(404, 'network p-shop not found')
    }
    await s.engine.recoverInterrupted()
    const log = logOf(s, 'dep_0000000002')
    expect(log).toContain('Could not start the previous deployment #1: network p-shop not found')
    expect(log).not.toContain('Restarted the previous deployment #1')
    expect(s.engine.states.get(box.id)?.startFailed).toBe(true)
  })

  it('hides the secrets of both deployments in what Docker refuses', async () => {
    const s = setup()
    const own = (value: string) => spec({ variables: { PW: secret(value) } })
    // the one cut short was to change the password; the container that is started again has the old one; and it was
    // changed once more since
    deployed(s, own('old-hunter2'), own('today-1'), { running: false })
    interrupted(s, [{ step: 'stop-previous', status: 'done' }], own('new-swordfish'))
    s.docker.hooks.start = () => {
      throw dockerError(400, 'exec: "old-hunter2 new-swordfish": executable file not found in $PATH')
    }
    await s.engine.recoverInterrupted()
    expect(logOf(s, 'dep_0000000002')).toEqual([
      'Interrupted: Space station stopped while this deployment was running',
      'Could not start the previous deployment #1: exec: "•••••• ••••••": executable file not found in $PATH',
    ])
  })

  it('starts it again also when the secrets to hide cannot be read, and then says nothing', async () => {
    const s = setup()
    const box = deployed(s, spec(), spec(), { running: false })
    interrupted(s, [{ step: 'stop-previous', status: 'done' }])
    // sealed with another key
    const value = new SecretBox(randomBytes(32)).seal('x')
    s.app.settings.set('globalVars', { PW: { value, secret: true, buildArg: false } })
    await s.engine.recoverInterrupted()
    expect(box.running).toBe(true)
    expect(row(s, 'dep_0000000002').status).toBe('failed')
    expect(new Set(logOf(s, 'dep_0000000002'))).toEqual(
      new Set(['Not shown, as the secrets to hide in it cannot be read']),
    )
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
  /** shop-web-1 off its names networks: its names on the project network only. */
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
