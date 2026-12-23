import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, normalizeImageRef, type ServiceSpec } from '@space-station/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { Bus, type Change } from '#/bus.ts'
import { resolveEnv } from '#/core/env.ts'
import { volumeName } from '#/core/naming.ts'
import { type DeploymentRow, deploymentEnv, getProject, listServices, type Project } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import { ContainerStates } from '#/docker/state.ts'
import { applyStaged, stagedSummary } from '#/engine/apply.ts'
import { Engine } from '#/engine/engine.ts'
import {
  deploymentLogDir,
  deploymentLogFile,
  readDeploymentLog,
  removeDeploymentLogs,
  runtimeLogFile,
} from '#/engine/logger.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// what the engine waits for on purpose (the old container's last requests, the next look at its health) takes no real
// time
vi.mock('#/engine/locks.ts', async (importOriginal) => {
  const mod = await importOriginal<typeof import('#/engine/locks.ts')>()
  return { ...mod, sleep: (ms: number, signal?: AbortSignal) => mod.sleep(Math.min(ms, 20), signal) }
})

// The helper container that reads the storage check's file back finds none here, as when Docker does not see the data
// folder: no root helper may then remove a volume's files. Not in a container, wherever the tests run.
vi.mock('#/docker/folder-helper.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#/docker/folder-helper.ts')>()),
  runFolderHelper: async () => ({ code: 1, stdout: '', stderr: 'cat: no such file' }),
}))
vi.mock('#/docker/self.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#/docker/self.ts')>()),
  inContainer: () => false,
}))

// The life of a service's containers around a deploy, against an in-memory Docker: a stopped service stays stopped
// when an apply redeploys it for edits made elsewhere; devices keep a new container from starting next to the old
// one; deleting a volume or a shared network takes the earlier deployments' containers into account; and what the
// panel keeps for a removed container goes with its service.

type Labels = Record<string, string>
interface Box {
  id: string
  name: string
  labels: Labels
  running: boolean
  restart: string
  startedAt: string
  /** The networks it is on (its settings, stopped or not). */
  networks: Map<string, object>
  /** The named volumes it mounts. */
  volumes: string[]
}

const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })
const matches = (labels: Labels, filters: string[] = []) =>
  filters.every((f) => {
    const [k = '', v] = f.split('=')
    return v === undefined ? k in labels : labels[k] === v
  })

/** Just enough of dockerode for deploys of image services, and for deleting volumes and networks. */
class FakeDocker {
  readonly calls: string[] = []
  readonly containers = new Map<string, Box>()
  readonly networks = new Map<string, Labels>()
  readonly volumes = new Map<string, Labels>()
  readonly modem = {}
  #seq = 0

  add(
    name: string,
    o: { running?: boolean; labels?: Labels; restart?: string; networks?: string[]; volumes?: string[] } = {},
  ): Box {
    const c: Box = {
      id: `cid${++this.#seq}`,
      name,
      labels: o.labels ?? {},
      running: o.running ?? false,
      restart: o.restart ?? 'unless-stopped',
      startedAt: new Date().toISOString(),
      networks: new Map((o.networks ?? []).map((n) => [n, {}])),
      volumes: o.volumes ?? [],
    }
    this.containers.set(c.id, c)
    return c
  }

  byName(name: string): Box {
    const c = [...this.containers.values()].find((x) => x.name === name)
    if (!c) throw new Error(`no container ${name}`)
    return c
  }

