import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type PortMapping, type ServiceSpec } from '@space-station/shared'
import type { FastifyBaseLogger } from 'fastify'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { startPanel } from '#/bootstrap.ts'
import { loadConfig } from '#/config.ts'
import { builtImageRepo, EDGE_NETWORK, INTERNAL_NETWORK } from '#/core/naming.ts'
import { storeSpec } from '#/core/specs.ts'
import { listAudit } from '#/db/audit.ts'
import { listBackups, migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import type { DockerConnection } from '#/docker/client.ts'
import {
  CLEANUP_EVERY_MS,
  FIRST_CLEANUP_DELAY_MS,
  PULLED_UNUSED_MS,
  runAutomaticCleanup,
  single,
  startCleanupSchedule,
} from '#/engine/cleanup.ts'
import { ServicesBusyError } from '#/engine/engine.ts'
import { beginImageWork } from '#/engine/image-tracking.ts'
import { fixedHostReader } from '#/metrics/host.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// Settings and System page server parts: tool versions (fake CLIs on PATH), database backups (temp dirs, a real
// panel start with Docker pointed at a socket that doesn't exist), the Caddy log, services left on an old LAN IP and
// the label-scoped cleanup and the cleanup pass (engine/cleanup.ts: pulled images, orphan networks, the button's two
// options), against a fake Docker that applies label filters like the real one. No Docker: nothing here may remove
// an object of the machine's own Docker.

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
} as unknown as FastifyBaseLogger

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

const dir = mkdtempSync(join(tmpdir(), 'panel-web-settings-system-'))
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet)
const db = new Db(join(dir, 'space-station.db'))
const box = new SecretBox(randomBytes(32))
const holder = new DockerHolder()
const INSTANCE = 'wss-test'
const app = {
  cfg: {
    dataDir: dir,
    port: 3000,
    caddyContainer: 'space-station-caddy',
    dockerHost: 'unix:///tmp/web-settings-system-test.sock',
    allowedHosts: [],
    caddyHttpPort: 80,
    caddyHttpsPort: 443,
  },
  log: quiet,
  db,
  box,
  bus: { change() {} },
  settings: new Settings(db),
  docker: holder,
  allowedHosts: new Set<string>(),
  instanceId: INSTANCE,
  caddy: { apply: vi.fn(async () => {}) },
  version: '0.0.0-test',
  startedAt: Date.now(),
} as unknown as App
const caller = (a: App) =>
  appRouter.createCaller({
    app: a,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  })
const api = caller(app)

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

// ── a fake Docker ────────────────────────────────────────────────────────────

type Labels = Record<string, string>
interface FakeImage {
  Id: string
  RepoTags: string[]
  Size: number
  /** Seconds, as Docker reports it. */
  Created: number
  Labels: Labels
}
interface FakeContainer {
  Id: string
  Names: string[]
  State: string
  Created: number
  Labels: Labels
  /** The image it was created from (`ancestor` filter). */
  ImageID?: string
  /** The networks it is on, stopped or not (`network` filter). */
  Networks?: string[]
  PortBindings?: Record<string, { HostIp: string; HostPort: string }[]>
  logs?: Buffer
}
interface FakeNetwork {
  Id: string
  Name: string
  /** ISO time, as Docker reports it. */
  Created: string
  Labels: Labels
  /** Running containers on it, as inspect lists them. */
  Containers?: Record<string, object>
}
interface FakeState {
  images: FakeImage[]
  containers: FakeContainer[]
  networks?: FakeNetwork[]
  inUse?: Set<string>
  /** Docker's build cache records (`/system/df`). */
  buildCache?: { Size: number; InUse: boolean; Shared: boolean }[]
  /** What a build cache prune answers it reclaimed. */
  reclaim?: number
  /** Runs once, right after the next listImages answered: something changes between a listing and a removal. */
  afterListImages?: () => void
  /** Runs once, right after the next look for an image's containers (`ancestor`): the last check before a removal. */
  afterAncestor?: () => void
  /** Runs once, right after the next image inspect answered: the check right before a built image's removal. */
  afterInspectImage?: () => void
}

const notFound = () => Object.assign(new Error('no such object'), { statusCode: 404 })
const conflict = () => Object.assign(new Error('image is being used by a container'), { statusCode: 409 })

/** Docker's label filter: every `key=value` (or bare `key`) must match. */
function matches(labels: Labels | null | undefined, filters?: { label?: string[] }): boolean {
  return (filters?.label ?? []).every((f) => {
    const i = f.indexOf('=')
    return i < 0 ? labels?.[f] !== undefined : labels?.[f.slice(0, i)] === f.slice(i + 1)
  })
}

interface Filters {
  label?: string[]
  dangling?: string[]
  network?: string[]
  ancestor?: string[]
}

function fakeDocker(state: FakeState) {
  const calls: string[] = []
  const findImage = (ref: string) => state.images.find((i) => i.Id === ref || i.RepoTags.includes(ref))
  const findContainer = (ref: string) =>
    state.containers.find((c) => c.Id === ref || c.Names.includes(`/${ref}`))
  const findNetwork = (ref: string) => state.networks?.find((n) => n.Id === ref || n.Name === ref)
  const docker = {
    calls,
    listImages: async (opts: { filters?: Filters } = {}) => {
      calls.push(`listImages ${JSON.stringify(opts.filters ?? {})}`)
      const listed = state.images
        .filter((i) => matches(i.Labels, opts.filters))
        // Docker's dangling filter: images without a tag
        .filter((i) => opts.filters?.dangling?.[0] !== 'true' || i.RepoTags.length === 0)
        .map((i) => ({ ...i, RepoTags: i.RepoTags.length ? [...i.RepoTags] : ['<none>:<none>'] }))
      const after = state.afterListImages
      state.afterListImages = undefined
      after?.()
      return listed
    },
    listContainers: async (opts: { all?: boolean; filters?: Filters } = {}) => {
      calls.push(`listContainers ${JSON.stringify(opts.filters ?? {})}`)
      const f = opts.filters
      if (f?.ancestor) {
        const after = state.afterAncestor
        state.afterAncestor = undefined
        after?.()
      }
      return state.containers
        .filter((c) => matches(c.Labels, f))
        .filter((c) => !f?.network || f.network.some((n) => c.Networks?.includes(n)))
        .filter((c) => !f?.ancestor || f.ancestor.some((a) => c.ImageID === a))
        .map((c) => ({ ImageID: '', ...c }))
    },
    listNetworks: async (opts: { filters?: Filters } = {}) => {
      calls.push(`listNetworks ${JSON.stringify(opts.filters ?? {})}`)
      return (state.networks ?? []).filter((n) => matches(n.Labels, opts.filters)).map((n) => ({ ...n }))
    },
    getNetwork: (ref: string) => ({
      inspect: async () => {
        const n = findNetwork(ref)
        if (!n) throw notFound()
        return { ...n, Containers: n.Containers ?? {} }
      },
      remove: async () => {
        calls.push(`network.remove ${ref}`)
        const n = findNetwork(ref)
        if (!n || !state.networks) throw notFound()
        if (state.inUse?.has(n.Id)) throw conflict()
        state.networks.splice(state.networks.indexOf(n), 1)
      },
    }),
    modem: {
      // requests dockerode has no method for, or drops the options of (the build cache prune, and its size, recorded
      // as 'df'): the path tells what was asked
      dial: (
        opts: { path: string; method: string; options?: object },
        cb: (err: Error | null, data?: unknown) => void,
      ) => {
        if (opts.path.startsWith('/system/df')) {
          calls.push('df')
          // without the type Docker would size every image, container and volume of the host too
          expect(opts.options).toEqual({ type: 'build-cache' })
          queueMicrotask(() => cb(null, { BuildCache: state.buildCache ?? [] }))
          return
        }
        calls.push(`dial ${opts.method} ${opts.path} ${JSON.stringify(opts.options ?? {})}`)
        queueMicrotask(() => cb(null, { SpaceReclaimed: state.reclaim ?? 0 }))
      },
    },
    getImage: (ref: string) => ({
      inspect: async () => {
        const img = findImage(ref)
        if (!img) throw notFound()
        const answer = { Id: img.Id, RepoTags: [...img.RepoTags], Config: { Labels: img.Labels } }
        const after = state.afterInspectImage
        state.afterInspectImage = undefined
        after?.()
        return answer
      },
      remove: async (opts?: object) => {
        calls.push(`image.remove ${ref} ${JSON.stringify(opts ?? {})}`)
        const img = findImage(ref)
        if (!img) throw notFound()
        if (state.inUse?.has(img.Id)) throw conflict()
        // by id, Docker removes an image with one tag at most (more need force)
        if (ref === img.Id && img.RepoTags.length > 1) throw conflict()
        img.RepoTags = ref === img.Id ? [] : img.RepoTags.filter((t) => t !== ref)
        if (img.RepoTags.length === 0) state.images.splice(state.images.indexOf(img), 1)
      },
    }),
    getContainer: (ref: string) => ({
      inspect: async () => {
        const c = findContainer(ref)
        if (!c) throw notFound()
        return {
          Id: c.Id,
          Config: { Labels: c.Labels, Tty: false },
          State: { Running: c.State === 'running', Restarting: false, Paused: false },
          HostConfig: { PortBindings: c.PortBindings ?? {} },
        }
      },
      remove: async (opts?: object) => {
        calls.push(`container.remove ${ref} ${JSON.stringify(opts ?? {})}`)
        const c = findContainer(ref)
        if (!c) throw notFound()
        state.containers.splice(state.containers.indexOf(c), 1)
      },
      logs: async () => {
        calls.push(`container.logs ${ref}`)
        return findContainer(ref)?.logs ?? Buffer.alloc(0)
      },
    }),
    // what the cleanup must never call: Docker's image, container, volume and network prune endpoints remove whatever
    // is unused, the user's objects too. The build cache prune goes through modem.dial (its path is recorded), and
    // only the button's ticked option may ask for it
    pruneImages: async () => calls.push('pruneImages'),
    pruneContainers: async () => calls.push('pruneContainers'),
    pruneVolumes: async () => calls.push('pruneVolumes'),
    pruneNetworks: async () => calls.push('pruneNetworks'),
    pruneBuilder: async () => calls.push('pruneBuilder'),
  }
  return docker
}

