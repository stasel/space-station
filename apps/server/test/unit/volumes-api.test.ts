import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { defaultSpec, type ServiceSpec } from '@space-station/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { Bus, type Change } from '#/bus.ts'
import { volumeName } from '#/core/naming.ts'
import { storeSpec } from '#/core/specs.ts'
import { measureFolder, SIZE_CACHE_MS, volumeSizes } from '#/core/volume-sizes.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import { ContainerStates } from '#/docker/state.ts'
import { claimVolumeDelete, openVolumeBackup } from '#/docker/volume-backup.ts'
import { Engine, reportVolumes } from '#/engine/engine.ts'
import { withServiceVolumes } from '#/engine/infra.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// The Volumes page's API without Docker: volumes.list's states against a fake Docker and a temp volumes folder,
// volumes.sizes' walk (exact, in part, the time limit, the cache), volumes.storage's answers, deleting a volume that is
// only a folder, and backups by the volume's name. The Docker suite (volume-folders, volume-backup) runs them for real.

// The storage check's helper reads the check file from the folder it is given, as Docker on this machine would; it
// counts its runs, so a test sees when a passed check is not run again. Not in a container unless a test says so.
const mocks = vi.hoisted(() => ({
  helperRuns: 0,
  inContainer: false,
  /** A path whose rename fails as a mount point's does (EBUSY), when set. */
  busyRename: null as string | null,
  /** Awaited before a folder of that path is deleted, when set: a test holds a delete there. */
  rmGate: null as { path: string; wait: () => Promise<void> } | null,
}))
// the real file system, but a folder that is a mount point of its own (it cannot be renamed), and a deletion held
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (from === mocks.busyRename)
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: 'EBUSY' })
    fs.renameSync(from, to)
  }
  return { ...fs, renameSync, default: { ...fs, renameSync } }
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  const rm: typeof fs.rm = async (path, o) => {
    if (path === mocks.rmGate?.path) await mocks.rmGate.wait()
    return fs.rm(path, o)
  }
  return { ...fs, rm, default: { ...fs, rm } }
})
vi.mock('#/docker/folder-helper.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#/docker/folder-helper.ts')>()),
  runFolderHelper: async (_docker: unknown, _id: string, o: { hostPath: string }) => {
    mocks.helperRuns++
    const file = join(o.hostPath, '.storage-check')
    return existsSync(file)
      ? { code: 0, stdout: readFileSync(file, 'utf8'), stderr: '' }
      : { code: 1, stdout: '', stderr: 'cat: no such file' }
  },
}))
vi.mock('#/docker/self.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#/docker/self.ts')>()),
  inContainer: () => mocks.inContainer,
}))

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => quiet }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
  mocks.helperRuns = 0
  mocks.inContainer = false
  mocks.busyRename = null
  mocks.rmGate = null
})

type Labels = Record<string, string>
interface FakeVolume {
  Name: string
  Labels: Labels
  Driver?: string
  Options?: Labels | null
  CreatedAt?: string
}

/** A container as `docker ps` lists it, with its mounts: a volume by its Docker name, a host folder by its path. */
interface FakeContainer {
  Id: string
  Names: string[]
  State: string
  Labels: Labels
  Mounts: { Type: 'volume' | 'bind'; Name?: string; Source: string; Destination: string }[]
}

/** Just enough of dockerode for listing and removing volumes, and for a backup's helper container. */
class FakeDocker {
  readonly volumes = new Map<string, FakeVolume>()
  readonly calls: string[] = []
  readonly containers: FakeContainer[] = []
  /** Awaited before a Docker volume is removed, when set: a test holds a delete there. */
  removeGate: ((name: string) => Promise<void>) | null = null
  readonly created: { Labels: Labels; HostConfig: { Mounts: object[]; CapDrop?: string[] } }[] = []
  /** The archive a backup helper streams: never ends until the test ends it. */
  archive = new PassThrough()

  async listVolumes() {
    return { Volumes: [...this.volumes.values()] }
  }

  getVolume(name: string) {
    return {
      inspect: async () => {
        const v = this.volumes.get(name)
        if (!v) throw Object.assign(new Error('no such volume'), { statusCode: 404 })
        return v
      },
      remove: async () => {
        await this.removeGate?.(name)
        this.calls.push(`volume.remove ${name}`)
        this.volumes.delete(name)
      },
    }
  }

  async createVolume(o: FakeVolume & { DriverOpts?: Labels }) {
    this.calls.push(`volume.create ${o.Name}`)
    this.volumes.set(o.Name, {
      Name: o.Name,
      Labels: o.Labels,
      Driver: o.Driver,
      Options: o.DriverOpts ?? null,
    })
    return this.getVolume(o.Name)
  }

  /**
   * Docker's filters: by labels (`key` or `key=value`), and by volume, which matches a volume mount by its name and a
   * host folder mount by its exact path.
   */
  async listContainers(o: { filters?: { volume?: string[]; label?: string[] } } = {}) {
    const wanted = o.filters?.volume
    const labels = o.filters?.label ?? []
    return this.containers.filter(
      (c) =>
        labels.every((l) => {
          const [k = '', v] = l.split('=')
          return v === undefined ? k in c.Labels : c.Labels[k] === v
        }) &&
        (!wanted ||
          c.Mounts.some((m) => wanted.includes(m.Name ?? m.Source) || wanted.includes(m.Destination))),
    )
  }

  async listImages() {
    return []
  }

  /** What `docker system df` gives (the System page's disk usage); a test sets the volumes Docker sizes. */
  dfVolumes: { Name: string; Labels: Labels; UsageData: { Size: number; RefCount: number } }[] = []

  async df() {
    return { LayersSize: 0, Images: [], Containers: [], Volumes: this.dfVolumes, BuildCache: [] }
  }

  getImage() {
    return { inspect: async () => ({ Id: 'sha256:busybox', Config: {} }) }
  }

  async createContainer(o: (typeof this.created)[number]) {
    this.created.push(o)
    return {
      id: `helper${this.created.length}`,
      getArchive: async () => this.archive,
      remove: async () => {
        this.calls.push('helper.remove')
      },
    }
  }