  has(name: string): boolean {
    return [...this.containers.values()].some((x) => x.name === name)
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
          Config: { Labels: c.labels, Tty: true },
          HostConfig: { RestartPolicy: { Name: c.restart } },
          State: {
            Status: c.running ? 'running' : 'exited',
            Running: c.running,
            Restarting: false,
            ExitCode: 0,
            OOMKilled: false,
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
      },
      remove: async (o: { force?: boolean; v?: boolean } = {}) => {
        const c = get()
        this.calls.push(`remove ${c.name}${o.force ? ' force' : ''}${o.v ? ' v' : ''}`)
        if (c.running && !o.force) throw dockerError(409, 'container is running')
        this.containers.delete(c.id)
      },
      // a TTY container's output, with timestamps
      logs: async () => Buffer.from(`${new Date().toISOString()} last words of ${get().name}\n`),
    }
  }

  async createContainer(o: {
    name: string
    Labels: Labels
    HostConfig?: { RestartPolicy?: { Name: string }; Mounts?: { Type: string; Source?: string }[] }
    NetworkingConfig?: { EndpointsConfig: Record<string, object> }
  }) {
    this.calls.push(`create ${o.name} restart=${o.HostConfig?.RestartPolicy?.Name}`)
    const c = this.add(o.name, {
      labels: o.Labels,
      restart: o.HostConfig?.RestartPolicy?.Name,
      volumes: (o.HostConfig?.Mounts ?? []).flatMap((m) =>
        m.Type === 'volume' && m.Source ? [m.Source] : [],
      ),
    })
    for (const [net, ep] of Object.entries(o.NetworkingConfig?.EndpointsConfig ?? {})) c.networks.set(net, ep)
    return this.getContainer(c.id)
  }

  async listContainers(
    o: {
      all?: boolean
      filters?: { label?: string[]; volume?: string[]; network?: string[]; status?: string[] }
    } = {},
  ) {
    const f = o.filters ?? {}
    return [...this.containers.values()]
      .filter(
        (c) =>
          (o.all || c.running) &&
          matches(c.labels, f.label) &&
          (!f.volume || f.volume.some((v) => c.volumes.includes(v))) &&
          (!f.network || f.network.some((n) => c.networks.has(n))) &&
          (!f.status || f.status.includes(c.running ? 'running' : 'exited')),
      )
      .map((c) => ({
        Id: c.id,
        Names: [`/${c.name}`],
        State: c.running ? 'running' : 'exited',
        Labels: c.labels,
        Created: 0,
      }))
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

  async listImages() {
    return []
  }

  // like Docker: a volume any container references, stopped or not, stays
  getVolume(name: string) {
    return {
      inspect: async () => {
        const labels = this.volumes.get(name)
        if (!labels) throw dockerError(404, 'no such volume')
        return { Name: name, Labels: labels }
      },
      remove: async () => {
        this.calls.push(`volume.remove ${name}`)
        const users = [...this.containers.values()].filter((c) => c.volumes.includes(name))
        if (users.length) throw dockerError(409, `remove ${name}: volume is in use - [${users[0]?.id}]`)
        if (!this.volumes.delete(name)) throw dockerError(404, 'no such volume')
      },
    }
  }

  async listVolumes(o: { filters?: { label?: string[] } } = {}) {
    return {
      Volumes: [...this.volumes]
        .filter(([, labels]) => matches(labels, o.filters?.label))
        .map(([Name, Labels]) => ({ Name, Labels })),
    }
  }

  // like Docker: a network stopped containers are on goes (they cannot start again), one running ones use stays
  getNetwork(name: string) {
    const running = () => [...this.containers.values()].filter((c) => c.running && c.networks.has(name))
    return {
      inspect: async () => {
        const labels = this.networks.get(name)
        if (!labels) throw dockerError(404, 'no such network')
        return {
          Name: name,
          Labels: labels,
          Containers: Object.fromEntries(running().map((c) => [c.id, {}])),
        }
      },
      connect: async (o: { Container: string; EndpointConfig: object }) => {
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
      remove: async () => {
        this.calls.push(`network.remove ${name}`)
        if (running().length)
          throw dockerError(403, `error while removing network: network ${name} has active endpoints`)
        if (!this.networks.delete(name)) throw dockerError(404, 'no such network')
      },
    }
  }

  async createNetwork(o: { Name: string; Labels: Labels }) {
    this.calls.push(`network.create ${o.Name}`)
    this.networks.set(o.Name, o.Labels)
  }
}

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => quiet }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

const SERVICE = 'svc_0000000001'
const OTHER = 'svc_0000000002'
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'panel-elc-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
  const db = new Db(join(dir, 'space-station.db'))
  cleanup.push(() => db.close())
  const docker = new FakeDocker()
  const holder = new DockerHolder()
  holder.conn = { docker } as never
  holder.error = null
  const settings = new Settings(db)
  const box = new SecretBox(randomBytes(32))
  const app = {
    cfg: { dataDir: dir },
    log: quiet,
    db,
    box,
    bus: new Bus(),
    settings,
    docker: holder,
    instanceId: settings.get('instanceId'),
  } as unknown as App
  const states = new ContainerStates(app)
  cleanup.push(() => states.stop())
  const engine = new Engine(app, states)
  engine.routesChanged = async () => ({ live: true })
  ;(app as { engine: Engine }).engine = engine
  const t = Date.now()
  db.run(
    `INSERT INTO projects (id, slug, name, shared_vars, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', :v, :t, :t)`,
    { t, v: storeVars(box, { DB_URL: { value: 'postgres://old', secret: false, buildArg: false } }) },
  )
  const api = appRouter.createCaller({
    app,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  } as never)
  return { app, docker, engine, api }
}
type Setup = ReturnType<typeof setup>