function connect(docker: ReturnType<typeof fakeDocker>): void {
  holder.conn = { docker, endpoint: 'fake', apiVersion: '1.52', daemon: {} } as unknown as DockerConnection
  holder.error = null
}

function disconnect(): void {
  holder.conn = null
  holder.error = 'Cannot connect to the Docker daemon'
}

const ours = (role: string, extra: Labels = {}): Labels => ({
  'space-station.managed': 'true',
  'space-station.instance': INSTANCE,
  'space-station.role': role,
  ...extra,
})
const oldSeconds = () => Math.floor(Date.now() / 1000) - 3600
const nowSeconds = () => Math.floor(Date.now() / 1000)

// ── database fixtures ────────────────────────────────────────────────────────

let seq = 0
const newRowId = (prefix: string) => `${prefix}-${++seq}`

function project(slug: string): string {
  const id = newRowId('p')
  db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :s, :s, 1, 1)', {
    id,
    s: slug,
  })
  return id
}

function service(
  projectId: string,
  slug: string,
  spec: ServiceSpec,
  desired: 'running' | 'stopped' = 'running',
) {
  const id = newRowId('s')
  // created_at in insertion order: services are listed by it
  db.run(
    `INSERT INTO services (id, project_id, slug, name, desired_state, spec, created_at, updated_at)
     VALUES (:id, :p, :slug, :slug, :d, :spec, :t, :t)`,
    { id, p: projectId, slug, d: desired, spec: storeSpec(box, spec), t: ++seq },
  )
  return id
}

function deployment(
  serviceId: string,
  spec: ServiceSpec,
  cols: {
    status: string
    container?: string | null
    imageRef?: string | null
    imageId?: string | null
    active?: boolean
    /** An image pulled by reference has one; a local image (or a GitHub build) has none. */
    repoDigest?: string | null
    rollbackOf?: string | null
    /** The commit of a GitHub build. */
    gitSha?: string | null
  },
): string {
  const id = newRowId('d')
  db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, image_ref, image_id, repo_digest, git_sha, container_id, container_name, rollback_of, created_at)
     VALUES (:id, :s, :seq, :st, :trigger, :spec, :ref, :img, :digest, :sha, :c, :cn, :rb, 1)`,
    {
      id,
      s: serviceId,
      seq: ++seq,
      st: cols.status,
      trigger: cols.rollbackOf ? 'rollback' : 'apply',
      spec: storeSpec(box, spec),
      ref: cols.imageRef ?? null,
      img: cols.imageId ?? null,
      digest: cols.repoDigest ?? null,
      sha: cols.gitSha ?? null,
      c: cols.container ?? null,
      cn: cols.container ? `ctr-${cols.container}` : null,
      rb: cols.rollbackOf ?? null,
    },
  )
  if (cols.active)
    db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: id, s: serviceId })
  return id
}

function clearRows(): void {
  db.run('DELETE FROM tracked_images')
  db.run('DELETE FROM network_recreates')
  db.run('DELETE FROM networks')
  db.run('DELETE FROM deployments')
  db.run('DELETE FROM services')
  db.run('DELETE FROM projects')
  db.run('DELETE FROM dns_credentials')
}

const imageSpec = (ports: PortMapping[] = []): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'postgres:17' }),
  ports,
})
const hostPort = (port: number, hostIp = '', containerPort = port): PortMapping => ({
  containerPort,
  protocol: 'tcp',
  hostPort: port,
  hostIp,
})

// ── tool versions ────────────────────────────────────────────────────────────

describe('tool versions', () => {
  it('reads the docker CLI without the daemon, through Space station endpoint, and retries a failed check', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'panel-wss-bin-'))
    cleanup.push(() => rmSync(bin, { recursive: true, force: true }))
    // like the real CLI: `docker version` prints the client version but exits 1 while the daemon is down
    writeFileSync(
      join(bin, 'docker'),
      `#!/bin/sh
d=$(dirname "$0")
printf '%s' "$DOCKER_HOST" > "$d/host-$1"
[ -f "$d/broken" ] && { echo 'docker: broken' >&2; exit 1; }
case "$1" in
  version) echo '29.1.2'; echo 'Cannot connect to the Docker daemon' >&2; exit 1 ;;
  --version) echo 'Docker version 29.1.2, build 0123abc' ;;
  compose) echo 'v2.40.3' ;;
  buildx) echo 'github.com/docker/buildx v0.30.1 0123456789abcdef' ;;
  *) exit 1 ;;
esac
`,
    )
    writeFileSync(join(bin, 'git'), "#!/bin/sh\necho 'git version 2.47.1'\n")
    chmodSync(join(bin, 'docker'), 0o755)
    chmodSync(join(bin, 'git'), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    cleanup.push(() => {
      process.env.PATH = path
    })
    disconnect()

    // a check that fails (here: the CLI itself) is not remembered
    writeFileSync(join(bin, 'broken'), '')
    let info = await api.system.info()
    expect(info.tools).toEqual({ dockerCli: null, compose: null, buildx: null, git: '2.47.1' })
    expect(info.dockerError).toBe('Cannot connect to the Docker daemon')

    rmSync(join(bin, 'broken'))
    info = await api.system.info()
    expect(info.tools).toEqual({ dockerCli: '29.1.2', compose: '2.40.3', buildx: '0.30.1', git: '2.47.1' })
    // the CLI is asked for its own version, and talks to the panel's Docker endpoint as builds do
    expect(readFileSync(join(bin, 'host---version'), 'utf8')).toBe(app.cfg.dockerHost)
    expect(readFileSync(join(bin, 'host-buildx'), 'utf8')).toBe(app.cfg.dockerHost)

    // a version found is kept
    writeFileSync(join(bin, 'broken'), '')
    info = await api.system.info()
    expect(info.tools.dockerCli).toBe('29.1.2')
  })
})

// ── database backups ─────────────────────────────────────────────────────────

describe('database backups', () => {
  it('lists the nightly and pre-migration copies, newest first, and nothing else', () => {
    const backups = mkdtempSync(join(tmpdir(), 'panel-wss-backups-'))
    cleanup.push(() => rmSync(backups, { recursive: true, force: true }))
    const file = (name: string, at: number, bytes = 10) => {
      writeFileSync(join(backups, name), Buffer.alloc(bytes))
      utimesSync(join(backups, name), at / 1000, at / 1000)
    }
    file('space-station-2026-12-03.db', Date.UTC(2026, 11, 3), 30)
    file('space-station-2026-12-04.db', Date.UTC(2026, 11, 4), 40)
    file('pre-migrate-2026-12-01T10-00-00-000Z.db', Date.UTC(2026, 11, 1), 20)
    file('notes.txt', Date.UTC(2026, 11, 5))
    mkdirSync(join(backups, 'space-station-2026-12-05.db'))

    expect(listBackups(backups)).toEqual([
      { name: 'space-station-2026-12-04.db', kind: 'nightly', size: 40, at: Date.UTC(2026, 11, 4) },
      { name: 'space-station-2026-12-03.db', kind: 'nightly', size: 30, at: Date.UTC(2026, 11, 3) },
      {
        name: 'pre-migrate-2026-12-01T10-00-00-000Z.db',
        kind: 'pre-migrate',
        size: 20,
        at: Date.UTC(2026, 11, 1),
      },
    ])
    expect(listBackups(join(backups, 'missing'))).toEqual([])
  })

  it('records why the daily copy failed, shows it, and clears it once a copy succeeds', async () => {
    const data = mkdtempSync(join(tmpdir(), 'panel-wss-start-'))
    cleanup.push(() => rmSync(data, { recursive: true, force: true }))
    const start = () =>
      startPanel(
        {
          ...loadConfig({
            SPACE_STATION_DATA_DIR: data,
            SPACE_STATION_HOST: '127.0.0.1',
            SPACE_STATION_PORT: '0',
            NODE_ENV: 'test',
            SPACE_STATION_LOG_LEVEL: 'silent',
            SPACE_STATION_DOCKER_HOST: `unix://${join(data, 'no-docker.sock')}`,
          }),
          port: 0,
        },
        { retryDocker: false, hostReader: fixedHostReader() },
      )
    // a file where the backup folder goes: the copy cannot be written
    writeFileSync(join(data, 'backups'), '')
    let panel = await start()
    try {
      expect(panel.app.settings.get('lastBackupError')).toMatch(/\S/)
      const shown = await caller(panel.app).system.backups()
      expect(shown.lastBackupError).toBe(panel.app.settings.get('lastBackupError'))
      expect(shown.lastBackupAt).toBeNull()
      expect(shown.files).toEqual([])
    } finally {
      await panel.close()
    }

    rmSync(join(data, 'backups'))
    panel = await start()
    try {
      expect(panel.app.settings.get('lastBackupError')).toBeNull()
      const shown = await caller(panel.app).system.backups()
      expect(shown.lastBackupError).toBeNull()
      expect(shown.lastBackupAt).toBeGreaterThan(Date.now() - 60_000)
      expect(shown.files.map((f) => f.kind)).toEqual(['nightly'])
      expect(shown.keep).toBe(7)
    } finally {
      await panel.close()
    }
  })
})

