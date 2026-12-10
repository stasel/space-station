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
import { builtImageRepo } from '#/core/naming.ts'
import { storeSpec } from '#/core/specs.ts'
import { listAudit } from '#/db/audit.ts'
import { listBackups, migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import type { DockerConnection } from '#/docker/client.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// Settings and System page server parts: tool versions (fake CLIs on PATH), database backups (temp dirs, a real
// panel start with Docker pointed at a socket that doesn't exist), the Caddy log, services left on an old LAN IP and
// the label-scoped cleanup, against a fake Docker that applies label filters like the real one. No Docker.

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
  PortBindings?: Record<string, { HostIp: string; HostPort: string }[]>
  logs?: Buffer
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

function fakeDocker(state: { images: FakeImage[]; containers: FakeContainer[]; inUse?: Set<string> }) {
  const calls: string[] = []
  const findImage = (ref: string) => state.images.find((i) => i.Id === ref || i.RepoTags.includes(ref))
  const findContainer = (ref: string) =>
    state.containers.find((c) => c.Id === ref || c.Names.includes(`/${ref}`))
  const docker = {
    calls,
    listImages: async (opts: { filters?: { label?: string[] } } = {}) =>
      state.images
        .filter((i) => matches(i.Labels, opts.filters))
        .map((i) => ({ ...i, RepoTags: i.RepoTags.length ? i.RepoTags : ['<none>:<none>'] })),
    listContainers: async (opts: { filters?: { label?: string[] } } = {}) =>
      state.containers.filter((c) => matches(c.Labels, opts.filters)),
    getImage: (ref: string) => ({
      inspect: async () => {
        const img = findImage(ref)
        if (!img) throw notFound()
        return { Id: img.Id, RepoTags: img.RepoTags, Config: { Labels: img.Labels } }
      },
      remove: async (opts?: object) => {
        calls.push(`image.remove ${ref} ${JSON.stringify(opts ?? {})}`)
        const img = findImage(ref)
        if (!img) throw notFound()
        if (state.inUse?.has(img.Id)) throw conflict()
        img.RepoTags = img.RepoTags.filter((t) => t !== ref)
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
    // what the cleanup must never call: Docker's prune endpoints remove whatever is unused, the user's objects too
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
  },
): string {
  const id = newRowId('d')
  db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, image_ref, image_id, container_id, container_name, created_at)
     VALUES (:id, :s, :seq, :st, 'apply', :spec, :ref, :img, :c, :cn, 1)`,
    {
      id,
      s: serviceId,
      seq: ++seq,
      st: cols.status,
      spec: storeSpec(box, spec),
      ref: cols.imageRef ?? null,
      img: cols.imageId ?? null,
      c: cols.container ?? null,
      cn: cols.container ? `ctr-${cols.container}` : null,
    },
  )
  if (cols.active)
    db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: id, s: serviceId })
  return id
}

function clearRows(): void {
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
        { retryDocker: false },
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

describe('cleanup of leftovers', () => {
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
    deployment(web, spec, { status: 'failed', imageRef: `${repo}:3-ccccccc`, imageId: 'sha256:failed' })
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
    const state = {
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
    const found = await api.system.leftovers()
    expect(found.images.map((i) => i.id).sort()).toEqual([
      'sha256:dangling',
      'sha256:failed',
      'sha256:orphan',
    ])
    expect(found.images.find((i) => i.id === 'sha256:orphan')?.service).toBeNull()
    expect(found.images.find((i) => i.id === 'sha256:failed')?.service).toBe('shop/web')
    expect(found.images.find((i) => i.id === 'sha256:dangling')?.tags).toEqual([])
    expect(found.containers.map((c) => c.id).sort()).toEqual(['helper-old', 'probe-old'])
    expect(found.containers.find((c) => c.id === 'helper-old')?.volume).toBe('shop_data')
  })

  it('removes what was confirmed and is still a leftover, without force or prune, and audits it', async () => {
    const { docker, state } = setup()
    const found = await api.system.leftovers()
    const r = await api.system.cleanup({
      images: [...found.images.map((i) => i.id), 'sha256:active', 'sha256:pulled'],
      containers: [...found.containers.map((c) => c.id), 'probe-running', 'users-own'],
    })
    expect(r).toMatchObject({ images: 3, containers: 2, freed: 300_000_000, kept: [], skipped: 4 })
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
    expect(docker.calls.filter((c) => c.startsWith('prune'))).toEqual([])
    const entry = listAudit(db, 1)[0]
    expect(entry?.action).toBe('system.cleanup')
    expect(entry?.detail).toContain('3 images')
  })

  it('keeps an image a deploy started to use meanwhile, or one Docker refuses to remove', async () => {
    const { web, state } = setup()
    const found = await api.system.leftovers()
    // a deploy of web starts after the list was shown: its images may be about to be reused
    deployment(web, imageSpec(), { status: 'queued' })
    state.inUse.add('sha256:orphan')
    const r = await api.system.cleanup({ images: found.images.map((i) => i.id), containers: [] })
    expect(r.images).toBe(0)
    expect(r.kept).toEqual([`${builtImageRepo('shop', 'gone')}:1-ddddddd: still in use`])
    expect(r.skipped).toBe(2)
    expect(state.images.map((i) => i.Id)).toEqual(
      expect.arrayContaining(['sha256:failed', 'sha256:dangling', 'sha256:orphan']),
    )
  })
})