/** Health checks that pass at once, and short stop timeouts. */
function spec(patch: Partial<ServiceSpec> = {}, deploy: Partial<ServiceSpec['deploy']> = {}): ServiceSpec {
  const s = defaultSpec({ type: 'image', image: 'busybox:1.37' })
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

const usesShared = spec({
  variables: { DB_URL: { value: '${{shared.DB_URL}}', secret: false, buildArg: false } },
})
const usb: ServiceSpec['advanced']['devices'] = [
  { hostPath: '/dev/bus/usb/001/004', containerPath: '/dev/bus/usb/001/004', permissions: 'rwm' },
]
const ours = (s: Setup, extra: Labels = {}): Labels => ({
  ...baseLabels(s.app.instanceId, 'service'),
  ...extra,
})

/**
 * Service `slug` (id `id`) with deployments #1… (`history`, the last one active), each with a container
 * <project>-<slug>-<seq> unless `container` is false. The service's applied spec is `applied` (the active
 * deployment's by default).
 */
function service(
  s: Setup,
  o: {
    id?: string
    slug: string
    history: {
      spec: ServiceSpec
      status?: DeploymentRow['status']
      running?: boolean
      restart?: string
      container?: boolean
      networks?: string[]
      volumes?: string[]
    }[]
    applied?: ServiceSpec
    desired?: 'running' | 'stopped'
  },
) {
  const { app, docker } = s
  const id = o.id ?? SERVICE
  const t = Date.now()
  const active = o.history.at(-1)
  if (!active) throw new Error('no deployment')
  const applied = o.applied ?? active.spec
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, next_seq, desired_state, created_at, updated_at)
     VALUES (:id, 'prj_shop', :slug, :slug, :spec, :next, :desired, :t, :t)`,
    {
      id,
      slug: o.slug,
      spec: storeSpec(app.box, applied),
      next: o.history.length + 1,
      desired: o.desired ?? 'running',
      t,
    },
  )
  const project = getProject(app, 'prj_shop') as Project
  const env = resolveEnv(app, project, listServices(app, project.id), o.slug, { staged: false }).env
  const ids: string[] = []
  o.history.forEach((h, i) => {
    const seq = i + 1
    const depId = `dep_${id.slice(-2)}${String(seq).padStart(8, '0')}`
    const name = `shop-${o.slug}-${seq}`
    const box =
      h.container === false
        ? null
        : docker.add(name, {
            running: h.running ?? (h === active && (o.desired ?? 'running') === 'running'),
            restart: h.restart,
            labels: ours(s, { [LABEL.serviceId]: id, [LABEL.deployment]: depId, [LABEL.seq]: String(seq) }),
            networks: h.networks ?? ['p-shop'],
            volumes: h.volumes ?? [],
          })
    app.db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, strategy, spec, env, image_ref, image_id, container_id, container_name, created_at, started_at, finished_at)
       VALUES (:id, :s, :seq, :status, 'apply', 'recreate', :spec, :env, :ref, 'sha256:img', :cid, :cname, :t, :t, :t)`,
      {
        id: depId,
        s: id,
        seq,
        status: h.status ?? (h === active ? 'active' : 'superseded'),
        spec: storeSpec(app.box, h.spec),
        env: app.box.seal(JSON.stringify(env)),
        ref: normalizeImageRef('busybox:1.37'),
        cid: box?.id ?? null,
        cname: name,
        t: t + seq,
      },
    )
    ids.push(depId)
  })
  app.db.run('UPDATE services SET active_deployment_id = :d WHERE id = :id', { d: ids.at(-1), id })
  return ids
}

const row = (s: Setup, id: string) =>
  s.app.db.get<DeploymentRow>('SELECT * FROM deployments WHERE id = :id', { id }) as DeploymentRow
const desired = (s: Setup, id = SERVICE) =>
  s.app.db.get<{ desired_state: string }>('SELECT desired_state FROM services WHERE id = :id', { id })
    ?.desired_state
const stepsOf = (s: Setup, id: string) =>
  s.app.db
    .all<{ step: string }>('SELECT step FROM deployment_steps WHERE deployment_id = :d ORDER BY id', {
      d: id,
    })
    .map((x) => x.step)
const logOf = (s: Setup, id: string) => readDeploymentLog(s.app, id).map((l) => l.m)
const project = (s: Setup) => getProject(s.app, 'prj_shop') as Project

/** Stages a new value of the shared variable DB_URL, or (`applied`) sets it as if an apply had promoted it. */
function setShared(s: Setup, value: string, applied = false) {
  s.app.db.run(`UPDATE projects SET ${applied ? 'shared_vars' : 'shared_vars_draft'} = :v WHERE id = :id`, {
    v: storeVars(s.app.box, { DB_URL: { value, secret: false, buildArg: false } }),
    id: 'prj_shop',
  })
}

/** Applies what is staged and waits for the deploys; returns the deployment of each service. */
async function apply(s: Setup): Promise<Map<string, string>> {
  const { deploymentIds } = await applyStaged(s.app, 'prj_shop', 'test')
  for (const id of deploymentIds) await s.engine.whenDone(id)
  return new Map(deploymentIds.map((id) => [row(s, id).service_id, id]))
}

// ── a stopped service and an apply that changes what it resolves ────────────────────────────────────────────