// ── Caddy log ────────────────────────────────────────────────────────────────

/** One frame of Docker's multiplexed log stream (stdout 1, stderr 2), with its timestamp. */
function frame(stream: 1 | 2, text: string): Buffer {
  const body = Buffer.from(`2026-12-05T10:00:00.000000000Z ${text}\n`)
  const head = Buffer.alloc(8)
  head[0] = stream
  head.writeUInt32BE(body.length, 4)
  return Buffer.concat([head, body])
}

describe('Caddy log', () => {
  afterEach(() => {
    clearRows()
    disconnect()
  })

  it("shows the managed Caddy's log with the DNS keys masked", async () => {
    const token = 'cf-token-0123456789abcdef'
    db.run(
      `INSERT INTO dns_credentials (id, provider, label, token, created_at, updated_at)
       VALUES ('k1', 'cloudflare', 'main', :t, 1, 1)`,
      { t: box.seal(token) },
    )
    const docker = fakeDocker({
      images: [],
      containers: [
        {
          Id: 'caddy-id',
          Names: ['/space-station-caddy'],
          State: 'running',
          Created: oldSeconds(),
          Labels: ours('caddy'),
          logs: Buffer.concat([
            frame(2, '{"level":"info","msg":"serving initial configuration"}'),
            frame(2, `{"level":"error","msg":"dns: request with token ${token} failed"}`),
          ]),
        },
      ],
    })
    connect(docker)
    const r = await api.domains.caddyLog({ tail: 100 })
    expect(r.note).toBeNull()
    expect(r.lines.map((l) => l.s)).toEqual(['err', 'err'])
    expect(r.lines[0]?.m).toContain('serving initial configuration')
    expect(r.lines[1]?.m).not.toContain(token)
    expect(r.lines[1]?.m).toContain('request with token')
  })

  it('reads no log of a container this install did not create, and says when there is none', async () => {
    const docker = fakeDocker({
      images: [],
      containers: [
        {
          Id: 'someone-else',
          Names: ['/space-station-caddy'],
          State: 'running',
          Created: oldSeconds(),
          Labels: {
            'space-station.managed': 'true',
            'space-station.instance': 'another-install',
            'space-station.role': 'caddy',
          },
          logs: frame(1, 'not ours'),
        },
      ],
    })
    connect(docker)
    const r = await api.domains.caddyLog({ tail: 100 })
    expect(r.lines).toEqual([])
    expect(r.note).toMatch(/not created by this Space station/)
    expect(docker.calls.filter((c) => c.startsWith('container.logs'))).toEqual([])

    connect(fakeDocker({ images: [], containers: [] }))
    expect(await api.domains.caddyLog({ tail: 100 })).toEqual({
      lines: [],
      note: 'The proxy has no container yet',
    })
  })
})

// ── services left on an old LAN IP ───────────────────────────────────────────

describe('host ports after a LAN IP change', () => {
  beforeEach(() => {
    app.settings.set('serverLanIp', '192.168.1.10')
  })
  afterEach(() => {
    clearRows()
    disconnect()
    app.settings.set('serverLanIp', '')
  })

  /** A deployed service whose container publishes `bound` on `at`. */
  function deployed(
    projectId: string,
    slug: string,
    ports: PortMapping[],
    at: string,
    opts: { desired?: 'running' | 'stopped'; labels?: Labels; mode?: 'host' } = {},
  ) {
    const spec = imageSpec(ports)
    if (opts.mode) spec.networking = { ...spec.networking, mode: opts.mode }
    const id = service(projectId, slug, spec, opts.desired)
    const container = `c-${slug}`
    deployment(id, spec, { status: 'active', container, active: true })
    return {
      id,
      container: {
        Id: container,
        Names: [`/ctr-${container}`],
        State: opts.desired === 'stopped' ? 'exited' : 'running',
        Created: oldSeconds(),
        Labels: opts.labels ?? ours('service'),
        // as Docker keeps them: the bindings of one container port in one list
        PortBindings: Object.fromEntries(
          [...new Set(ports.map((p) => p.containerPort))].map((port) => [
            `${port}/tcp`,
            ports
              .filter((p) => p.containerPort === port)
              .map((p) => ({ HostIp: p.hostIp || at, HostPort: String(p.hostPort) })),
          ]),
        ),
      } satisfies FakeContainer,
    }
  }

  it('lists the services whose default-address host ports are still on the old address', async () => {
    const p = project('shop')
    const db1 = deployed(p, 'db', [hostPort(5432)], '192.168.1.10')
    const pinned = deployed(p, 'pinned', [hostPort(6379, '10.0.0.5')], '10.0.0.5')
    const stopped = deployed(p, 'stopped', [hostPort(3306)], '192.168.1.10', { desired: 'stopped' })
    const foreign = deployed(p, 'foreign', [hostPort(8080)], '192.168.1.10', { labels: { app: 'x' } })
    const docker = fakeDocker({
      images: [],
      containers: [db1.container, pinned.container, stopped.container, foreign.container],
    })
    connect(docker)

    // nothing changed: nothing to report, nothing inspected
    const same = await api.settings.update({ serverLanIp: '192.168.1.10' })
    expect(same.rebind).toEqual([])
    expect(await api.settings.staleHostPorts()).toEqual([])

    const r = await api.settings.update({ serverLanIp: '192.168.1.20' })
    expect(r.rebind).toEqual([
      {
        id: db1.id,
        name: 'db',
        slug: 'db',
        projectSlug: 'shop',
        running: true,
        boundTo: ['192.168.1.10'],
      },
      {
        id: stopped.id,
        name: 'stopped',
        slug: 'stopped',
        projectSlug: 'shop',
        running: false,
        boundTo: ['192.168.1.10'],
      },
    ])
    expect(await api.settings.staleHostPorts()).toEqual(r.rebind)
    // the panel inspects, never changes, the containers: the admin redeploys
    expect(docker.calls.filter((c) => c.startsWith('container.remove'))).toEqual([])
  })

  it('lists services still on every interface once a LAN IP is set, and none after their redeploy', async () => {
    app.settings.set('serverLanIp', '')
    const p = project('shop')
    const web = deployed(p, 'web', [hostPort(8080)], '')
    const hostNet = deployed(p, 'hostnet', [hostPort(9000)], '', { mode: 'host' })
    const docker = fakeDocker({ images: [], containers: [web.container, hostNet.container] })
    connect(docker)

    const r = await api.settings.update({ serverLanIp: '192.168.1.20' })
    expect(r.rebind.map((s) => [s.slug, s.boundTo])).toEqual([['web', ['']]])

    // as after a redeploy: a new container on the address set now
    web.container.PortBindings = { '8080/tcp': [{ HostIp: '192.168.1.20', HostPort: '8080' }] }
    expect(await api.settings.staleHostPorts()).toEqual([])

    disconnect()
    expect(await api.settings.staleHostPorts()).toEqual([])
  })

  it('counts only the host ports of a container port that are on the default address', async () => {
    const p = project('shop')
    // 5432 on the LAN IP, and on loopback for a tunnel: only the first follows the setting
    const both = deployed(
      p,
      'db',
      [hostPort(15432, '', 5432), hostPort(25432, '127.0.0.1', 5432)],
      '192.168.1.20',
    )
    const loopback = deployed(p, 'cache', [hostPort(16379, '', 6379), hostPort(26379, '127.0.0.1', 6379)], '')
    connect(fakeDocker({ images: [], containers: [both.container, loopback.container] }))
    app.settings.set('serverLanIp', '192.168.1.20')
    // the db binds its LAN port on the address set now; the cache's LAN port went to every interface before
    expect((await api.settings.staleHostPorts()).map((s) => [s.slug, s.boundTo])).toEqual([['cache', ['']]])
  })

  it('leaves out the binding of a mapping with its own address on the same host port', async () => {
    const p = project('shop')
    // 15432 on the LAN IP and on loopback: the loopback binding is the second mapping's, not a stale one
    const db = deployed(
      p,
      'db',
      [hostPort(15432, '', 5432), hostPort(15432, '127.0.0.1', 5432)],
      '192.168.1.20',
    )
    connect(fakeDocker({ images: [], containers: [db.container] }))
    app.settings.set('serverLanIp', '192.168.1.20')
    expect(await api.settings.staleHostPorts()).toEqual([])
    // the LAN IP moves on: only the binding of the mapping that follows it is stale
    app.settings.set('serverLanIp', '192.168.1.30')
    expect((await api.settings.staleHostPorts()).map((s) => [s.slug, s.boundTo])).toEqual([
      ['db', ['192.168.1.20']],
    ])
  })
})