  getContainer() {
    return {
      inspect: async () => Promise.reject(Object.assign(new Error('no such container'), { statusCode: 404 })),
    }
  }
}

/** A throwaway panel: its data dir, database, fake Docker and engine. `hostDataDir`: SPACE_STATION_HOST_DATA_DIR. */
function setup(o: { hostDataDir?: string | null; docker?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'panel-vapi-'))
  cleanup.push(() => {
    // a folder a test locked is opened again first, so it can go
    execFileSync('chmod', ['-R', 'u+rwx', dir])
    rmSync(dir, { recursive: true, force: true })
  })
  migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
  const db = new Db(join(dir, 'space-station.db'))
  cleanup.push(() => db.close())
  const docker = new FakeDocker()
  const holder = new DockerHolder()
  if (o.docker !== false) {
    holder.conn = { docker } as never
    holder.error = null
  }
  const settings = new Settings(db)
  const app = {
    cfg: { dataDir: dir, hostDataDir: o.hostDataDir ?? null },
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
  ;(app as { engine: Engine }).engine = new Engine(app, states)
  db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', 1, 1)`,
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
  const root = join(dir, 'volumes')
  mkdirSync(root, { recursive: true })
  /** The volumes folder as Docker on this machine sees it: links resolved (macOS's /var is /private/var). */
  const hostRoot = join(realpathSync(dir), 'volumes')
  return { app, api, docker, dir, root, hostRoot }
}
type Setup = ReturnType<typeof setup>

const spec = (volumes: string[]): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'busybox:1.37' }),
  mounts: volumes.map((v) => ({ type: 'volume' as const, volume: v, target: `/${v}`, readOnly: false })),
})

/** A spec with host folder mounts of `sources`, and volume mounts of `volumes`. */
const withHostFolders = (sources: string[], volumes: string[] = []): ServiceSpec => ({
  ...spec(volumes),
  mounts: [
    ...spec(volumes).mounts,
    ...sources.map((source, i) => ({ type: 'bind' as const, source, target: `/host${i}`, readOnly: false })),
  ],
})

/** A gate: `wait` resolves once `open` is called. */
function gate() {
  let open!: () => void
  const wait = new Promise<void>((r) => {
    open = r
  })
  return { wait, open }
}