describe('an apply that changes a shared variable a stopped service uses', () => {
  it('redeploys the stopped service without starting it, and the running one as usual', async () => {
    const s = setup()
    // the user stopped the worker: its container exited, with restart policy 'no' (as Stop leaves it)
    service(s, { slug: 'worker', history: [{ spec: usesShared, restart: 'no' }], desired: 'stopped' })
    service(s, { id: OTHER, slug: 'api', history: [{ spec: usesShared }] })
    setShared(s, 'postgres://new')

    const summary = await stagedSummary(s.app, project(s))
    const item = (slug: string) => summary.items.find((i) => i.slug === slug)
    // no start-first for a container that is not running
    expect(item('worker')).toMatchObject({ kind: 'redeploy', strategy: 'recreate', stopped: true })
    expect(item('api')).toMatchObject({ kind: 'redeploy' })
    expect(item('api')?.stopped).toBeUndefined()

    const deployed = await apply(s)
    const worker = deployed.get(SERVICE) ?? ''
    const api = deployed.get(OTHER) ?? ''
    expect(row(s, worker)).toMatchObject({ status: 'active', strategy: 'recreate' })
    expect(deploymentEnv(s.app, row(s, worker)).DB_URL).toBe('postgres://new')
    // still stopped: its new container is made, never started, and would not start after a reboot either
    expect(desired(s)).toBe('stopped')
    expect(s.docker.byName('shop-worker-2')).toMatchObject({ running: false, restart: 'no' })
    // the container it replaced is gone (retention)
    expect(s.docker.calls).toContain('remove shop-worker-1 force v')
    expect(s.docker.calls.filter((c) => c.startsWith('start shop-worker'))).toEqual([])
    expect(stepsOf(s, worker)).toEqual(['source', 'infrastructure', 'stop-previous', 'create', 'activate'])
    expect(logOf(s, worker)).toContain(
      'The service is stopped, and this redeploy leaves it stopped: its new container runs once the service is started',
    )

    // the running one is redeployed and runs, as before
    expect(row(s, api)).toMatchObject({ status: 'active' })
    expect(desired(s, OTHER)).toBe('running')
    expect(s.docker.byName('shop-api-2').running).toBe(true)

    // Start runs the new container, with the new values and its own restart policy
    await s.engine.start(SERVICE, 'test')
    expect(desired(s)).toBe('running')
    expect(s.docker.byName('shop-worker-2')).toMatchObject({ running: true, restart: 'unless-stopped' })
  })

  it('keeps it stopped also when a Stop gets ahead of the redeploy in the service’s queue', async () => {
    const s = setup()
    service(s, { slug: 'worker', history: [{ spec: usesShared }] })
    setShared(s, 'postgres://new', true)
    // the Stop takes its place in the service's queue first, the redeploy of the apply waits behind it
    const stopping = s.engine.stop(SERVICE, 'test')
    const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test', keepStopped: true })
    await stopping
    await s.engine.whenDone(id)
    expect(row(s, id).status).toBe('active')
    expect(desired(s)).toBe('stopped')
    expect(s.docker.byName('shop-worker-2')).toMatchObject({ running: false, restart: 'no' })
    expect(s.docker.calls).toContain('remove shop-worker-1 force v')
  })

  it('keeps it stopped when the redeploy is a live update of the container', async () => {
    const s = setup()
    service(s, { slug: 'worker', history: [{ spec: usesShared, restart: 'no' }], desired: 'stopped' })
    // nothing that needs a new container changed (a deploy whose values match the running ones)
    const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test', keepStopped: true })
    await s.engine.whenDone(id)
    expect(row(s, id)).toMatchObject({ status: 'active', strategy: 'live' })
    expect(desired(s)).toBe('stopped')
    expect(s.docker.byName('shop-worker-1')).toMatchObject({ running: false, restart: 'no' })
    expect(s.docker.calls.filter((c) => c.startsWith('start'))).toEqual([])
  })

  it('starts a stopped service whose own edits are deployed, and the review says so', async () => {
    const s = setup()
    service(s, { slug: 'worker', history: [{ spec: usesShared, restart: 'no' }], desired: 'stopped' })
    s.app.db.run('UPDATE services SET draft = :d WHERE id = :id', {
      d: storeSpec(s.app.box, {
        ...usesShared,
        deploy: { ...usesShared.deploy, command: ['sleep', '1000'] },
      }),
      id: SERVICE,
    })
    const summary = await stagedSummary(s.app, project(s))
    expect(summary.items.map((i) => [i.kind, i.stopped ?? false])).toEqual([['update', true]])
    const id = (await apply(s)).get(SERVICE) ?? ''
    expect(row(s, id).status).toBe('active')
    expect(desired(s)).toBe('running')
    expect(s.docker.byName('shop-worker-2').running).toBe(true)
  })
})