// ── label-scoped cleanup ─────────────────────────────────────────────────────

describe('cleanup of built images and helpers', () => {
  afterEach(() => {
    clearRows()
    disconnect()
  })

  const repo = builtImageRepo('shop', 'web')

  function setup() {
    // one time for all old objects: they are listed oldest first, ties in their own order
    const old = oldSeconds()
    const p = project('shop')
    const spec = imageSpec()
    const web = service(p, 'web', spec)
    const api2 = service(p, 'api', spec)
    deployment(web, spec, {
      status: 'superseded',
      container: 'c-kept',
      imageRef: `${repo}:1-aaaaaaa`,
      imageId: 'sha256:kept',
    })
    deployment(web, spec, {
      status: 'active',
      container: 'c-active',
      imageRef: `${repo}:2-bbbbbbb`,
      imageId: 'sha256:active',
      active: true,
    })
    // built, then the deploy failed before a container existed: nothing removes its image
    deployment(web, spec, {
      status: 'failed',
      imageRef: `${repo}:3-ccccccc`,
      imageId: 'sha256:failed',
      gitSha: 'ccccccc',
    })
    // a build of api is running: one of its images may be about to be reused
    deployment(api2, spec, { status: 'building' })

    const image = (id: string, tags: string[], labels: Labels, created = old): FakeImage => ({
      Id: id,
      RepoTags: tags,
      Size: 100_000_000,
      Created: created,
      Labels: labels,
    })
    const built = (serviceId: string) => ours('image', { 'space-station.service-id': serviceId })
    const state: FakeState & { inUse: Set<string> } = {
      images: [
        image('sha256:kept', [`${repo}:1-aaaaaaa`], built(web)),
        image('sha256:active', [`${repo}:2-bbbbbbb`], built(web)),
        image('sha256:failed', [`${repo}:3-ccccccc`], built(web)),
        image('sha256:orphan', [`${builtImageRepo('shop', 'gone')}:1-ddddddd`], built('deleted-service')),
        image('sha256:dangling', [], built(web)),
        image('sha256:usertag', [`${repo}:4-eeeeeee`, 'mything:latest'], built(web)),
        image('sha256:young', [`${repo}:5-fffffff`], built(web), nowSeconds()),
        image('sha256:busy', [`${builtImageRepo('shop', 'api')}:1-9999999`], built(api2)),
        image('sha256:other-install', [`${repo}:9-0000000`], {
          ...built(web),
          'space-station.instance': 'another-install',
        }),
        image('sha256:caddy', ['space-station/caddy-dns:1'], ours('caddy')),
        image('sha256:pulled', ['postgres:17'], {}),
      ],
      containers: [
        { Id: 'probe-old', Names: ['/eager_probe'], State: 'exited', Created: old, Labels: ours('probe') },
        {
          Id: 'helper-old',
          Names: ['/sleepy_helper'],
          State: 'created',
          Created: old,
          Labels: ours('probe', { 'space-station.volume': 'shop_data' }),
        },
        {
          Id: 'probe-running',
          Names: ['/busy_probe'],
          State: 'running',
          Created: old,
          Labels: ours('probe'),
        },
        {
          Id: 'probe-young',
          Names: ['/new_probe'],
          State: 'exited',
          Created: nowSeconds(),
          Labels: ours('probe'),
        },
        {
          Id: 'service-stopped',
          Names: ['/shop-web-1'],
          State: 'exited',
          Created: old,
          Labels: ours('service'),
        },
        { Id: 'users-own', Names: ['/mine'], State: 'exited', Created: old, Labels: {} },
      ] as FakeContainer[],
      inUse: new Set<string>(),
    }
    const docker = fakeDocker(state)
    connect(docker)
    return { web, state, docker }
  }

  it('lists only this install’s unused built images and stopped helpers', async () => {
    setup()
    const preview = await api.system.cleanupPreview()
    expect(preview.images.map((i) => i.id).sort()).toEqual([
      'sha256:dangling',
      'sha256:failed',
      'sha256:orphan',
    ])
    expect(preview.images.every((i) => i.source === 'built')).toBe(true)
    expect(preview.images.find((i) => i.id === 'sha256:orphan')?.service).toBeNull()
    expect(preview.images.find((i) => i.id === 'sha256:failed')?.service).toBe('shop/web')
    expect(preview.images.find((i) => i.id === 'sha256:dangling')?.tags).toEqual([])
    expect(preview.size).toBe(300_000_000)
    expect(preview.containers.map((c) => c.id).sort()).toEqual(['helper-old', 'probe-old'])
    expect(preview.containers.find((c) => c.id === 'helper-old')?.volume).toBe('shop_data')
  })

  it('removes what is still a leftover, without force or prune, and audits it', async () => {
    const { docker, state } = setup()
    const r = await api.system.cleanupRun({})
    expect(r).toMatchObject({ images: 3, containers: 2, freed: 300_000_000, kept: [] })
    expect(state.images.map((i) => i.Id).sort()).toEqual([
      'sha256:active',
      'sha256:busy',
      'sha256:caddy',
      'sha256:kept',
      'sha256:other-install',
      'sha256:pulled',
      'sha256:usertag',
      'sha256:young',
    ])
    expect(state.containers.map((c) => c.Id).sort()).toEqual([
      'probe-running',
      'probe-young',
      'service-stopped',
      'users-own',
    ])
    // images go by tag (by id only when untagged), never forced; Docker's prune endpoints are never used
    expect(docker.calls.filter((c) => c.startsWith('image.remove'))).toEqual([
      `image.remove ${repo}:3-ccccccc {}`,
      `image.remove ${builtImageRepo('shop', 'gone')}:1-ddddddd {}`,
      'image.remove sha256:dangling {}',
    ])
    expect(docker.calls).toContain('container.remove probe-old {"v":false}')
    // a download helper too: by itself, never forced
    expect(docker.calls).toContain('container.remove helper-old {"v":false}')
    expect(docker.calls.filter((c) => c.includes('"force":true'))).toEqual([])
    expect(docker.calls.filter((c) => c.startsWith('prune') || c.startsWith('dial'))).toEqual([])
    const entry = listAudit(db, 1)[0]
    expect(entry?.action).toBe('system.cleanup')
    expect(entry?.detail).toContain('3 images')
  })

  it('keeps the previous version of a service, and waits for a cleanup already running', async () => {
    const { web, state } = setup()
    // the failed build was deployed once and superseded since: a rollback reuses it
    deployment(web, imageSpec(), {
      status: 'superseded',
      imageRef: `${repo}:3-ccccccc`,
      imageId: 'sha256:failed',
      gitSha: 'ccccccc',
    })
    expect((await api.system.cleanupPreview()).images.map((i) => i.id)).not.toContain('sha256:failed')
    let release = () => {}
    const running = single(app, () => new Promise<void>((r) => (release = r)))
    const busy = await api.system.cleanupRun({}).catch((e: unknown) => e)
    expect(busy).toMatchObject({ code: 'CONFLICT' })
    release()
    await running
    const r = await api.system.cleanupRun({})
    expect(r.images).toBe(2)
    expect(state.images.map((i) => i.Id)).toContain('sha256:failed')
  })

  it('keeps an image a deploy started to use meanwhile, or one Docker refuses to remove, silently', async () => {
    const { web, state } = setup()
    // a deploy of web starts right before the first removal: its images may be about to be reused
    state.afterInspectImage = () => deployment(web, imageSpec(), { status: 'queued' })
    state.inUse.add('sha256:orphan')
    const r = await api.system.cleanupRun({})
    expect(r).toMatchObject({ images: 0, kept: [] })
    expect(state.images.map((i) => i.Id)).toEqual(
      expect.arrayContaining(['sha256:failed', 'sha256:dangling', 'sha256:orphan']),
    )
  })
})

// ── the cleanup pass (engine/cleanup.ts) ─────────────────────────────────────