let created = 0
/** A service of the project shop, with applied settings and, when given, staged changes. */
function service(s: Setup, slug: string, o: { spec?: ServiceSpec; draft?: ServiceSpec }): string {
  const id = `svc_${slug.padEnd(10, '0')}`
  s.app.db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, draft, created_at, updated_at)
     VALUES (:id, 'prj_shop', :slug, :slug, :spec, :draft, :t, :t)`,
    {
      id,
      slug,
      spec: o.spec ? storeSpec(s.app.box, o.spec) : null,
      draft: o.draft ? storeSpec(s.app.box, o.draft) : null,
      t: ++created,
    },
  )
  return id
}

/** A Docker volume of this install for `volume`, bound to `device` (its folder as Docker sees it, by default). */
function ownVolume(s: Setup, volume: string, o: { device?: string | null; createdAt?: string } = {}) {
  const device = o.device === undefined ? join(s.hostRoot, volume) : o.device
  s.docker.volumes.set(volumeName(volume), {
    Name: volumeName(volume),
    Labels: { ...baseLabels(s.app.instanceId, 'volume'), [LABEL.volume]: volume },
    Driver: 'local',
    Options: device === null ? null : { type: 'none', o: 'bind', device },
    CreatedAt: o.createdAt,
  })
}

/** A folder in the volumes folder, with a file in it. */
function folder(s: Setup, volume: string, content = 'some data'): string {
  const dir = join(s.root, volume)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'file.txt'), content)
  return dir
}

describe('volumes.list', () => {
  it("states what each volume is, with its folder, its Docker volume's name and who uses it", async () => {
    const s = setup()
    // ready: its Docker volume is bound to its folder
    ownVolume(s, 'ready', { createdAt: '2026-12-01T10:00:00Z' })
    folder(s, 'ready')
    // Docker Desktop's volume list gives the folder as its VM sees it (inspect as created): still the same folder
    ownVolume(s, 'desktop', { device: `/host_mnt${join(s.hostRoot, 'desktop')}` })
    folder(s, 'desktop')
    // pending: a staged change mounts it, nothing exists yet
    const web = service(s, 'web', { spec: spec(['ready']), draft: spec(['ready', 'fresh']) })
    // folder-only: files put there by hand
    folder(s, 'loose')
    // missing-folder: the Docker volume is there, the folder is gone, or a link stands in its place
    ownVolume(s, 'gone')
    ownVolume(s, 'linked')
    const elsewhere = mkdtempSync(join(tmpdir(), 'panel-vapi-elsewhere-'))
    cleanup.push(() => rmSync(elsewhere, { recursive: true, force: true }))
    symlinkSync(elsewhere, join(s.root, 'linked'))
    // elsewhere: bound to another folder, or a Docker volume that keeps its files in Docker
    ownVolume(s, 'moved', { device: '/srv/old-disk/volumes/moved' })
    folder(s, 'moved')
    ownVolume(s, 'plain', { device: null })
    // taken: a volume of that name that another install made, which a service of this one mounts
    s.docker.volumes.set(volumeName('theirs'), {
      Name: volumeName('theirs'),
      Labels: { ...baseLabels('another-instance', 'volume'), [LABEL.volume]: 'theirs' },
    })
    const api = service(s, 'api', { spec: spec(['theirs']) })

    // never volumes: hidden entries, names that are not volume names, a stray file no one mounts
    writeFileSync(join(s.root, '.storage-check'), 'x')
    mkdirSync(join(s.root, '.deleting-old-0a1b2c3d'))
    mkdirSync(join(s.root, 'Not_A_Volume'))
    writeFileSync(join(s.root, 'notes'), 'a file')
    // the proxy's volume, and someone else's
    s.docker.volumes.set('space-station-caddy-data', {
      Name: 'space-station-caddy-data',
      Labels: baseLabels(s.app.instanceId, 'caddy'),
    })
    s.docker.volumes.set('postgres-data', { Name: 'postgres-data', Labels: {} })

    const rows = await s.api.volumes.list()
    expect(rows.map((r) => [r.volume, r.state])).toEqual([
      ['desktop', 'ready'],
      ['fresh', 'pending'],
      ['gone', 'missing-folder'],
      ['linked', 'missing-folder'],
      ['loose', 'folder-only'],
      ['moved', 'elsewhere'],
      ['plain', 'elsewhere'],
      ['ready', 'ready'],
      ['theirs', 'taken'],
    ])
    const row = (v: string) => rows.find((r) => r.volume === v)
    expect(row('ready')).toEqual({
      volume: 'ready',
      dockerName: volumeName('ready'),
      state: 'ready',
      problem: null,
      hasFolder: true,
      boundTo: null,
      // as Docker sees it: Space station does not run in a container here, so there is no other path
      folder: join(s.hostRoot, 'ready'),
      ownFolder: null,
      createdAt: Date.parse('2026-12-01T10:00:00Z'),
      users: [
        {
          serviceId: web,
          projectId: 'prj_shop',
          projectSlug: 'shop',
          serviceSlug: 'web',
          label: 'shop/web',
          via: 'applied',
          leaving: false,
        },
      ],
    })
    expect(row('fresh')).toMatchObject({ problem: null, createdAt: null })
    expect(row('fresh')?.users).toMatchObject([{ serviceId: web, via: 'staged', leaving: false }])
    expect(row('loose')).toMatchObject({ problem: null, users: [], folder: join(s.hostRoot, 'loose') })
    const born = row('loose')?.createdAt
    expect(born === null || (typeof born === 'number' && born > 0)).toBe(true)
    expect(row('gone')?.problem).toBe(
      `The folder ${join(s.hostRoot, 'gone')} is missing, so services that mount it cannot deploy or start. Put its files back, or create the folder empty to start the volume over: Docker copies the image's files into an empty folder.`,
    )
    expect(row('linked')?.problem).toMatch(
      /is a symbolic link\. A volume's folder must be a folder of its own/,
    )
    expect(row('moved')?.problem).toBe(
      `The Docker volume ${volumeName('moved')} keeps its files in /srv/old-disk/volumes/moved, not in the volume's folder ${join(s.hostRoot, 'moved')}. Move its files into that folder if you need them, then remove the Docker volume (docker volume rm ${volumeName('moved')} leaves the files of a folder where they are) and deploy again.`,
    )
    expect(row('plain')?.problem).toMatch(/keeps its files in Docker, not in the volume's folder/)
    expect(row('desktop')).toMatchObject({ problem: null, folder: join(s.hostRoot, 'desktop') })
    expect(row('theirs')).toMatchObject({
      problem: `A Docker volume named ${volumeName('theirs')} already exists and was not created by this Space station. Use another volume name, or remove the existing volume.`,
      users: [{ serviceId: api, label: 'shop/api', via: 'applied' }],
    })
    // whether a folder is there, whatever the state: what a backup reads and a size measures; and for a Docker volume
    // bound elsewhere, where its files are (they stay there when it is deleted; files in Docker do not)
    expect(rows.map((r) => [r.volume, r.hasFolder, r.boundTo])).toEqual([
      ['desktop', true, null],
      ['fresh', false, null],
      ['gone', false, null],
      ['linked', false, null],
      ['loose', true, null],
      ['moved', true, '/srv/old-disk/volumes/moved'],
      ['plain', false, null],
      ['ready', true, null],
      ['theirs', false, null],
    ])
  })

  it('marks the users that are staged, leaving, or only in the current deployment', async () => {
    const s = setup()
    ownVolume(s, 'data')
    folder(s, 'data')
    service(s, 'web', { spec: spec(['data']), draft: spec([]) })
    service(s, 'job', { draft: spec(['data']) })
    const [data] = await s.api.volumes.list()
    expect(data?.users.map((u) => [u.label, u.via, u.leaving])).toEqual([
      ['shop/web', 'applied', true],
      ['shop/job', 'staged', false],
    ])
  })

  it("gives the folder as the server has it, and as Space station's container has it", async () => {
    // SPACE_STATION_HOST_DATA_DIR: the data dir is /srv/space-station on the server, mounted here at the temp dir
    const s = setup({ hostDataDir: '/srv/space-station' })
    ownVolume(s, 'pg', { device: '/srv/space-station/volumes/pg' })
    folder(s, 'pg')
    expect(await s.api.volumes.list()).toMatchObject([
      {
        volume: 'pg',
        state: 'ready',
        folder: '/srv/space-station/volumes/pg',
        ownFolder: join(s.root, 'pg'),
      },
    ])
  })

  it('still lists the volumes when the data folder for Docker is unknown, with no path for it', async () => {
    // in a container that cannot be found: where the data folder is on the server cannot be told (volumes.storage)
    mocks.inContainer = true
    const s = setup()
    folder(s, 'loose')
    expect(await s.api.volumes.list()).toMatchObject([
      { volume: 'loose', state: 'folder-only', folder: null, ownFolder: join(s.root, 'loose') },
    ])
  })
})

/** What `du` would count for a folder: allocated blocks, a hard-linked file once, links not followed. */
function expectedSize(dir: string): number {
  const seen = new Set<string>()
  let total = 0
  const walk = (path: string) => {
    const st = lstatSync(path)
    if (!st.isDirectory() && st.nlink > 1) {
      const key = `${st.dev}:${st.ino}`
      if (seen.has(key)) return
      seen.add(key)
    }
    total += st.blocks * 512
    if (st.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name))
  }
  walk(dir)
  return total
}