// ── devices ─────────────────────────────────────────────────────────────────────────────────────────────────

describe('a deploy of a running service', () => {
  const withUsb = (patch: Partial<ServiceSpec> = {}) =>
    spec({ ...patch, advanced: { ...defaultSpec({ type: 'image', image: 'x' }).advanced, devices: usb } })
  const changed = (base: ServiceSpec) => ({ ...base, deploy: { ...base.deploy, command: ['sleep', '1000'] } })

  it.each([
    { when: 'the new container would hold a device', running: spec(), next: withUsb(), want: 'recreate' },
    { when: 'the old one holds a device until it stops', running: withUsb(), next: spec(), want: 'recreate' },
    { when: 'neither holds a device', running: spec(), next: spec(), want: 'start-first' },
  ])('stops the old container first when $when: $want', async ({ running, next, want }) => {
    const s = setup()
    service(s, { slug: 'sdr', history: [{ spec: running }], applied: changed(next) })
    const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
    await s.engine.whenDone(id)
    expect(row(s, id)).toMatchObject({ status: 'active', strategy: want })
    // until the deploy is done (retention then stops the old container again, a no-op, and removes it)
    const calls = s.docker.calls.filter((c) => /^(stop|start|create) shop-sdr/.test(c)).slice(0, 3)
    expect(calls).toEqual(
      want === 'recreate'
        ? ['stop shop-sdr-1', 'create shop-sdr-2 restart=unless-stopped', 'start shop-sdr-2']
        : ['create shop-sdr-2 restart=unless-stopped', 'start shop-sdr-2', 'stop shop-sdr-1'],
    )
  })
})

// ── deleting a volume ───────────────────────────────────────────────────────────────────────────────────────

describe('deleting a volume a service no longer mounts', () => {
  const data = { type: 'volume' as const, volume: 'data', target: '/data', readOnly: false }
  const volumeLabels = (s: Setup) => ({ ...baseLabels(s.app.instanceId, 'volume'), [LABEL.volume]: 'data' })
  const vol = volumeName('data')
  /** The volume's folder in the data dir, with a file in it. */
  const folder = (s: Setup) => {
    const dir = join(s.app.cfg.dataDir, 'volumes', 'data')
    mkdirSync(join(dir, 'sub'), { recursive: true })
    writeFileSync(join(dir, 'sub', 'file.txt'), 'kept data')
    return dir
  }

  it('removes the stopped containers of earlier deployments that still mount it, then the volume and its folder', async () => {
    const s = setup()
    s.docker.volumes.set(vol, volumeLabels(s))
    const dir = folder(s)
    // #1 mounted it, #2 failed while it still did, #3 (active) no longer does
    const [d1 = '', d2 = '', d3 = ''] = service(s, {
      slug: 'store',
      history: [
        { spec: spec({ mounts: [data] }), volumes: [vol] },
        { spec: spec({ mounts: [data] }), status: 'failed', volumes: [vol] },
        { spec: spec() },
      ],
    })
    // unused: only stopped containers of earlier deployments still mount it
    const before = (await s.api.volumes.list()).find((v) => v.dockerName === vol)
    expect(before?.users).toEqual([])

    await expect(s.api.volumes.delete({ volume: 'data', confirm: 'data' })).resolves.toEqual({
      ok: true,
      folderError: null,
    })
    expect(s.docker.volumes.has(vol)).toBe(false)
    expect(existsSync(dir)).toBe(false)
    expect(s.docker.calls.filter((c) => c.startsWith('remove') || c.startsWith('volume.'))).toEqual([
      'remove shop-store-1 force v',
      'remove shop-store-2 force v',
      `volume.remove ${vol}`,
    ])
    expect(row(s, d1)).toMatchObject({ container_id: null, status: 'removed' })
    expect(row(s, d2)).toMatchObject({ container_id: null, status: 'failed' })
    expect(row(s, d3).container_id).not.toBeNull()
    expect(s.docker.byName('shop-store-3').running).toBe(true)
    // their last output stays viewable, as when retention removes them
    expect(readFileSync(runtimeLogFile(s.app, d1), 'utf8')).toContain('last words of shop-store-1')
    expect(listAudit(s.app.db, 1)[0]).toMatchObject({
      action: 'volume.delete',
      detail: 'removed 2 stopped container(s) of earlier deployments that mounted it',
    })
  })

  it.skipIf(process.getuid?.() === 0)(
    'is recorded when its folder cannot be removed once the Docker volume is gone, and says why',
    async () => {
      const s = setup()
      s.docker.volumes.set(vol, volumeLabels(s))
      const dir = folder(s)
      // files a container wrote as another user: Space station's process may not remove them, and the root helper
      // that could is not used while the storage check fails (Docker does not see the data folder here)
      chmodSync(join(dir, 'sub'), 0o500)
      cleanup.push(() => execFileSync('chmod', ['-R', 'u+rwx', s.app.cfg.dataDir]))
      const changes: Change[] = []
      s.app.bus.onChange((c) => changes.push(c))

      const r = await s.api.volumes.delete({ volume: 'data', confirm: 'data' })

      expect(r.folderError).toMatch(/^Some files in .* belong to another user/)
      expect(s.docker.volumes.has(vol)).toBe(false)
      // out of the volume's name all the same: a deploy that mounts it again gets a new folder, never these files
      expect(existsSync(dir)).toBe(false)
      const left = readdirSync(join(s.app.cfg.dataDir, 'volumes'))
      expect(left).toEqual([expect.stringMatching(/^\.deleting-data-[0-9a-f]+$/)])
      expect(listAudit(s.app.db, 1)[0]).toMatchObject({
        action: 'volume.delete',
        target: 'data',
        detail: expect.stringMatching(/^its folder was not removed: Some files in/),
      })
      expect(changes).toContainEqual({ kind: 'volumes' })
    },
  )

  it('is refused, with nothing removed, while the current deployment or a container of someone else uses it', async () => {
    const s = setup()
    s.docker.volumes.set(vol, volumeLabels(s))
    // the deploy that detached it failed: the current container still mounts it
    service(s, {
      slug: 'store',
      history: [{ spec: spec({ mounts: [data] }), volumes: [vol] }],
      applied: spec(),
    })
    const listed = (await s.api.volumes.list()).find((v) => v.dockerName === vol)
    expect(listed?.users).toMatchObject([{ label: 'shop/store', via: 'deployment', leaving: true }])
    await expect(s.api.volumes.delete({ volume: 'data', confirm: 'data' })).rejects.toThrow(
      'Detach it first from: shop/store (current deployment)',
    )

    // a service that never mounted it, with an earlier container that did, and a container the panel did not create
    const t = setup()
    t.docker.volumes.set(vol, volumeLabels(t))
    const dir = folder(t)
    service(t, {
      slug: 'store',
      history: [{ spec: spec({ mounts: [data] }), volumes: [vol] }, { spec: spec() }],
    })
    t.docker.add('hand-made', { labels: { 'com.example': 'x' }, volumes: [vol] })
    await expect(t.api.volumes.delete({ volume: 'data', confirm: 'data' })).rejects.toThrow(
      'Still in use by the container hand-made, which Space station did not create for a service',
    )
    expect(t.docker.has('shop-store-1')).toBe(true)
    expect(t.docker.volumes.has(vol)).toBe(true)
    // the files stay with the volume
    expect(readFileSync(join(dir, 'sub', 'file.txt'), 'utf8')).toBe('kept data')

    // the current container mounts it although its deployment's settings do not say so (e.g. a database restored
    // from an older copy): never removed
    const u = setup()
    u.docker.volumes.set(vol, volumeLabels(u))
    service(u, { slug: 'store', history: [{ spec: spec(), volumes: [vol] }] })
    await expect(u.engine.releaseVolume(vol)).rejects.toThrow(
      'Still in use by the current container of shop/store (deployment #1)',
    )
    expect(u.docker.calls.filter((c) => c.startsWith('remove'))).toEqual([])
  })
})