describe('the cleanup pass', () => {
  const DAY = 24 * 3_600_000
  let busy = new Set<string>()
  /** The services of each Engine.exclusive the pass asked for. */
  const held: string[][] = []
  /** While set, Engine.exclusive waits for it: a cleanup that takes its time. */
  let gate: Promise<void> | null = null
  let caddy: { activity: string | null; logKind: 'pull' | 'build' | null } = { activity: null, logKind: null }
  const changes: { kind: string }[] = []
  const capp = {
    ...app,
    bus: { change: (c: { kind: string }) => changes.push(c) },
    daemonCleanup: true,
    caddy: { apply: vi.fn(async () => {}), status: () => ({ ...caddy }) },
    engine: {
      // as Engine.exclusive: refused at once while one of the services is busy
      exclusive: async <T>(ids: readonly string[], fn: () => Promise<T>): Promise<T> => {
        const b = ids.filter((id) => busy.has(id))
        if (b.length) throw new ServicesBusyError(b)
        held.push([...ids].sort())
        if (gate) await gate
        return fn()
      },
    },
  } as unknown as App
  const capi = caller(capp)

  afterEach(() => {
    vi.useRealTimers()
    clearRows()
    disconnect()
    busy = new Set()
    held.length = 0
    gate = null
    caddy = { activity: null, logKind: null }
    changes.length = 0
    app.settings.set('lastCleanup', null)
  })

  const image = (id: string, tags: string[], labels: Labels = {}, size = 50_000_000): FakeImage => ({
    Id: id,
    RepoTags: tags,
    Size: size,
    Created: oldSeconds(),
    Labels: labels,
  })
  /** A tracked_images row, unused for eight days unless said otherwise. */
  function track(
    id: string,
    ref: string,
    kind: 'pulled' | 'backfill' = 'pulled',
    unusedSince?: number | null,
  ) {
    db.run(
      `INSERT INTO tracked_images (image_id, ref, kind, first_seen_at, unused_since)
       VALUES (:id, :ref, :kind, 1, :u)`,
      { id, ref, kind, u: unusedSince === undefined ? Date.now() - 8 * DAY : unusedSince },
    )
  }
  const row = (id: string) =>
    db.get<{ kind: string; unused_since: number | null }>(
      'SELECT * FROM tracked_images WHERE image_id = :id',
      {
        id,
      },
    )
  const ids = (state: FakeState) => state.images.map((i) => i.Id).sort()
  const removes = (docker: ReturnType<typeof fakeDocker>) =>
    docker.calls.filter((c) => c.startsWith('image.remove') || c.startsWith('network.remove'))
  const digest = (n: string) => `postgres@sha256:${n}`

  /** Project shop with service web, deployed from postgres images over time. */
  function shop() {
    const p = project('shop')
    const spec = imageSpec()
    const web = service(p, 'web', spec)
    return { p, spec, web }
  }

  it('removes a pulled image nothing has used for over a week, by the tag it pulled, and audits it', async () => {
    const { spec, web } = shop()
    deployment(web, spec, {
      status: 'superseded',
      imageRef: 'postgres:15',
      imageId: 'sha256:old',
      repoDigest: digest('a'),
    })
    deployment(web, spec, {
      status: 'superseded',
      imageRef: 'postgres:16',
      imageId: 'sha256:prev',
      repoDigest: digest('b'),
    })
    deployment(web, spec, {
      status: 'active',
      container: 'c-active',
      imageRef: 'postgres:17',
      imageId: 'sha256:active',
      repoDigest: digest('c'),
      active: true,
    })
    track('sha256:old', 'postgres:15')
    track('sha256:prev', 'postgres:16')
    track('sha256:active', 'postgres:17')
    track('sha256:recent', 'redis:7', 'pulled', Date.now() - 3 * DAY)
    // pulled in the New service dialog, never deployed
    track('sha256:dialog', 'docker.io/library/nginx:alpine')
    const state: FakeState = {
      images: [
        image('sha256:old', ['postgres:15']),
        image('sha256:prev', ['postgres:16']),
        image('sha256:active', ['postgres:17']),
        image('sha256:recent', ['redis:7']),
        image('sha256:dialog', ['nginx:alpine']),
        // the user's own, or a local image a deploy fell back to: never tracked, never removed
        image('sha256:local', ['mine:dev']),
      ],
      containers: [
        {
          Id: 'c-active',
          Names: ['/shop-web-3'],
          State: 'running',
          Created: oldSeconds(),
          Labels: ours('service'),
          ImageID: 'sha256:active',
        },
      ],
    }
    const docker = fakeDocker(state)
    connect(docker)

    const r = await runAutomaticCleanup(capp)
    expect(r).toMatchObject({
      images: 2,
      freed: 100_000_000,
      removed: ['postgres:15', 'nginx:alpine'],
      kept: [],
    })
    // by the tag it was pulled by, never forced; the previous version (postgres:16) stays for a rollback
    expect(removes(docker)).toEqual(['image.remove postgres:15 {}', 'image.remove nginx:alpine {}'])
    expect(ids(state)).toEqual(['sha256:active', 'sha256:local', 'sha256:prev', 'sha256:recent'])
    // under the locks of the services that deployed it; the dialog's image has none
    expect(held).toEqual([[web], []])
    expect(row('sha256:old')).toBeUndefined()
    expect(row('sha256:active')?.unused_since).toBeNull()
    expect(row('sha256:prev')?.unused_since).toBeNull()
    expect(row('sha256:recent')?.unused_since).not.toBeNull()
    const entry = listAudit(db, 1)[0]
    expect(entry).toMatchObject({ actor: 'Space station', action: 'system.cleanup_auto' })
    expect(entry?.detail).toContain('2 images')
    expect(app.settings.get('lastCleanup')).toMatchObject({ removed: 2, freed: 100_000_000 })
    expect(changes).toContainEqual({ kind: 'cleanup' })
    // the automatic pass never empties the build cache, nor lists the host's untagged images
    expect(docker.calls.filter((c) => c.startsWith('dial') || c.startsWith('prune') || c === 'df')).toEqual(
      [],
    )
    expect(docker.calls).not.toContain('listImages {"dangling":["true"]}')
  })

  it('keeps the previous version across redeploys of the same image', async () => {
    const { spec, web } = shop()
    deployment(web, spec, { status: 'superseded', imageId: 'sha256:oldest', repoDigest: digest('z') })
    deployment(web, spec, { status: 'superseded', imageId: 'sha256:a', repoDigest: digest('a') })
    deployment(web, spec, { status: 'superseded', imageId: 'sha256:b', repoDigest: digest('b') })
    deployment(web, spec, { status: 'removed', imageId: 'sha256:b', repoDigest: digest('b') })
    deployment(web, spec, {
      status: 'active',
      container: 'c1',
      imageId: 'sha256:b',
      repoDigest: digest('b'),
      active: true,
    })
    for (const id of ['sha256:oldest', 'sha256:a', 'sha256:b']) track(id, `postgres:${id.slice(7)}`)
    const state: FakeState = {
      images: [
        image('sha256:oldest', ['postgres:oldest']),
        image('sha256:a', ['postgres:a']),
        image('sha256:b', ['postgres:b']),
      ],
      containers: [],
    }
    connect(fakeDocker(state))
    await runAutomaticCleanup(capp)
    // the newest version that differs from the active one is a, not the redeploys of b
    expect(ids(state)).toEqual(['sha256:a', 'sha256:b'])
  })

  it('keeps the image a queued rollback goes back to, and any image that could not be pulled again', async () => {
    const { spec, web } = shop()
    const target = deployment(web, spec, {
      status: 'superseded',
      imageId: 'sha256:target',
      repoDigest: digest('t'),
    })
    deployment(web, spec, { status: 'superseded', imageId: 'sha256:prev', repoDigest: digest('p') })
    deployment(web, spec, {
      status: 'active',
      container: 'c1',
      imageId: 'sha256:cur',
      repoDigest: digest('c'),
      active: true,
    })
    // the rollback has not resolved its image yet
    deployment(web, spec, { status: 'queued', rollbackOf: target })
    // a local image (no repo digest): gone, it could not be pulled again
    deployment(web, spec, { status: 'failed', imageId: 'sha256:local' })
    deployment(web, spec, { status: 'failed', imageId: 'sha256:gone', repoDigest: digest('g') })
    for (const id of ['sha256:target', 'sha256:prev', 'sha256:local', 'sha256:gone'])
      track(id, `pg:${id.slice(7)}`)
    const state: FakeState = {
      images: ['target', 'prev', 'local', 'gone'].map((n) => image(`sha256:${n}`, [`pg:${n}`])),
      containers: [],
    }
    connect(fakeDocker(state))
    await runAutomaticCleanup(capp)
    expect(ids(state)).toEqual(['sha256:local', 'sha256:prev', 'sha256:target'])
  })

  it('keeps an image tagged again between the listing and its removal', async () => {
    track('sha256:t', 'redis:7')
    const img = image('sha256:t', ['redis:7'])
    const state: FakeState = {
      images: [img],
      containers: [],
      afterListImages: () => img.RepoTags.push('mine:latest'),
    }
    const docker = fakeDocker(state)
    connect(docker)
    const r = await runAutomaticCleanup(capp)
    expect(r).toMatchObject({ images: 0, removed: [], kept: [] })
    expect(removes(docker)).toEqual([])
    expect(img.RepoTags).toEqual(['redis:7', 'mine:latest'])
  })

  it('leaves a tag that moved to another image right before the removal: it names that one now', async () => {
    track('sha256:t', 'redis:7')
    const old = image('sha256:t', ['redis:7'])
    const state: FakeState = { images: [old], containers: [] }
    // someone pulls redis:7 outside Space station while the cleanup checks the old image
    state.afterAncestor = () => {
      old.RepoTags = []
      state.images.unshift(image('sha256:newer', ['redis:7']))
    }
    const docker = fakeDocker(state)
    connect(docker)
    const r = await runAutomaticCleanup(capp)
    expect(r).toMatchObject({ images: 0, removed: [], kept: [] })
    expect(removes(docker)).toEqual([])
    expect(ids(state)).toEqual(['sha256:newer', 'sha256:t'])
  })

  it('keeps an image Docker refuses to remove, silently', async () => {
    track('sha256:t', 'redis:7')
    const state: FakeState = {
      images: [image('sha256:t', ['redis:7'])],
      containers: [],
      inUse: new Set(['sha256:t']),
    }
    const docker = fakeDocker(state)
    connect(docker)
    const before = listAudit(db, 1)[0]?.id
    const r = await runAutomaticCleanup(capp)
    expect(r).toMatchObject({ images: 0, removed: [], kept: [] })
    expect(removes(docker)).toEqual(['image.remove redis:7 {}'])
    expect(ids(state)).toEqual(['sha256:t'])
    // nothing removed: no audit entry, the run is still recorded
    expect(listAudit(db, 1)[0]?.id).toBe(before)
    expect(app.settings.get('lastCleanup')).toMatchObject({ removed: 0, freed: 0 })
  })

  it('leaves the image of a busy service for the next run', async () => {
    const { spec, web } = shop()
    deployment(web, spec, { status: 'failed', imageId: 'sha256:t', repoDigest: digest('t') })
    track('sha256:t', 'redis:7')
    const state: FakeState = { images: [image('sha256:t', ['redis:7'])], containers: [] }
    connect(fakeDocker(state))
    busy.add(web)
    expect(await runAutomaticCleanup(capp)).toMatchObject({ images: 0, kept: [] })
    expect(ids(state)).toEqual(['sha256:t'])
    busy = new Set()
    expect(await runAutomaticCleanup(capp)).toMatchObject({ images: 1 })
    expect(ids(state)).toEqual([])
  })

  it('removes nothing while a deploy source step or a dialog pull runs', async () => {
    track('sha256:t', 'redis:7')
    const state: FakeState = { images: [image('sha256:t', ['redis:7'])], containers: [] }
    connect(fakeDocker(state))
    const release = beginImageWork()
    try {
      expect(await runAutomaticCleanup(capp)).toMatchObject({ images: 0 })
      expect(ids(state)).toEqual(['sha256:t'])
    } finally {
      release()
    }
    expect(await runAutomaticCleanup(capp)).toMatchObject({ images: 1 })
  })

  it('counts a week from when it first saw the image unused, and starts again once it is used', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    track('sha256:t', 'redis:7', 'pulled', null)
    const state: FakeState = { images: [image('sha256:t', ['redis:7'])], containers: [] }
    connect(fakeDocker(state))
    await runAutomaticCleanup(capp)
    const since = row('sha256:t')?.unused_since
    expect(since).toBe(Date.now())
    // set once: a later run keeps it
    vi.setSystemTime(Date.now() + 3 * DAY)
    await runAutomaticCleanup(capp)
    expect(row('sha256:t')?.unused_since).toBe(since)
    // used meanwhile: the clock starts again
    state.containers.push({
      Id: 'x',
      Names: ['/x'],
      State: 'exited',
      Created: oldSeconds(),
      Labels: {},
      ImageID: 'sha256:t',
    })
    await runAutomaticCleanup(capp)
    expect(row('sha256:t')?.unused_since).toBeNull()
    state.containers.length = 0
    await runAutomaticCleanup(capp)
    const again = row('sha256:t')?.unused_since ?? 0
    vi.setSystemTime(again + PULLED_UNUSED_MS)
    await runAutomaticCleanup(capp)
    expect(ids(state)).toEqual(['sha256:t'])
    vi.setSystemTime(again + PULLED_UNUSED_MS + 60_000)
    await runAutomaticCleanup(capp)
    expect(ids(state)).toEqual([])
  })

  it('drops the row of an image Docker no longer has', async () => {
    track('sha256:gone', 'redis:7')
    connect(fakeDocker({ images: [], containers: [] }))
    await runAutomaticCleanup(capp)
    expect(row('sha256:gone')).toBeUndefined()
  })

  it("removes this install's orphan networks only, each checked again", async () => {
    project('shop')
    db.run(
      `INSERT INTO network_recreates (network, phase, old, new, containers, actor, started_at)
       VALUES ('s-moving', 'forward', '{}', '{}', '[]', 'admin', 1)`,
    )
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString()
    const net = (
      name: string,
      labels: Labels = ours('network', { 'space-station.network': name }),
      created = old,
    ) => ({
      Id: `id-${name}`,
      Name: name,
      Created: created,
      Labels: labels,
    })
    const state: FakeState = {
      images: [],
      containers: [
        {
          Id: 'stopped',
          Names: ['/stopped'],
          State: 'exited',
          Created: oldSeconds(),
          Labels: {},
          Networks: ['s-stopped'],
        },
      ],
      networks: [
        net('p-gone'),
        net('p-gone_names'),
        net('p-shop'),
        net('s-stopped'),
        net('s-moving'),
        net('s-moving_names'),
        net('p-young', undefined, new Date().toISOString()),
        net(EDGE_NETWORK),
        net(INTERNAL_NETWORK),
        net('p-users', { 'space-station.managed': 'true', 'space-station.role': 'network' }),
        net('s-other', ours('service')),
      ],
    }
    const docker = fakeDocker(state)
    connect(docker)
    const r = await runAutomaticCleanup(capp)
    expect(r).toMatchObject({ networks: 2, removed: ['p-gone', 'p-gone_names'] })
    expect(removes(docker)).toEqual(['network.remove p-gone', 'network.remove p-gone_names'])
    expect(changes).toContainEqual({ kind: 'networks' })

    // a deployment in flight may be about to create one: none is removed meanwhile
    state.networks?.push(net('p-later'))
    const { spec, web } = shop2()
    deployment(web, spec, { status: 'queued' })
    expect(await runAutomaticCleanup(capp)).toMatchObject({ networks: 0 })
    expect(state.networks?.map((n) => n.Name)).toContain('p-later')
  })

  function shop2() {
    const p = project('other')
    const spec = imageSpec()
    return { spec, web: service(p, 'web', spec) }
  }

  it('also removes unused built images and stopped helpers, keeping the previous version of a built service', async () => {
    const { spec, web } = shop()
    const repo = builtImageRepo('shop', 'web')
    deployment(web, spec, { status: 'superseded', imageRef: `${repo}:1-aaaaaaa`, imageId: 'sha256:b1' })
    deployment(web, spec, { status: 'superseded', imageRef: `${repo}:2-bbbbbbb`, imageId: 'sha256:b2' })
    deployment(web, spec, {
      status: 'active',
      container: 'c3',
      imageRef: `${repo}:3-ccccccc`,
      imageId: 'sha256:b3',
      active: true,
    })
    // built images carry a commit, not a repo digest: the "could not be pulled again" rule is for image sources
    db.run(`UPDATE deployments SET git_sha = 'abc' WHERE service_id = :s`, { s: web })
    const built = ours('image', { 'space-station.service-id': web })
    const state: FakeState = {
      images: [
        image('sha256:b1', [`${repo}:1-aaaaaaa`], built),
        image('sha256:b2', [`${repo}:2-bbbbbbb`], built),
        image('sha256:b3', [`${repo}:3-ccccccc`], built),
      ],
      containers: [
        {
          Id: 'probe-old',
          Names: ['/eager_probe'],
          State: 'exited',
          Created: oldSeconds(),
          Labels: ours('probe'),
        },
      ],
    }
    const docker = fakeDocker(state)
    connect(docker)
    expect(await runAutomaticCleanup(capp)).toMatchObject({ images: 1, containers: 1 })
    expect(ids(state)).toEqual(['sha256:b2', 'sha256:b3'])
    expect(docker.calls).toContain('container.remove probe-old {"v":false}')
  })

  it("audits a button run that found nothing to remove: it is the admin's action", async () => {
    connect(fakeDocker({ images: [], containers: [] }))
    const r = await capi.system.cleanupRun({})
    expect(r).toMatchObject({ removed: [], kept: [] })
    expect(listAudit(db, 1)[0]).toMatchObject({
      actor: 'admin',
      action: 'system.cleanup',
      detail: '0 images, 0 containers, 0 networks (0 B freed)',
    })
  })

  it('removes backfill images on the button only, never automatically', async () => {
    const { spec, web } = shop()
    deployment(web, spec, {
      status: 'failed',
      imageId: 'sha256:bf',
      imageRef: 'postgres:14',
      repoDigest: digest('f'),
    })
    // deployed before tracking began, from a local image: it could not be pulled again
    deployment(web, spec, { status: 'failed', imageId: 'sha256:bf-local', imageRef: 'mine:1' })
    track('sha256:bf', 'postgres:14', 'backfill', null)
    track('sha256:bf-local', 'mine:1', 'backfill', null)
    const state: FakeState = {
      images: [image('sha256:bf', ['postgres:14']), image('sha256:bf-local', ['mine:1'])],
      containers: [],
    }
    const docker = fakeDocker(state)
    connect(docker)
    expect(await runAutomaticCleanup(capp)).toMatchObject({ images: 0 })
    expect(ids(state)).toEqual(['sha256:bf', 'sha256:bf-local'])

    const preview = await capi.system.cleanupPreview()
    expect(preview.images.map((i) => [i.id, i.source])).toEqual([['sha256:bf', 'backfill']])
    const r = await capi.system.cleanupRun({})
    expect(r).toMatchObject({ images: 1, removed: ['postgres:14'] })
    expect(ids(state)).toEqual(['sha256:bf-local'])
    expect(listAudit(db, 1)[0]).toMatchObject({ actor: 'admin', action: 'system.cleanup' })
    // the button never reaches the host's build cache or other images unless ticked
    expect(docker.calls.filter((c) => c.startsWith('dial') || c.startsWith('prune'))).toEqual([])
  })

  it('removes a pulled image unused for a minute on the button, which the automatic pass keeps', async () => {
    track('sha256:t', 'redis:7', 'pulled', Date.now() - 60_000)
    // pulled in the New service dialog and never used: the pass has not seen it unused yet
    track('sha256:n', 'docker.io/library/nginx:alpine', 'pulled', null)
    const state: FakeState = {
      images: [image('sha256:t', ['redis:7']), image('sha256:n', ['nginx:alpine'], {}, 20_000_000)],
      containers: [],
    }
    const docker = fakeDocker(state)
    connect(docker)
    expect(await runAutomaticCleanup(capp)).toMatchObject({ images: 0, removed: [] })
    expect(ids(state)).toEqual(['sha256:n', 'sha256:t'])

    // the preview lists both, and its size counts them
    const preview = await capi.system.cleanupPreview()
    expect(preview.images.map((i) => [i.id, i.source]).sort()).toEqual([
      ['sha256:n', 'pulled'],
      ['sha256:t', 'pulled'],
    ])
    expect(preview.size).toBe(70_000_000)
    const r = await capi.system.cleanupRun({})
    expect(r).toMatchObject({ images: 2, freed: 70_000_000, kept: [] })
    expect(r.removed.sort()).toEqual(['nginx:alpine', 'redis:7'])
    expect(ids(state)).toEqual([])
    // by the tag it was pulled by, never forced
    expect(removes(docker).sort()).toEqual(['image.remove nginx:alpine {}', 'image.remove redis:7 {}'])
    expect(row('sha256:t')).toBeUndefined()
  })

  it('keeps on the button what a deployment or a container needs, and what someone tagged', async () => {
    const { spec, web } = shop()
    const minuteAgo = Date.now() - 60_000
    deployment(web, spec, {
      status: 'superseded',
      imageRef: 'postgres:15',
      imageId: 'sha256:old',
      repoDigest: digest('a'),
    })
    deployment(web, spec, {
      status: 'superseded',
      imageRef: 'postgres:16',
      imageId: 'sha256:prev',
      repoDigest: digest('b'),
    })
    deployment(web, spec, {
      status: 'active',
      container: 'c-active',
      imageRef: 'postgres:17',
      imageId: 'sha256:active',
      repoDigest: digest('c'),
      active: true,
    })
    track('sha256:old', 'postgres:15', 'pulled', minuteAgo)
    track('sha256:prev', 'postgres:16', 'pulled', minuteAgo)
    track('sha256:active', 'postgres:17', 'pulled', minuteAgo)
    track('sha256:used', 'redis:7', 'pulled', minuteAgo)
    track('sha256:tagged', 'nginx:alpine', 'pulled', minuteAgo)
    const state: FakeState = {
      images: [
        image('sha256:old', ['postgres:15']),
        image('sha256:prev', ['postgres:16']),
        image('sha256:active', ['postgres:17']),
        image('sha256:used', ['redis:7']),
        image('sha256:tagged', ['nginx:alpine', 'mine:latest']),
      ],
      containers: [
        {
          Id: 'c-active',
          Names: ['/shop-web-3'],
          State: 'running',
          Created: oldSeconds(),
          Labels: ours('service'),
          ImageID: 'sha256:active',
        },
        // someone else's stopped container
        {
          Id: 'u',
          Names: ['/u'],
          State: 'exited',
          Created: oldSeconds(),
          Labels: {},
          ImageID: 'sha256:used',
        },
      ],
    }
    const docker = fakeDocker(state)
    connect(docker)
    // a pull running: the button leaves pulled images alone until it is done
    const release = beginImageWork()
    try {
      expect(await capi.system.cleanupRun({})).toMatchObject({ images: 0 })
    } finally {
      release()
    }
    const r = await capi.system.cleanupRun({})
    expect(r).toMatchObject({ images: 1, removed: ['postgres:15'], kept: [] })
    // the previous version, the active one, one a container uses and one tagged by someone else stay
    expect(ids(state)).toEqual(['sha256:active', 'sha256:prev', 'sha256:tagged', 'sha256:used'])
    expect(removes(docker)).toEqual(['image.remove postgres:15 {}'])
    expect(docker.calls.filter((c) => c.includes('"force":true'))).toEqual([])
    // under the locks of the services that deployed it
    expect(held).toContainEqual([web])
  })

  it('previews the two options with sizes, and removes only the untagged images it showed', async () => {
    const { spec, web } = shop()
    deployment(web, spec, { status: 'failed', imageId: 'sha256:protected' })
    const state: FakeState = {
      images: [
        image('sha256:dangling-a', [], {}, 10),
        image('sha256:dangling-b', [], {}, 20),
        // pulled by digest, used by a container: kept
        image('sha256:used', [], {}, 40),
        // an image a Space station labelled, or one the database still needs: never among them
        image('sha256:labelled', [], { 'space-station.managed': 'true' }, 80),
        image('sha256:protected', [], {}, 160),
        image('sha256:tagged', ['mine:1'], {}, 320),
      ],
      containers: [
        {
          Id: 'u',
          Names: ['/u'],
          State: 'exited',
          Created: oldSeconds(),
          Labels: {},
          ImageID: 'sha256:used',
        },
      ],
      buildCache: [
        { Size: 1000, InUse: false, Shared: false },
        { Size: 2000, InUse: true, Shared: false },
        { Size: 4000, InUse: false, Shared: true },
      ],
      reclaim: 900,
    }
    const docker = fakeDocker(state)
    connect(docker)
    const preview = await capi.system.cleanupPreview()
    expect(preview.buildCache).toEqual({ size: 1000, unavailable: null })
    expect(preview.untagged.images.map((i) => i.id)).toEqual(['sha256:dangling-a', 'sha256:dangling-b'])
    expect(preview.untagged).toMatchObject({ size: 30, unavailable: null })

    // dangling-b appeared after the preview was shown, someone else's: left alone
    const r = await capi.system.cleanupRun({
      buildCache: true,
      untagged: ['sha256:dangling-a', 'sha256:protected'],
    })
    expect(r).toMatchObject({ images: 1, buildCache: 900, freed: 910 })
    expect(ids(state)).toEqual([
      'sha256:dangling-b',
      'sha256:labelled',
      'sha256:protected',
      'sha256:tagged',
      'sha256:used',
    ])
    expect(docker.calls.filter((c) => c.startsWith('dial'))).toEqual(['dial POST /build/prune? {"all":true}'])
    expect(docker.calls.filter((c) => c.startsWith('prune'))).toEqual([])
    expect(listAudit(db, 1)[0]?.detail).toContain('the build cache')
  })

  it('leaves the build cache while the proxy builds its image', async () => {
    const docker = fakeDocker({
      images: [],
      containers: [],
      buildCache: [{ Size: 5, InUse: false, Shared: false }],
    })
    connect(docker)
    caddy = { activity: 'Building the Caddy image with DNS modules', logKind: 'build' }
    expect((await capi.system.cleanupPreview()).buildCache.unavailable).toBe(
      'The proxy is building its image',
    )
    const r = await capi.system.cleanupRun({ buildCache: true })
    expect(r.buildCache).toBeNull()
    expect(r.kept).toEqual(['Build cache: kept while a build runs'])
    expect(docker.calls.filter((c) => c.startsWith('dial'))).toEqual([])
  })

  it('refuses the two options before asking Docker anything when they are switched off', async () => {
    const off = caller({ ...capp, daemonCleanup: false } as App)
    const st: FakeState = {
      images: [image('sha256:dangling', [])],
      containers: [],
      buildCache: [{ Size: 5, InUse: false, Shared: false }],
    }
    const docker = fakeDocker(st)
    connect(docker)
    await expect(off.system.cleanupRun({ buildCache: true })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(off.system.cleanupRun({ untagged: ['sha256:dangling'] })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    expect(docker.calls).toEqual([])
    // the preview says so, without looking at the host's build cache or untagged images
    const preview = await off.system.cleanupPreview()
    expect(preview.buildCache).toEqual({ size: 0, unavailable: 'Not available on this Space station' })
    expect(preview.untagged).toEqual({
      images: [],
      size: 0,
      unavailable: 'Not available on this Space station',
    })
    expect(docker.calls.filter((c) => c === 'df' || c.includes('dangling') || c.startsWith('dial'))).toEqual(
      [],
    )
    // the rest still works
    expect(await off.system.cleanupRun({})).toMatchObject({ images: 0 })
    expect(ids(st)).toEqual(['sha256:dangling'])
  })

  it('switches off pulled and untagged images while another Space station uses this Docker', async () => {
    track('sha256:t', 'redis:7')
    const st: FakeState = {
      images: [image('sha256:t', ['redis:7']), image('sha256:dangling', [])],
      containers: [
        {
          Id: 'theirs',
          Names: ['/their-caddy'],
          State: 'running',
          Created: oldSeconds(),
          Labels: { ...ours('caddy'), 'space-station.instance': 'another-install' },
        },
      ],
    }
    connect(fakeDocker(st))
    const preview = await capi.system.cleanupPreview()
    expect(preview.pulledImagesOff).toMatch(/Another Space station uses this Docker/)
    expect(preview.images).toEqual([])
    expect(preview.untagged).toMatchObject({
      images: [],
      unavailable: expect.stringMatching(/Another Space station/),
    })
    await runAutomaticCleanup(capp)
    const r = await capi.system.cleanupRun({ untagged: ['sha256:dangling'] })
    expect(r.images).toBe(0)
    expect(ids(st)).toEqual(['sha256:dangling', 'sha256:t'])
  })

  it('runs one cleanup at a time: the button answers CONFLICT meanwhile', async () => {
    const { spec, web } = shop()
    deployment(web, spec, { status: 'failed', imageId: 'sha256:t', repoDigest: digest('t') })
    track('sha256:t', 'redis:7')
    connect(fakeDocker({ images: [image('sha256:t', ['redis:7'])], containers: [] }))
    const open = Promise.withResolvers<void>()
    gate = open.promise
    const automatic = runAutomaticCleanup(capp)
    await vi.waitFor(() => expect(held).toHaveLength(1))
    expect((await capi.system.cleanupPreview()).running).toBe(true)
    await expect(capi.system.cleanupRun({})).rejects.toMatchObject({ code: 'CONFLICT' })
    // a second automatic run meanwhile is skipped
    expect(await runAutomaticCleanup(capp)).toBeNull()
    open.resolve()
    expect(await automatic).toMatchObject({ images: 1 })
    expect(await capi.system.cleanupRun({})).toMatchObject({ images: 0 })
  })

  it('does nothing automatically without Docker', async () => {
    disconnect()
    expect(await runAutomaticCleanup(capp)).toBeNull()
    expect(app.settings.get('lastCleanup')).toBeNull()
  })

  describe('the schedule', () => {
    const HOUR = 3_600_000
    /** Each pass lists the images once: the number of automatic runs so far. */
    const passes = (docker: ReturnType<typeof fakeDocker>) =>
      docker.calls.filter((c) => c.startsWith('listImages')).length
    /** `lastRunAgo`: a cleanup ran that long before the start, by the faked clock (the real one goes on meanwhile). */
    function schedule(lastRunAgo?: number) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      if (lastRunAgo !== undefined)
        app.settings.set('lastCleanup', { at: Date.now() - lastRunAgo, removed: 0, freed: 0 })
      const s = startCleanupSchedule(capp)
      cleanup.push(() => void s.stop())
      return s
    }
    afterEach(() => {
      app.settings.set('autoCleanup', true)
    })

    it('runs 10 minutes after the start, then daily', async () => {
      const docker = fakeDocker({ images: [], containers: [] })
      connect(docker)
      const audited = listAudit(db, 1)[0]?.id
      schedule()
      const start = Date.now()
      await vi.advanceTimersByTimeAsync(FIRST_CLEANUP_DELAY_MS - 1)
      expect(passes(docker)).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(passes(docker)).toBe(1)
      expect(app.settings.get('lastCleanup')).toEqual({
        at: start + FIRST_CLEANUP_DELAY_MS,
        removed: 0,
        freed: 0,
      })
      await vi.advanceTimersByTimeAsync(CLEANUP_EVERY_MS - 1)
      expect(passes(docker)).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(passes(docker)).toBe(2)
      await vi.advanceTimersByTimeAsync(CLEANUP_EVERY_MS)
      expect(passes(docker)).toBe(3)
      // nothing removed: no audit entry
      expect(listAudit(db, 1)[0]?.id).toBe(audited)
    })

    it('waits for the day to be up after a run under 20 hours ago, not after an older one', async () => {
      const docker = fakeDocker({ images: [], containers: [] })
      connect(docker)
      let s = schedule(19 * HOUR)
      await vi.advanceTimersByTimeAsync(FIRST_CLEANUP_DELAY_MS)
      expect(passes(docker)).toBe(0)
      await vi.advanceTimersByTimeAsync(5 * HOUR - FIRST_CLEANUP_DELAY_MS - 1)
      expect(passes(docker)).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(passes(docker)).toBe(1)
      await s.stop()

      s = schedule(21 * HOUR)
      await vi.advanceTimersByTimeAsync(FIRST_CLEANUP_DELAY_MS)
      expect(passes(docker)).toBe(2)
      await s.stop()

      // a clock set back: the last run looks like the future, and still a day at most is waited
      schedule(-30 * 24 * HOUR)
      await vi.advanceTimersByTimeAsync(CLEANUP_EVERY_MS)
      expect(passes(docker)).toBe(3)
    })

    it('skips a run with the Automatic switch off or without Docker, and goes on daily', async () => {
      const docker = fakeDocker({ images: [], containers: [] })
      connect(docker)
      app.settings.set('autoCleanup', false)
      schedule()
      await vi.advanceTimersByTimeAsync(FIRST_CLEANUP_DELAY_MS)
      expect(passes(docker)).toBe(0)
      expect(app.settings.get('lastCleanup')).toBeNull()
      app.settings.set('autoCleanup', true)
      disconnect()
      await vi.advanceTimersByTimeAsync(CLEANUP_EVERY_MS)
      expect(app.settings.get('lastCleanup')).toBeNull()
      connect(docker)
      await vi.advanceTimersByTimeAsync(CLEANUP_EVERY_MS)
      expect(passes(docker)).toBe(1)
    })

    it('runs one cleanup at a time, and stop() plans no more and waits for the run in flight', async () => {
      const { spec, web } = shop()
      deployment(web, spec, { status: 'failed', imageId: 'sha256:t', repoDigest: digest('t') })
      track('sha256:t', 'redis:7')
      const state: FakeState = { images: [image('sha256:t', ['redis:7'])], containers: [] }
      const docker = fakeDocker(state)
      connect(docker)
      const open = Promise.withResolvers<void>()
      gate = open.promise
      const s = schedule()
      await vi.advanceTimersByTimeAsync(FIRST_CLEANUP_DELAY_MS)
      expect(held).toHaveLength(1)
      await expect(capi.system.cleanupRun({})).rejects.toMatchObject({ code: 'CONFLICT' })
      // a day passes while the run hangs: no second run starts beside it
      await vi.advanceTimersByTimeAsync(2 * CLEANUP_EVERY_MS)
      expect(passes(docker)).toBe(1)

      let stopped = false
      const stopping = s.stop().then(() => {
        stopped = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(stopped).toBe(false)
      open.resolve()
      await stopping
      expect(ids(state)).toEqual([])
      expect(listAudit(db, 1)[0]).toMatchObject({ action: 'system.cleanup_auto', actor: 'Space station' })
      // stopped: the run that ended plans no next one
      await vi.advanceTimersByTimeAsync(3 * CLEANUP_EVERY_MS)
      expect(passes(docker)).toBe(1)
      expect(vi.getTimerCount()).toBe(0)
    })
  })
})

// ── the Automatic switch ─────────────────────────────────────────────────────

describe('settings.autoCleanup', () => {
  it('is on by default, and a switch is stored, audited and announced', async () => {
    const change = vi.spyOn(app.bus, 'change')
    cleanup.push(() => {
      change.mockRestore()
      app.settings.set('autoCleanup', true)
    })
    const on = caller({ ...app, autoCleanupScheduled: true } as App)
    expect(await on.settings.autoCleanup()).toEqual({ enabled: true, scheduled: true })
    expect(await on.settings.setAutoCleanup({ enabled: false })).toEqual({ enabled: false, scheduled: true })
    expect(await on.settings.autoCleanup()).toEqual({ enabled: false, scheduled: true })
    // stored, not only cached: a new reader of the database sees it
    expect(new Settings(db).get('autoCleanup')).toBe(false)
    expect(change).toHaveBeenCalledWith({ kind: 'settings' })
    const entry = listAudit(db, 1)[0]
    expect(entry).toMatchObject({ action: 'settings.auto_cleanup', detail: 'off', actor: 'admin' })
  })

  it('says when this start schedules no automatic run, whatever the switch says', async () => {
    const off = caller({ ...app, autoCleanupScheduled: false } as App)
    expect(await off.settings.autoCleanup()).toEqual({ enabled: true, scheduled: false })
  })
})