describe('volumes.sizes', () => {
  it("measures every volume's folder exactly, counting hard links once and never following a link", async () => {
    const s = setup()
    const data = folder(s, 'data', 'x'.repeat(100_000))
    mkdirSync(join(data, 'sub', 'deeper'), { recursive: true })
    writeFileSync(join(data, 'sub', 'deeper', 'more.bin'), randomBytes(50_000))
    linkSync(join(data, 'file.txt'), join(data, 'sub', 'same-file.txt'))
    // a link to a big file elsewhere counts as the link alone
    const outside = mkdtempSync(join(tmpdir(), 'panel-vapi-outside-'))
    cleanup.push(() => rmSync(outside, { recursive: true, force: true }))
    writeFileSync(join(outside, 'big.bin'), randomBytes(1_000_000))
    symlinkSync(join(outside, 'big.bin'), join(data, 'link.bin'))
    folder(s, 'empty-ish', '')
    // not volumes
    mkdirSync(join(s.root, '.deleting-old-0a1b2c3d'))
    writeFileSync(join(s.root, '.deleting-old-0a1b2c3d', 'f'), randomBytes(10_000))
    mkdirSync(join(s.root, 'Not_A_Volume'))

    const sizes = await s.api.volumes.sizes()
    expect(Object.keys(sizes).sort()).toEqual(['data', 'empty-ish'])
    expect(sizes.data).toMatchObject({ bytes: expectedSize(data), complete: true, incomplete: null })
    expect(sizes.data?.bytes).toBeGreaterThan(150_000)
    expect(sizes.data?.bytes).toBeLessThan(1_000_000)
    expect(sizes['empty-ish']).toMatchObject({
      bytes: expectedSize(join(s.root, 'empty-ish')),
      complete: true,
    })
  })

  it.skipIf(process.getuid?.() === 0)(
    'says "at least" for a folder with a part Space station may not read, and why',
    async () => {
      const s = setup()
      const data = folder(s, 'data', 'x'.repeat(20_000))
      // a database's data folder as its container leaves it: another user's, 0700
      const locked = join(data, 'pgdata')
      mkdirSync(locked)
      writeFileSync(join(locked, 'table'), randomBytes(200_000))
      execFileSync('chmod', ['000', locked])
      const { data: size } = await s.api.volumes.sizes()
      expect(size).toMatchObject({
        complete: false,
        incomplete:
          'Space station may not read one folder or file in it (a container wrote them for another user)',
      })
      // what it could read: everything but the locked folder's file
      expect(size?.bytes).toBeGreaterThan(20_000)
      expect(size?.bytes).toBeLessThan(200_000)
    },
  )

  it('stops at the time limit, with what it counted as a lower bound, or no number before anything', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'panel-vapi-many-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    for (let i = 0; i < 20; i++) {
      mkdirSync(join(dir, `d${i}`))
      writeFileSync(join(dir, `d${i}`, 'f'), randomBytes(5_000))
    }
    // a clock that moves a second per look: ten looks and the 10 s are up
    let t = 0
    const now = () => (t += 1_000)
    const partial = await measureFolder(dir, { deadline: 10_000, now })
    expect(partial).toMatchObject({
      complete: false,
      incomplete: 'Measuring stopped after 10 s, before every file was counted',
    })
    expect(partial.bytes).toBeGreaterThan(0)
    expect(partial.bytes).toBeLessThan(expectedSize(dir))
    // out of time before its first look into the folder
    expect(await measureFolder(dir, { deadline: 0, now: () => 1 })).toMatchObject({
      bytes: null,
      complete: false,
    })
    // given the time, the same folder is measured whole
    expect(await measureFolder(dir, { deadline: Date.now() + 60_000 })).toMatchObject({
      bytes: expectedSize(dir),
      complete: true,
    })
  })

  it('keeps a size for a minute, and measures a folder made again under the same name afresh', async () => {
    const s = setup()
    const data = folder(s, 'data', 'x'.repeat(10_000))
    let t = 1_000_000
    const now = () => t
    const first = (await volumeSizes(s.app, { now })).data
    expect(first).toMatchObject({ bytes: expectedSize(data), complete: true, measuredAt: t })

    writeFileSync(join(data, 'grown.bin'), randomBytes(300_000))
    t += SIZE_CACHE_MS - 1
    expect((await volumeSizes(s.app, { now })).data).toEqual(first)
    t += 1
    expect((await volumeSizes(s.app, { now })).data).toMatchObject({
      bytes: expectedSize(data),
      measuredAt: t,
    })

    // deleted and made again (both exist for a moment, so the new folder cannot reuse the old one's inode)
    renameSync(data, join(s.root, '.deleting-data-0a1b2c3d'))
    folder(s, 'data', 'small')
    rmSync(join(s.root, '.deleting-data-0a1b2c3d'), { recursive: true })
    expect((await volumeSizes(s.app, { now })).data).toMatchObject({
      bytes: expectedSize(join(s.root, 'data')),
      complete: true,
    })
    // and a folder that is gone is gone from the answer
    rmSync(join(s.root, 'data'), { recursive: true })
    expect(await volumeSizes(s.app, { now })).toEqual({})
  })
})