// ── deleting a shared network ───────────────────────────────────────────────────────────────────────────────

describe('deleting a shared network', () => {
  const onData = spec({ networking: { mode: 'bridge', shared: ['data'] } })
  function withNetwork(s: Setup) {
    s.app.db.run(`INSERT INTO networks (id, slug, created_at) VALUES ('net_0000000001', 'data', 1)`)
    const labels = { ...baseLabels(s.app.instanceId, 'network'), [LABEL.project]: 'shop' }
    s.docker.networks.set('s-data', labels)
    s.docker.networks.set('s-data_names', labels)
  }
  const del = (s: Setup) => s.api.networks.delete({ id: 'net_0000000001' })

  it('is refused while the current deployment of a stopped service still uses it', async () => {
    const s = setup()
    withNetwork(s)
    // detached, but that deploy failed: the stopped current container is still configured on both networks
    service(s, {
      slug: 'api',
      history: [{ spec: onData, networks: ['p-shop', 's-data', 's-data_names'] }],
      applied: spec(),
      desired: 'stopped',
    })
    await expect(del(s)).rejects.toThrow('Detach it first from: shop/api (current deployment)')
    expect([...s.docker.networks.keys()]).toEqual(['s-data', 's-data_names'])
    expect(s.app.db.get(`SELECT 1 AS x FROM networks WHERE slug = 'data'`)).toBeTruthy()
  })

  it('looks at the containers too: a current one or one of someone else refuses it, earlier ones do not', async () => {
    const s = setup()
    withNetwork(s)
    // settings that do not say so (e.g. a database restored from an older copy)
    service(s, {
      slug: 'api',
      history: [{ spec: spec(), networks: ['p-shop', 's-data'] }],
      desired: 'stopped',
    })
    await expect(del(s)).rejects.toThrow('Still in use by the current container of shop/api (deployment #1)')

    const t = setup()
    withNetwork(t)
    t.docker.add('hand-made', { networks: ['s-data'] })
    await expect(del(t)).rejects.toThrow(
      'Still in use by the container hand-made, which Space station did not create for a service',
    )
    expect(t.docker.calls.filter((c) => c.startsWith('network.remove'))).toEqual([])

    // an earlier deployment's stopped container never starts again (a rollback creates a new one)
    const u = setup()
    withNetwork(u)
    service(u, { slug: 'api', history: [{ spec: onData, networks: ['p-shop', 's-data'] }, { spec: spec() }] })
    await expect(del(u)).resolves.toEqual({ ok: true })
    expect([...u.docker.networks.keys()]).toEqual([])
  })
})

// ── the names networks at startup ───────────────────────────────────────────────────────────────────────────

describe('putting the active containers on their names networks at startup', () => {
  it('never makes the names network of a shared network that was deleted again', async () => {
    const s = setup()
    s.app.db.run(`INSERT INTO networks (id, slug, created_at) VALUES ('net_0000000001', 'kept', 1)`)
    service(s, {
      slug: 'api',
      history: [{ spec: spec({ networking: { mode: 'bridge', shared: ['kept', 'gone'] } }) }],
    })
    await s.engine.recoverInterrupted()
    expect(s.docker.networks.has('s-gone_names')).toBe(false)
    expect([...s.docker.byName('shop-api-1').networks.keys()]).toEqual([
      'p-shop',
      'p-shop_names',
      's-kept_names',
    ])
  })
})

// ── what goes with a service ────────────────────────────────────────────────────────────────────────────────

describe('deleting a service', () => {
  it('removes the saved output of its removed containers with its logs, and its containers with their anonymous volumes', async () => {
    const s = setup()
    const [d1 = '', d2 = ''] = service(s, {
      slug: 'api',
      history: [{ spec: spec(), status: 'removed', container: false }, { spec: spec() }],
    })
    mkdirSync(deploymentLogDir(s.app), { recursive: true })
    for (const f of [deploymentLogFile(s.app, d1), runtimeLogFile(s.app, d1), deploymentLogFile(s.app, d2)])
      writeFileSync(f, '{}\n')
    await s.engine.deleteService(SERVICE, false, 'test')
    for (const f of [deploymentLogFile(s.app, d1), runtimeLogFile(s.app, d1), deploymentLogFile(s.app, d2)])
      expect(existsSync(f)).toBe(false)
    expect(s.docker.calls.filter((c) => c.startsWith('remove'))).toEqual(['remove shop-api-2 v'])
  })

  it('removeDeploymentLogs removes the log and the saved container output', () => {
    const s = setup()
    mkdirSync(deploymentLogDir(s.app), { recursive: true })
    writeFileSync(deploymentLogFile(s.app, 'dep_x'), '{}\n')
    writeFileSync(runtimeLogFile(s.app, 'dep_x'), '{}\n')
    removeDeploymentLogs(s.app, 'dep_x')
    expect(existsSync(deploymentLogFile(s.app, 'dep_x'))).toBe(false)
    expect(existsSync(runtimeLogFile(s.app, 'dep_x'))).toBe(false)
  })
})

describe('retention after a deploy', () => {
  const removes = (s: Setup) => s.docker.calls.filter((c) => c.startsWith('remove'))

  it('removes the containers of the earlier deployments with their anonymous volumes, saving their last output', async () => {
    const s = setup()
    const history = Array.from({ length: 3 }, () => ({ spec: spec() }))
    const ids = service(s, { slug: 'api', history })
    const id = s.engine.enqueue(SERVICE, { trigger: 'redeploy', actor: 'test' })
    await s.engine.whenDone(id)
    expect(row(s, id).status).toBe('active')
    // only the new container stays: the one it replaced goes, and so do those an earlier version had kept
    expect(removes(s)).toEqual([
      'remove shop-api-3 force v',
      'remove shop-api-2 force v',
      'remove shop-api-1 force v',
    ])
    expect([...s.docker.containers.values()].map((c) => c.name)).toEqual(['shop-api-4'])
    for (const [i, dep] of ids.entries()) {
      expect(row(s, dep)).toMatchObject({ container_id: null, status: 'removed' })
      expect(readFileSync(runtimeLogFile(s.app, dep), 'utf8')).toContain(`last words of shop-api-${i + 1}`)
    }
  })

  it('keeps the container of a failed deployment until the next deployment of the service ends', async () => {
    const s = setup()
    const [d1 = '', d2 = ''] = service(s, {
      slug: 'api',
      history: [
        { spec: spec(), running: true },
        { spec: spec(), status: 'failed', running: false },
      ],
    })
    // #2 failed, so #1 is still the active one
    s.app.db.run(`UPDATE deployments SET status = 'active' WHERE id = :id`, { id: d1 })
    s.app.db.run('UPDATE services SET active_deployment_id = :d WHERE id = :id', { d: d1, id: SERVICE })

    // a start leaves it there, for its logs
    await s.engine.recoverInterrupted()
    expect(s.docker.calls.filter((c) => /^(stop|update|remove) /.test(c))).toEqual([])

    const id = s.engine.enqueue(SERVICE, { trigger: 'redeploy', actor: 'test' })
    await s.engine.whenDone(id)
    expect(row(s, id).status).toBe('active')
    expect(removes(s)).toEqual(['remove shop-api-2 force v', 'remove shop-api-1 force v'])
    expect(row(s, d2)).toMatchObject({ container_id: null, status: 'failed' })
    expect(row(s, d1)).toMatchObject({ container_id: null, status: 'removed' })
  })
})