describe('volumes.storage', () => {
  it('says where volumes are stored and that Docker sees the folder, checking once while it passes', async () => {
    const s = setup()
    const answer = {
      folder: s.hostRoot,
      ownFolder: s.root,
      from: 'local',
      error: null,
    }
    expect(await s.api.volumes.storage()).toEqual(answer)
    expect(await s.api.volumes.storage()).toEqual(answer)
    expect(mocks.helperRuns).toBe(1)
  })

  it('says what is wrong and what to fix when Docker finds another folder, and checks again each time', async () => {
    const wrong = mkdtempSync(join(tmpdir(), 'panel-vapi-wrong-'))
    cleanup.push(() => rmSync(wrong, { recursive: true, force: true }))
    const s = setup({ hostDataDir: wrong })
    const answer = await s.api.volumes.storage()
    expect(answer).toMatchObject({ folder: join(wrong, 'volumes'), ownFolder: s.root, from: 'env' })
    expect(answer.error).toBe(
      `Volumes cannot be created: Docker finds no check file in ${join(wrong, 'volumes')}, so it is not the folder Space station writes to (${s.root}). SPACE_STATION_HOST_DATA_DIR says the data folder is ${wrong}: set it to the folder of the server that is mounted at ${s.dir} (deploy/.env), or leave it empty to read it from Space station's container`,
    )
    await s.api.volumes.storage()
    expect(mocks.helperRuns).toBe(2)
  })

  it('says so when it cannot tell where the data folder is on the server, and that Docker is down', async () => {
    mocks.inContainer = true
    const s = setup()
    expect(await s.api.volumes.storage()).toMatchObject({
      folder: null,
      ownFolder: s.root,
      from: null,
      error: expect.stringMatching(
        /^Volumes cannot be created: Space station runs in a container but cannot find it.*SPACE_STATION_HOST_DATA_DIR/,
      ),
    })
    expect(mocks.helperRuns).toBe(0)

    const down = setup({ docker: false })
    await expect(down.api.volumes.storage()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
  })

  it('says Docker is unavailable, rather than blame the folder, when it went away after the start', async () => {
    const s = setup()
    s.app.docker.unreachable = 'connect ENOENT /var/run/docker.sock'
    const unavailable = {
      code: 'PRECONDITION_FAILED',
      message: 'Docker is unavailable: connect ENOENT /var/run/docker.sock',
    }
    await expect(s.api.volumes.storage()).rejects.toMatchObject(unavailable)
    await expect(s.api.volumes.list()).rejects.toMatchObject(unavailable)
    expect(mocks.helperRuns).toBe(0)

    s.app.docker.unreachable = null
    expect(await s.api.volumes.storage()).toMatchObject({ error: null })
    expect(await s.api.volumes.list()).toEqual([])
  })
})

describe('volumes.delete', () => {
  it('deletes a volume that is only a folder, and records it', async () => {
    const s = setup()
    const dir = folder(s, 'loose')
    mkdirSync(join(dir, 'deep', 'er'), { recursive: true })
    writeFileSync(join(dir, 'deep', 'er', 'file'), 'x')
    const changes: Change[] = []
    s.app.bus.onChange((c) => changes.push(c))

    await expect(s.api.volumes.delete({ volume: 'loose', confirm: 'loose' })).resolves.toEqual({
      ok: true,
      folderError: null,
    })
    expect(existsSync(dir)).toBe(false)
    // nothing of it left, not even renamed out of the way
    expect(readdirSync(s.root)).toEqual([])
    // no Docker volume to remove
    expect(s.docker.calls.filter((c) => c.startsWith('volume.'))).toEqual([])
    expect(listAudit(s.app.db, 1)[0]).toMatchObject({ action: 'volume.delete', target: 'loose', detail: '' })
    expect(changes).toContainEqual({ kind: 'volumes' })
    expect(await s.api.volumes.list()).toEqual([])
  })

  it.skipIf(process.getuid?.() === 0)(
    'records the delete of a folder-only volume whose files could not all be removed, and says why',
    async () => {
      const s = setup()
      const dir = folder(s, 'loose')
      // files a container wrote as another user: Space station may not remove them, and the root helper fails
      const locked = join(dir, 'locked')
      mkdirSync(locked)
      writeFileSync(join(locked, 'file'), 'x')
      execFileSync('chmod', ['500', locked])
      const changes: Change[] = []
      s.app.bus.onChange((c) => changes.push(c))

      const r = await s.api.volumes.delete({ volume: 'loose', confirm: 'loose' })
      // why, whatever the helper said (this fake Docker cannot run one)
      expect(r.folderError).toEqual(expect.any(String))
      // the volume is gone: its folder left the name, so a deploy that mounts it gets a new empty one, and what is
      // left goes at the next start
      expect(existsSync(dir)).toBe(false)
      expect(readdirSync(s.root)).toEqual([expect.stringMatching(/^\.deleting-loose-[0-9a-f]+$/)])
      expect(await s.api.volumes.list()).toEqual([])
      // so the delete is recorded, with what went wrong
      expect(listAudit(s.app.db, 1)[0]).toMatchObject({
        action: 'volume.delete',
        target: 'loose',
        detail: `its folder was not removed: ${r.folderError}`,
      })
      expect(changes).toContainEqual({ kind: 'volumes' })
    },
  )

  it('refuses one a service mounts, one that is not there, and one whose Docker volume is not its own', async () => {
    const s = setup()
    folder(s, 'used')
    service(s, 'web', { draft: spec(['used']) })
    await expect(s.api.volumes.delete({ volume: 'used', confirm: 'used' })).rejects.toThrow(
      'Detach it first from: shop/web',
    )
    expect(existsSync(join(s.root, 'used', 'file.txt'))).toBe(true)

    await expect(s.api.volumes.delete({ volume: 'nothing', confirm: 'nothing' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })

    folder(s, 'theirs')
    s.docker.volumes.set(volumeName('theirs'), {
      Name: volumeName('theirs'),
      Labels: { ...baseLabels('another-instance', 'volume'), [LABEL.volume]: 'theirs' },
    })
    await expect(s.api.volumes.delete({ volume: 'theirs', confirm: 'theirs' })).rejects.toThrow(
      `The Docker volume ${volumeName('theirs')} was not created by this Space station`,
    )
    expect(existsSync(join(s.root, 'theirs', 'file.txt'))).toBe(true)
    expect(listAudit(s.app.db, 5).filter((e) => e.action === 'volume.delete')).toEqual([])
  })
})

describe('volumes.delete, with a host folder mount of the folder', () => {
  /** A container with a host folder (bind) mount of `source`. */
  const binding = (s: Setup, Id: string, source: string, Labels: Labels = {}) =>
    s.docker.containers.push({
      Id,
      Names: [`/${Id}`],
      State: 'running',
      Labels,
      Mounts: [{ Type: 'bind', Source: source, Destination: '/data' }],
    })

  it('refuses while a container mounts the folder or a folder in it, removing nothing', async () => {
    const s = setup()
    const dir = folder(s, 'pg')
    mkdirSync(join(dir, 'base'))
    ownVolume(s, 'pg')
    // a folder whose name only starts the same is another volume's
    binding(s, 'their-other-app', join(s.hostRoot, 'pg-old'))
    // a volume mount cannot mount a part of the volume: a host folder of a folder in it can
    binding(s, 'their-app', join(s.hostRoot, 'pg', 'base'))
    const refused = `The folder of volume pg is mounted as a host folder by the container their-app, which Space station did not create for a service: remove that mount (or the container) first`
    await expect(s.api.volumes.delete({ volume: 'pg', confirm: 'pg' })).rejects.toThrow(refused)
    expect(existsSync(join(dir, 'file.txt'))).toBe(true)
    expect(s.docker.volumes.has(volumeName('pg'))).toBe(true)
    expect(s.docker.calls).toEqual([])

    // the folder itself, as a service's container has it: Docker Desktop lists it under /host_mnt
    s.docker.containers.length = 0
    const web = service(s, 'web', { spec: spec([]) })
    s.app.db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, container_id, container_name, created_at)
       VALUES ('dep_web1', :s, 1, 'active', 'apply', :spec, 'cid_web1', 'shop-web-1', 1)`,
      { s: web, spec: storeSpec(s.app.box, spec([])) },
    )
    s.app.db.run(`UPDATE services SET active_deployment_id = 'dep_web1' WHERE id = :id`, { id: web })
    binding(s, 'cid_web1', `/host_mnt${join(s.hostRoot, 'pg')}`, {
      ...baseLabels(s.app.instanceId, 'service'),
      [LABEL.serviceId]: web,
    })
    await expect(s.api.volumes.delete({ volume: 'pg', confirm: 'pg' })).rejects.toThrow(
      'The folder of volume pg is mounted as a host folder by the current container of shop/web (deployment #1)',
    )
    // and by the path as Space station has it, before links are resolved (macOS's /var), on the same machine
    s.docker.containers.length = 0
    binding(s, 'their-app', join(s.root, 'pg'))
    await expect(s.api.volumes.delete({ volume: 'pg', confirm: 'pg' })).rejects.toThrow(
      'The folder of volume pg is mounted as a host folder by the container their-app',
    )
    expect(existsSync(join(dir, 'file.txt'))).toBe(true)
    expect(s.docker.volumes.has(volumeName('pg'))).toBe(true)

    // a folder-only volume too
    s.docker.volumes.clear()
    await expect(s.api.volumes.delete({ volume: 'pg', confirm: 'pg' })).rejects.toThrow(
      'The folder of volume pg is mounted as a host folder by the container their-app',
    )
    expect(existsSync(join(dir, 'file.txt'))).toBe(true)
    expect(listAudit(s.app.db, 5).filter((e) => e.action === 'volume.delete')).toEqual([])

    // once the container is gone, it goes
    s.docker.containers.length = 0
    await expect(s.api.volumes.delete({ volume: 'pg', confirm: 'pg' })).resolves.toEqual({
      ok: true,
      folderError: null,
    })
    expect(existsSync(dir)).toBe(false)
  })

  it("keeps a file in the folder's place, as the dialog said, and says so as no failure", async () => {
    const s = setup()
    ownVolume(s, 'pg')
    writeFileSync(join(s.root, 'pg'), 'an archive')
    const r = await s.api.volumes.delete({ volume: 'pg', confirm: 'pg' })
    const note = `the file at ${join(s.root, 'pg')} was left as it is`
    expect(r).toEqual({ ok: true, folderError: null, folderNote: note })
    expect(readFileSync(join(s.root, 'pg'), 'utf8')).toBe('an archive')
    expect(s.docker.volumes.has(volumeName('pg'))).toBe(false)
    expect(listAudit(s.app.db, 5).find((e) => e.action === 'volume.delete')?.detail).toBe(note)

    // a delete with the volumes of a deleted service reports it as removed, with the note, not as failed
    ownVolume(s, 'pg')
    expect(reportVolumes(await s.app.engine.removeUnusedVolumes(['pg']))).toEqual({
      removed: [`pg (${note})`],
      kept: [],
      failed: [],
    })
    expect(readFileSync(join(s.root, 'pg'), 'utf8')).toBe('an archive')
  })

  it('lists the services whose settings mount the folder, or one in it, as users, and the delete refuses for them', async () => {
    const s = setup()
    folder(s, 'pg')
    ownVolume(s, 'pg')
    // a folder in it, as Docker sees it (the Volumes page's copy button gives that path), in the applied settings
    service(s, 'files', { spec: withHostFolders([`${join(s.hostRoot, 'pg', 'base')}/`]) })
    // the folder itself, as Space station's process has it before links are resolved, in staged changes only
    service(s, 'local', { spec: spec([]), draft: withHostFolders([join(s.root, 'pg')]) })
    // a folder whose name only starts the same, and the volumes folder above it: neither is the volume's
    service(s, 'other', { spec: withHostFolders([join(s.hostRoot, 'pg-old'), s.hostRoot]) })
    // a service that mounts the volume and its folder is listed once, for the volume
    service(s, 'both', { spec: withHostFolders([join(s.hostRoot, 'pg')], ['pg']) })
    const row = (await s.api.volumes.list()).find((v) => v.volume === 'pg')
    expect(row?.users.map((u) => [u.label, u.via, u.hostFolder ?? false])).toEqual([
      ['shop/both', 'applied', false],
      ['shop/files', 'applied', true],
      ['shop/local', 'staged', true],
    ])
    await expect(s.api.volumes.delete({ volume: 'pg', confirm: 'pg' })).rejects.toThrow(
      'Detach it first from: shop/both, shop/files (host folder), shop/local (host folder)',
    )
    // so does a delete with the volumes of deleted services, and the project delete's preview says the same
    s.app.db.run(`DELETE FROM services WHERE slug = 'both'`)
    expect(await s.app.engine.removeUnusedVolumes(['pg'])).toEqual([
      { volume: 'pg', removed: false, kept: 'used by shop/files (host folder), shop/local (host folder)' },
    ])
    expect(existsSync(join(s.root, 'pg', 'file.txt'))).toBe(true)
    expect(s.docker.volumes.has(volumeName('pg'))).toBe(true)

    // once the mounts are gone, it goes
    s.app.db.run(`DELETE FROM services WHERE slug IN ('files', 'local')`)
    expect((await s.api.volumes.list()).find((v) => v.volume === 'pg')?.users).toEqual([])
    await expect(s.api.volumes.delete({ volume: 'pg', confirm: 'pg' })).resolves.toEqual({
      ok: true,
      folderError: null,
    })
  })

  it("empties a folder that cannot leave the volume's name (a mount point) before a deploy may mount it", async () => {
    const s = setup()
    const dir = folder(s, 'pg')
    ownVolume(s, 'pg')
    mocks.busyRename = dir
    const emptying = gate()
    const held = gate()
    mocks.rmGate = {
      path: dir,
      wait: async () => {
        emptying.open()
        await held.wait
      },
    }
    const deleting = s.api.volumes.delete({ volume: 'pg', confirm: 'pg' })
    await emptying.wait
    const order: string[] = []
    const creating = withServiceVolumes(
      s.app,
      spec(['pg']),
      (line) => order.push(line),
      async () => {
        order.push(
          `create on ${existsSync(dir) ? readdirSync(dir).join(', ') || 'an empty folder' : 'no folder'}`,
        )
      },
    )
    // its files are deleted under the volume's name: the deploy waits, rather than adopt half of them
    await new Promise((r) => setTimeout(r, 10))
    expect(order).toEqual([])
    held.open()
    await expect(deleting).resolves.toEqual({ ok: true, folderError: null })
    await creating
    expect(order).toEqual([
      `Created volume pg (folder ${join(s.hostRoot, 'pg')})`,
      'create on an empty folder',
    ])
  })
})

describe('deleting the volumes of deleted services', () => {
  it('asks who uses each volume right before it goes, not once for all of them', async () => {
    const s = setup()
    for (const v of ['media', 'pgdata']) {
      folder(s, v)
      ownVolume(s, v)
    }
    const media = gate()
    const held = gate()
    s.docker.removeGate = async (name) => {
      if (name !== volumeName('media')) return
      media.open()
      await held.wait
    }
    const deleting = s.app.engine.removeUnusedVolumes(['media', 'pgdata'])
    await media.wait
    // while the first one goes (a large folder takes minutes), another service starts to use the second
    service(s, 'api', { draft: spec(['pgdata']) })
    held.open()
    expect(await deleting).toEqual([
      { volume: 'media', removed: true },
      { volume: 'pgdata', removed: false, kept: 'used by shop/api' },
    ])
    expect(existsSync(join(s.root, 'pgdata', 'file.txt'))).toBe(true)
    expect(s.docker.volumes.has(volumeName('pgdata'))).toBe(true)
  })

  it("asks once more under the volume's lock, right before the Docker volume goes", async () => {
    const s = setup()
    folder(s, 'pgdata')
    ownVolume(s, 'pgdata')
    const list = s.docker.listContainers.bind(s.docker)
    let first = true
    s.docker.listContainers = async (o = {}) => {
      // the stopped containers of earlier deployments are let go: meanwhile a service starts to use it
      if (first && o.filters?.volume) {
        first = false
        service(s, 'api', { draft: spec(['pgdata']) })
      }
      return list(o)
    }
    expect(await s.app.engine.removeUnusedVolumes(['pgdata'])).toEqual([
      { volume: 'pgdata', removed: false, kept: 'used by shop/api' },
    ])
    expect(s.docker.volumes.has(volumeName('pgdata'))).toBe(true)
    expect(existsSync(join(s.root, 'pgdata', 'file.txt'))).toBe(true)

    // the Volumes page's delete too
    s.app.db.run('DELETE FROM services')
    first = true
    s.docker.listContainers = async (o = {}) => {
      if (first && o.filters?.volume) {
        first = false
        service(s, 'worker', { draft: spec(['pgdata']) })
      }
      return list(o)
    }
    await expect(s.api.volumes.delete({ volume: 'pgdata', confirm: 'pgdata' })).rejects.toThrow(
      'Detach it first from: shop/worker',
    )
    expect(s.docker.volumes.has(volumeName('pgdata'))).toBe(true)
    expect(existsSync(join(s.root, 'pgdata', 'file.txt'))).toBe(true)
  })

  it("a deploy's container create waits for a delete of its volume, then makes the volume again, empty", async () => {
    const s = setup()
    folder(s, 'pg')
    ownVolume(s, 'pg')
    const removing = gate()
    const held = gate()
    s.docker.removeGate = async () => {
      removing.open()
      await held.wait
    }
    const deleting = s.api.volumes.delete({ volume: 'pg', confirm: 'pg' })
    await removing.wait
    const order: string[] = []
    const creating = withServiceVolumes(
      s.app,
      spec(['pg']),
      (line) => order.push(line),
      async () => {
        order.push('create')
      },
    )
    await new Promise((r) => setTimeout(r, 10))
    expect(order).toEqual([])
    held.open()
    await deleting
    await creating
    // never a container on a Docker volume of that name without a folder: it is made again first
    expect(order).toEqual([`Created volume pg (folder ${join(s.hostRoot, 'pg')})`, 'create'])
    expect(s.docker.volumes.get(volumeName('pg'))).toMatchObject({
      Options: { type: 'none', o: 'bind', device: join(s.hostRoot, 'pg') },
    })
    expect(readdirSync(join(s.root, 'pg'))).toEqual([])
  })
})

describe('volume backups', () => {
  it("are made of the volume's folder, by the volume's name, and named after it", async () => {
    const s = setup()
    folder(s, 'data')
    const r = await s.api.volumes.prepareBackup({ volume: 'data' })
    expect(r.url).toMatch(/^\/api\/volumes\/backup\/[\w-]{43}$/)
    expect(r.filename).toMatch(/^data-\d{8}-\d{6}\.tar\.gz$/)
    expect(listAudit(s.app.db, 1)[0]).toMatchObject({
      action: 'volume.backup',
      target: 'data',
      detail: r.filename,
    })

    // the helper reads the folder by the path Docker sees, read-only, labelled with the volume's name
    const stream = await openVolumeBackup(s.app, 'data')
    expect(s.docker.created).toMatchObject([
      {
        Labels: { [LABEL.role]: 'probe', [LABEL.volume]: 'data' },
        HostConfig: {
          CapDrop: ['ALL'],
          Mounts: [{ Type: 'bind', Source: join(s.hostRoot, 'data'), Target: '/volume', ReadOnly: true }],
        },
      },
    ])
    // while it streams, the volume cannot be deleted: the archive would be cut short
    await expect(s.api.volumes.delete({ volume: 'data', confirm: 'data' })).rejects.toThrow(
      'A backup of volume data is downloading: try again once the download is done',
    )
    expect(existsSync(join(s.root, 'data', 'file.txt'))).toBe(true)
    stream.destroy()
    await vi.waitFor(() => expect(s.docker.calls).toContain('helper.remove'))
    await expect(s.api.volumes.delete({ volume: 'data', confirm: 'data' })).resolves.toMatchObject({
      ok: true,
    })
  })

  it('and deletes of a volume exclude each other from their first check, whichever starts first', async () => {
    const s = setup()
    folder(s, 'data')
    // a download counts from before its first await: a delete asked for meanwhile is refused
    const opening = openVolumeBackup(s.app, 'data')
    await expect(s.api.volumes.delete({ volume: 'data', confirm: 'data' })).rejects.toThrow(
      'A backup of volume data is downloading',
    )
    const stream = await opening
    stream.destroy()
    await vi.waitFor(() => expect(s.docker.calls).toContain('helper.remove'))

    // a delete that runs refuses downloads until it is done
    const release = claimVolumeDelete('data')
    expect(release).not.toBeNull()
    await expect(s.api.volumes.prepareBackup({ volume: 'data' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Volume data is being deleted: there is nothing to back up',
    })
    await expect(openVolumeBackup(s.app, 'data')).rejects.toThrow('Volume data is being deleted')
    expect(s.docker.created).toHaveLength(1)
    release?.()
    await expect(s.api.volumes.prepareBackup({ volume: 'data' })).resolves.toMatchObject({
      filename: expect.stringMatching(/^data-/),
    })
    await expect(s.api.volumes.delete({ volume: 'data', confirm: 'data' })).resolves.toMatchObject({
      ok: true,
    })
  })

  it("keep a deleted service's volume, and the delete says why", async () => {
    const s = setup()
    ownVolume(s, 'data')
    folder(s, 'data')
    const store = service(s, 'store', { spec: spec(['data']) })
    const stream = await openVolumeBackup(s.app, 'data')
    const result = await s.app.engine.deleteService(store, true, 'admin')
    expect(result).toEqual({ keptVolumes: ['data (a backup of it is downloading)'], failedVolumes: [] })
    expect(listAudit(s.app.db, 1)[0]?.detail).toBe('with volumes; kept data (a backup of it is downloading)')
    expect(existsSync(join(s.root, 'data', 'file.txt'))).toBe(true)
    expect(s.docker.volumes.has(volumeName('data'))).toBe(true)
    stream.destroy()
    await vi.waitFor(() => expect(s.docker.calls).toContain('helper.remove'))
  })

  it('are refused for a Docker name, a volume without a folder, a link in its place, and while storage fails', async () => {
    const s = setup()
    // the Docker volume's name is not the volume's
    await expect(s.api.volumes.prepareBackup({ volume: volumeName('data') })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })
    // created on deploy: nothing to back up yet
    await expect(s.api.volumes.prepareBackup({ volume: 'fresh' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: `Volume fresh not found: it has no folder (${join(s.root, 'fresh')})`,
    })
    symlinkSync(tmpdir(), join(s.root, 'linked'))
    await expect(s.api.volumes.prepareBackup({ volume: 'linked' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/is a symbolic link/),
    })
    expect(listAudit(s.app.db, 5).filter((e) => e.action === 'volume.backup')).toEqual([])

    const wrong = mkdtempSync(join(tmpdir(), 'panel-vapi-wrong-'))
    cleanup.push(() => rmSync(wrong, { recursive: true, force: true }))
    const t = setup({ hostDataDir: wrong })
    folder(t, 'data')
    await expect(t.api.volumes.prepareBackup({ volume: 'data' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/^Volumes cannot be created: Docker finds no check file/),
    })
  })
})

describe('system.diskUsage', () => {
  it("adds the volumes' folders to the volumes Docker sizes, never one twice", async () => {
    const s = setup()
    const data = folder(s, 'data', 'x'.repeat(50_000))
    s.docker.dfVolumes = [
      // the proxy's, and someone else's
      {
        Name: 'space-station-caddy-data',
        Labels: baseLabels(s.app.instanceId, 'caddy'),
        UsageData: { Size: 1_000, RefCount: 1 },
      },
      { Name: 'postgres-data', Labels: {}, UsageData: { Size: 200, RefCount: 1 } },
      // were Docker to size a volume bound to a folder, the folder already counts
      {
        Name: volumeName('data'),
        Labels: { ...baseLabels(s.app.instanceId, 'volume'), [LABEL.volume]: 'data' },
        UsageData: { Size: 50_000, RefCount: 1 },
      },
    ]
    const folders = expectedSize(data)
    expect(await s.api.system.diskUsage()).toMatchObject({
      volumes: 1_200 + folders,
      volumeFolders: folders,
      volumesComplete: true,
    })

    // a volume Docker could not size (-1) counts as nothing, and the sum is then a lower bound
    s.docker.dfVolumes.push({ Name: 'odd', Labels: {}, UsageData: { Size: -1, RefCount: 0 } })
    expect(await s.api.system.diskUsage()).toMatchObject({ volumes: 1_200 + folders, volumesComplete: false })
  })

  it.skipIf(process.getuid?.() === 0)(
    'says the sum is a lower bound when a folder is measured in part',
    async () => {
      const s = setup()
      const data = folder(s, 'data')
      const locked = join(data, 'pgdata')
      mkdirSync(locked)
      execFileSync('chmod', ['000', locked])
      expect(await s.api.system.diskUsage()).toMatchObject({ volumesComplete: false })
    },
  )
})