describe('a container several deployments ran in (live updates)', () => {
  it('is cleared from each of them when it is removed, so none names a container that is gone', async () => {
    const s = setup()
    // a host port: the redeploy stops this container first, with no drain to wait for
    const limited = (cpus: number) => {
      const base = spec({ ports: [{ containerPort: 80, protocol: 'tcp', hostPort: 18080, hostIp: '' }] })
      return { ...base, resources: { ...base.resources, cpus } }
    }
    const ids = service(s, { slug: 'api', history: [{ spec: limited(1) }] })
    for (const cpus of [2, 3]) {
      s.app.db.run('UPDATE services SET spec = :spec WHERE id = :id', {
        spec: storeSpec(s.app.box, limited(cpus)),
        id: SERVICE,
      })
      const id = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
      await s.engine.whenDone(id)
      expect(row(s, id)).toMatchObject({ status: 'active', strategy: 'live', container_name: 'shop-api-1' })
      ids.push(id)
    }
    const id = s.engine.enqueue(SERVICE, { trigger: 'redeploy', actor: 'test' })
    await s.engine.whenDone(id)
    expect(row(s, id).status).toBe('active')
    expect(s.docker.calls.filter((c) => c.startsWith('remove'))).toEqual(['remove shop-api-1 force v'])
    for (const dep of ids) expect(row(s, dep)).toMatchObject({ container_id: null, status: 'removed' })
    // its last output is kept once, with the latest of them
    expect(readFileSync(runtimeLogFile(s.app, ids.at(-1) ?? ''), 'utf8')).toContain(
      'last words of shop-api-1',
    )
  })
})

describe('a change of only a variable’s secret flag', () => {
  it('is reviewed as the live update it is', async () => {
    const s = setup()
    const flagged = (secret: boolean) =>
      spec({ variables: { TOKEN: { value: 'abc', secret, buildArg: false } } })
    service(s, { slug: 'api', history: [{ spec: flagged(false) }] })
    s.app.db.run('UPDATE services SET draft = :d WHERE id = :id', {
      d: storeSpec(s.app.box, flagged(true)),
      id: SERVICE,
    })
    // the review predicts from the cached state of the container
    await s.engine.states.inspect(s.docker.byName('shop-api-1').id)
    const summary = await stagedSummary(s.app, project(s))
    expect(summary.items.map((i) => [i.strategy, i.changes.map((c) => [c.label, c.impact])])).toEqual([
      ['live', [['TOKEN', 'live']]],
    ])
    const id = (await apply(s)).get(SERVICE) ?? ''
    expect(row(s, id)).toMatchObject({ status: 'active', strategy: 'live' })
  })
})

describe('retention at startup', () => {
  it('removes the containers an earlier version kept, once', async () => {
    const s = setup()
    const history = Array.from({ length: 3 }, () => ({ spec: spec() }))
    const [d1 = '', d2 = '', d3 = ''] = service(s, { slug: 'api', history })
    await s.engine.recoverInterrupted()
    expect(s.docker.calls.filter((c) => c.startsWith('remove'))).toEqual([
      'remove shop-api-2 force v',
      'remove shop-api-1 force v',
    ])
    expect(row(s, d1)).toMatchObject({ container_id: null, status: 'removed' })
    expect(row(s, d2)).toMatchObject({ container_id: null, status: 'removed' })
    expect(readFileSync(runtimeLogFile(s.app, d1), 'utf8')).toContain('last words of shop-api-1')
    // the active one is left as it is
    expect(row(s, d3).status).toBe('active')
    expect(s.docker.byName('shop-api-3').running).toBe(true)

    // nothing left to tidy: the next start asks Docker for nothing about them
    s.docker.calls.length = 0
    await s.engine.recoverInterrupted()
    expect(s.docker.calls.filter((c) => /^(stop|update|remove) /.test(c))).toEqual([])
  })
})
