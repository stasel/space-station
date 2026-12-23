import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { getEventListeners } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  type ContainerSnapshot,
  defaultSpec,
  type GithubSource,
  type ServiceSpec,
  serviceSpecSchema,
} from '@space-station/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { Bus, type Change } from '#/bus.ts'
import { builtImageRepo, volumeName } from '#/core/naming.ts'
import { type DeploymentRow, getProject, getService, type Service } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import { ContainerStates } from '#/docker/state.ts'
import { applyStaged, rollbackTo } from '#/engine/apply.ts'
import { Engine } from '#/engine/engine.ts'
import { ensureServiceInfra } from '#/engine/infra.ts'
import { Semaphore, sleep } from '#/engine/locks.ts'
import { readDeploymentLog } from '#/engine/logger.ts'
import { BUILD_KEY_LABEL, buildFromGitHub, buildKey } from '#/github/build.ts'
import { SecretBox } from '#/security/secretbox.ts'

// The storage check's helper container, answered here the way Docker on this machine would: it reads the check file
// from the folder it was given. `helperSees` stands in for a Docker that sees another folder there.
const helper = vi.hoisted(() => ({ calls: [] as string[], sees: null as string | null }))
vi.mock('#/docker/folder-helper.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('#/docker/folder-helper.ts')>()
  return {
    ...real,
    runFolderHelper: async (
      _docker: unknown,
      _instanceId: string,
      o: { hostPath: string; script: string },
    ) => {
      helper.calls.push(`${o.hostPath}: ${o.script}`)
      const file = join(o.hostPath, '.storage-check')
      const stdout = helper.sees ?? (existsSync(file) ? readFileSync(file, 'utf8') : '')
      return { code: 0, stdout, stderr: '' }
    },
  }
})
// where the data dir is for Docker: the data dir itself, as outside a container, wherever the tests run
vi.mock('#/docker/self.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#/docker/self.ts')>()),
  inContainer: () => false,
}))

// ── a fake Docker daemon: just enough of dockerode, with Docker's answers for the cases that matter ──────────────

type Labels = Record<string, string>
interface FakeContainer {
  Id: string
  Names: string[]
  State: string
  Labels: Labels
  Image: string
  volumes: string[]
  restart?: string
  stopFails?: boolean
}
interface FakeImage {
  Id: string
  RepoTags: string[]
  RepoDigests: string[]
  Labels: Labels
}

const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })
const matches = (labels: Labels | null | undefined, filters: string[] = []) =>
  filters.every((f) => {
    const [k = '', v] = f.split('=')
    return v === undefined ? !!labels && k in labels : labels?.[k] === v
  })

/** A Docker volume's driver and options, as inspect reports them. */
interface FakeVolumeOptions {
  Driver: string
  Options: Record<string, string> | null
}

class FakeDocker {
  calls: string[] = []
  volumes = new Map<string, Labels | null>()
  /** By volume name; a volume missing here is a plain `local` volume without options. */
  volumeOptions = new Map<string, FakeVolumeOptions>()
  containers: FakeContainer[] = []
  images: FakeImage[] = []
  networks = new Map<string, Labels>()
  streams: PassThrough[] = []
  failLists = 0
  /** Images a pull fetches, by the ref asked for; a pull of any other ref fails (offline). */
  pullable = new Map<string, FakeImage>()
  modem = {
    followProgress: (_stream: unknown, done: (err: Error | null, output: unknown[]) => void) =>
      done(null, []),
  }

  #image(ref: string) {
    return this.images.find((i) => i.Id === ref || i.RepoTags.includes(ref) || i.RepoDigests.includes(ref))
  }

  getVolume(name: string) {
    return {
      inspect: async () => {
        if (!this.volumes.has(name)) throw dockerError(404, 'no such volume')
        return {
          Name: name,
          Labels: this.volumes.get(name),
          ...(this.volumeOptions.get(name) ?? { Driver: 'local', Options: null }),
        }
      },
      remove: async () => {
        this.calls.push(`volume.remove ${name}`)
        this.volumes.delete(name)
        this.volumeOptions.delete(name)
      },
    }
  }

  // like Docker: creating an existing volume hands back that volume
  async createVolume(o: {
    Name: string
    Labels: Labels
    Driver?: string
    DriverOpts?: Record<string, string>
  }) {
    this.calls.push(`volume.create ${o.Name}`)
    if (!this.volumes.has(o.Name)) {
      this.volumes.set(o.Name, o.Labels)
      this.volumeOptions.set(o.Name, { Driver: o.Driver ?? 'local', Options: o.DriverOpts ?? null })
    }
    return this.getVolume(o.Name)
  }

  async listContainers(
    o: { all?: boolean; filters?: { label?: string[]; volume?: string[]; status?: string[] } } = {},
  ) {
    if (this.failLists > 0) {
      this.failLists--
      throw dockerError(500, 'daemon hiccup')
    }
    const f = o.filters ?? {}
    return this.containers
      .filter(
        (c) =>
          (o.all || c.State === 'running') &&
          matches(c.Labels, f.label) &&
          (!f.volume || f.volume.some((v) => c.volumes.includes(v))) &&
          (!f.status || f.status.includes(c.State)),
      )
      .map((c) => ({ ...c }))
  }

  getContainer(id: string) {
    const find = () => {
      const c = this.containers.find((x) => x.Id === id)
      if (!c) throw dockerError(404, 'no such container')
      return c
    }
    return {
      id,
      update: async (o: { RestartPolicy?: { Name: string } }) => {
        this.calls.push(`container.update ${id} ${o.RestartPolicy?.Name ?? ''}`)
        find().restart = o.RestartPolicy?.Name
      },
      stop: async (o: { t?: number } = {}) => {
        this.calls.push(`container.stop ${id} t=${o.t ?? 'own'}`)
        const c = find()
        if (c.stopFails) throw dockerError(500, 'cannot stop')
        if (c.State !== 'running' && c.State !== 'restarting') throw dockerError(304, 'not modified')
        c.State = 'exited'
      },
      start: async () => {
        this.calls.push(`container.start ${id}`)
        find().State = 'running'
      },
      remove: async (o: { force?: boolean; v?: boolean } = {}) => {
        this.calls.push(`container.remove ${id}${o.force ? ' force' : ''}${o.v ? ' v' : ''}`)
        const c = find()
        if (c.State === 'running' && !o.force) throw dockerError(409, 'container is running')
        this.containers = this.containers.filter((x) => x !== c)
      },
      inspect: async () => {
        throw dockerError(404, 'no such container')
      },
      logs: async () => {
        throw dockerError(404, 'no such container')
      },
    }
  }

  /** The container the next createContainer makes (a test that needs one sets it). */
  next: FakeContainer | null = null

  async createContainer() {
    const c = this.next
    if (!c) throw dockerError(500, 'not in this test')
    this.next = null
    this.containers.push(c)
    return this.getContainer(c.Id)
  }

  async listImages(o: { filters?: { label?: string[] } } = {}) {
    return this.images
      .filter((i) => matches(i.Labels, o.filters?.label))
      .map((i) => ({ Id: i.Id, RepoTags: [...i.RepoTags], Labels: i.Labels }))
  }

  getImage(ref: string) {
    return {
      inspect: async () => {
        const i = this.#image(ref)
        if (!i) throw dockerError(404, 'no such image')
        return { Id: i.Id, RepoDigests: i.RepoDigests, Config: { Labels: i.Labels } }
      },
      // like Docker without force: a tag is untagged and the image goes with its last tag, unless a container uses it
      remove: async (o: { force?: boolean } = {}) => {
        this.calls.push(`image.remove ${ref}${o.force ? ' force' : ''}`)
        const i = this.#image(ref)
        if (!i) throw dockerError(404, 'no such image')
        const used = this.containers.some((c) => c.Image === i.Id)
        if (ref !== i.Id && i.RepoTags.length > 1) {
          i.RepoTags = i.RepoTags.filter((t) => t !== ref)
          return []
        }
        if (!o.force && (used || (ref === i.Id && i.RepoTags.length > 1))) throw dockerError(409, 'conflict')
        this.images = this.images.filter((x) => x !== i)
        return []
      },
      tag: async (o: { repo: string; tag: string }) => {
        this.calls.push(`image.tag ${ref} ${o.repo}:${o.tag}`)
        this.#image(ref)?.RepoTags.push(`${o.repo}:${o.tag}`)
      },
    }
  }

  getNetwork(name: string) {
    return {
      inspect: async () => {
        const labels = this.networks.get(name)
        if (!labels) throw dockerError(404, 'no such network')
        return { Name: name, Labels: labels }
      },
    }
  }

  async createNetwork(o: { Name: string; Labels: Labels }) {
    this.networks.set(o.Name, o.Labels)
  }

  pull(ref: string, _o: unknown, cb: (err: Error | null, stream?: PassThrough) => void) {
    this.calls.push(`pull ${ref}`)
    const image = this.pullable.get(ref)
    if (!image) return cb(new Error('offline'))
    this.images.push(image)
    cb(null, new PassThrough())
  }

  async getEvents() {
    const s = new PassThrough()
    this.streams.push(s)
    return s
  }
}

// ── a real database and Engine around the fake ─────────────────────────────────────────────────────────────────

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
  helper.calls = []
  helper.sees = null
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'panel-eds-'))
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
  const states = {
    get: () => null,
    inspect: async (id: string): Promise<ContainerSnapshot | null> => {
      const c = docker.containers.find((x) => x.Id === id)
      return c ? ({ id, name: c.Names[0] ?? id, state: c.State } as ContainerSnapshot) : null
    },
    // a container keeps the restart policy it was created with (the deployment's) until updated
    details: async (id: string) => {
      const c = docker.containers.find((x) => x.Id === id)
      return c
        ? {
            Id: id,
            State: { Status: c.State, Running: c.State === 'running' },
            HostConfig: { RestartPolicy: { Name: c.restart ?? 'unless-stopped' } },
          }
        : null
    },
  }
  const engine = new Engine(app, states as unknown as ContainerStates)
  const changes: Change[] = []
  app.bus.onChange((c) => changes.push(c))
  const t = Date.now()
  db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', :t, :t)`,
    {
      t,
    },
  )
  return { app, docker, engine, changes, mine: (extra: Labels = {}) => ({ ...ours(app), ...extra }) }
}

const ours = (app: App): Labels => ({ [LABEL.managed]: 'true', [LABEL.instance]: app.instanceId })

const imageSpec = (image: string, patch: Partial<ServiceSpec> = {}, stopTimeoutSeconds = 30): ServiceSpec => {
  const base = defaultSpec({ type: 'image', image })
  return { ...base, ...patch, deploy: { ...base.deploy, stopTimeoutSeconds } }
}
const volumeMount = (volume: string) => ({
  type: 'volume' as const,
  volume,
  target: `/${volume}`,
  readOnly: false,
})

function addService(
  app: App,
  id: string,
  slug: string,
  spec: ServiceSpec,
  o: { draft?: ServiceSpec; active?: string; nextSeq?: number; project?: string } = {},
) {
  const t = Date.now()
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, draft, active_deployment_id, next_seq, created_at, updated_at)
     VALUES (:id, :project, :slug, :slug, :spec, :draft, :active, :next, :t, :t)`,
    {
      id,
      project: o.project ?? 'prj_shop',
      slug,
      spec: storeSpec(app.box, spec),
      draft: o.draft ? storeSpec(app.box, o.draft) : null,
      active: o.active ?? null,
      next: o.nextSeq ?? 1,
      t,
    },
  )
}

function addDeployment(
  app: App,
  d: Pick<DeploymentRow, 'id' | 'service_id' | 'seq' | 'status'> & Partial<DeploymentRow>,
  spec: ServiceSpec | string,
) {
  app.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, image_ref, image_id, repo_digest, container_id, created_at)
     VALUES (:id, :s, :seq, :status, 'apply', :spec, :env, :ref, :img, :digest, :cid, :t)`,
    {
      id: d.id,
      s: d.service_id,
      seq: d.seq,
      status: d.status,
      spec: typeof spec === 'string' ? spec : storeSpec(app.box, spec),
      env: app.box.seal('{}'),
      ref: d.image_ref ?? null,
      img: d.image_id ?? null,
      digest: d.repo_digest ?? null,
      cid: d.container_id ?? null,
      t: Date.now() + d.seq,
    },
  )
}

const deployment = (app: App, id: string) =>
  app.db.get<DeploymentRow>('SELECT * FROM deployments WHERE id = :id', { id }) as DeploymentRow

// ── volumes ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('a service volume', () => {
  const spec = imageSpec('postgres:17', { mounts: [volumeMount('data')] })
  const vol = volumeName('data')
  /** The volume's folder: as Space station sees it, and as Docker does (the data dir, links resolved). */
  const folders = (app: App) => ({
    dir: join(app.cfg.dataDir, 'volumes', 'data'),
    device: join(realpathSync(app.cfg.dataDir), 'volumes', 'data'),
  })
  /** A volume this install made for `data`, bound to its folder. */
  const ownVolume = (app: App, docker: FakeDocker, device = folders(app).device) => {
    docker.volumes.set(vol, { ...ours(app), [LABEL.role]: 'volume', [LABEL.volume]: 'data' })
    docker.volumeOptions.set(vol, { Driver: 'local', Options: { type: 'none', o: 'bind', device } })
  }

  it('is created as a folder in the data dir and a Docker volume bound to it, once Docker sees that folder', async () => {
    const { app, docker } = setup()
    const lines: string[] = []
    const { dir, device } = folders(app)
    await ensureServiceInfra(app, 'shop', 'db', spec, (l) => lines.push(l))
    // labelled for the volume, not for a project: any project's services may mount it
    expect(docker.volumes.get(vol)).toEqual({ ...ours(app), [LABEL.role]: 'volume', [LABEL.volume]: 'data' })
    expect(docker.volumeOptions.get(vol)).toEqual({
      Driver: 'local',
      Options: { type: 'none', o: 'bind', device },
    })
    // the folder is left empty, so Docker copies the image's files in when the container first mounts it
    expect(readdirSync(dir)).toEqual([])
    expect(lines).toEqual([`Created volume data (folder ${device})`])
    // the storage check read its file back through the path Docker uses, and left nothing behind
    expect(helper.calls).toEqual([
      `${join(realpathSync(app.cfg.dataDir), 'volumes')}: cat /folder/.storage-check`,
    ])
    expect(readdirSync(join(app.cfg.dataDir, 'volumes'))).toEqual(['data'])

    // the next deploy uses it as it is
    await ensureServiceInfra(app, 'shop', 'db', spec, (l) => lines.push(l))
    expect(docker.calls.filter((c) => c.startsWith('volume.'))).toEqual([`volume.create ${vol}`])
    expect(lines).toHaveLength(1)
  })

  it('adopts a folder that is already there, with its files', async () => {
    const { app, docker } = setup()
    const { dir } = folders(app)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'PG_VERSION'), '17')
    await ensureServiceInfra(app, 'shop', 'db', spec, () => {})
    expect(docker.volumes.has(vol)).toBe(true)
    expect(readFileSync(join(dir, 'PG_VERSION'), 'utf8')).toBe('17')
  })

  it('is not created while Docker sees another folder at the data dir path', async () => {
    const { app, docker } = setup()
    helper.sees = 'a check file written by someone else'
    await expect(ensureServiceInfra(app, 'shop', 'db', spec, () => {})).rejects.toThrow(
      /Volumes cannot be created: Docker finds another check file in .*Docker Desktop, add it .* File sharing/,
    )
    expect(docker.calls.filter((c) => c.startsWith('volume.'))).toEqual([])
    expect(existsSync(folders(app).dir)).toBe(false)
    // checked again next time: fixing the sharing is enough
    helper.sees = null
    await ensureServiceInfra(app, 'shop', 'db', spec, () => {})
    expect(docker.volumes.has(vol)).toBe(true)
  })

  it('is refused on deploy instead of being mounted when Space station did not create it', async () => {
    const { app, docker } = setup()
    docker.volumes.set(vol, { 'com.docker.compose.project': 'shop', 'com.docker.compose.volume': 'data' })
    await expect(ensureServiceInfra(app, 'shop', 'db', spec, () => {})).rejects.toThrow(
      new RegExp(`volume named ${vol} already exists and was not created by this Space station`),
    )
    docker.volumes.set(vol, { ...baseLabels('another-install', 'volume'), [LABEL.volume]: 'data' })
    await expect(ensureServiceInfra(app, 'shop', 'db', spec, () => {})).rejects.toThrow(
      /not created by this Space station/,
    )
    expect(docker.calls.filter((c) => c.startsWith('volume.'))).toEqual([])
  })

  it('is refused when its Docker volume keeps the files in another folder, or in Docker', async () => {
    const { app, docker } = setup()
    mkdirSync(folders(app).dir, { recursive: true })
    ownVolume(app, docker, '/srv/elsewhere/volumes/data')
    await expect(ensureServiceInfra(app, 'shop', 'db', spec, () => {})).rejects.toThrow(
      `The Docker volume ${vol} keeps its files in /srv/elsewhere/volumes/data, not in the volume's folder ${folders(app).device}`,
    )
    docker.volumeOptions.delete(vol)
    await expect(ensureServiceInfra(app, 'shop', 'db', spec, () => {})).rejects.toThrow(
      `The Docker volume ${vol} keeps its files in Docker, not in the volume's folder`,
    )
    expect(docker.calls.filter((c) => c.startsWith('volume.'))).toEqual([])
  })

  it('is refused when its folder is gone, rather than mounted empty', async () => {
    const { app, docker } = setup()
    ownVolume(app, docker)
    // named as Docker and the server have it, where the files go back
    await expect(ensureServiceInfra(app, 'shop', 'db', spec, () => {})).rejects.toThrow(
      `The folder of volume data (${folders(app).device}) is missing. Put its files back, or create it empty to start the volume over.`,
    )
    expect(existsSync(folders(app).dir)).toBe(false)
  })

  it('is refused when its folder is a symbolic link out of the volumes folder', async () => {
    const { app, docker } = setup()
    const elsewhere = join(app.cfg.dataDir, 'elsewhere')
    mkdirSync(elsewhere)
    mkdirSync(join(app.cfg.dataDir, 'volumes'))
    symlinkSync(elsewhere, folders(app).dir)
    await expect(ensureServiceInfra(app, 'shop', 'db', spec, () => {})).rejects.toThrow(/is a symbolic link/)
    expect(docker.calls.filter((c) => c.startsWith('volume.'))).toEqual([])
  })

  it('may be shared by services of any project, but never with containers Space station did not create', async () => {
    const { app, docker, mine } = setup()
    mkdirSync(folders(app).dir, { recursive: true })
    ownVolume(app, docker)
    const user = (Id: string, Labels: Labels, State = 'running') =>
      ({ Id, Names: [`/${Id}`], State, Labels, Image: 'x', volumes: [vol] }) as FakeContainer
    // a service of another project (Space station's own helpers bind-mount the folder, never the Docker volume)
    docker.containers.push(user('blog-pg-3', mine({ [LABEL.role]: 'service', [LABEL.project]: 'blog' })))
    await expect(ensureServiceInfra(app, 'shop', 'db', spec, () => {})).resolves.toBeUndefined()
    docker.containers.push(user('compose-db-1', { 'com.docker.compose.project': 'shop' }, 'exited'))
    await expect(ensureServiceInfra(app, 'shop', 'db', spec, () => {})).rejects.toThrow(
      `The Docker volume ${vol} is used by containers Space station did not create (compose-db-1)`,
    )
  })

  it("is made again for a deploy's container create when a delete removed it after the deploy's infrastructure step", async () => {
    const { app, docker, engine, mine } = setup()
    /** A gate: `wait` resolves once `open` is called. */
    const gate = () => {
      let open!: () => void
      const wait = new Promise<void>((r) => {
        open = r
      })
      return { wait, open }
    }
    // the deployment running now does not mount the volume, so the delete is not refused for it; the next one does
    const before = imageSpec('redis:7')
    addService(app, 'svc_q', 'q', imageSpec('redis:7', { mounts: [volumeMount('data')] }), {
      active: 'dep_1',
      nextSeq: 2,
    })
    addDeployment(
      app,
      {
        id: 'dep_1',
        service_id: 'svc_q',
        seq: 1,
        status: 'active',
        image_ref: 'redis:7',
        image_id: 'sha256:redis',
        container_id: 'c1',
      },
      before,
    )
    docker.images.push({ Id: 'sha256:redis', RepoTags: ['redis:7'], RepoDigests: [], Labels: {} })
    const labels = mine({ [LABEL.role]: 'service', [LABEL.serviceId]: 'svc_q' })
    docker.containers.push({
      Id: 'c1',
      Names: ['/shop-q-1'],
      State: 'running',
      Labels: labels,
      Image: 'sha256:redis',
      volumes: [],
    })
    docker.next = {
      Id: 'c2',
      Names: ['/shop-q-2'],
      State: 'created',
      Labels: labels,
      Image: 'sha256:redis',
      volumes: [vol],
    }
    const createContainer = docker.createContainer.bind(docker)
    docker.createContainer = async () => {
      docker.calls.push('container.create')
      return createContainer()
    }
    // the deploy is held after its infrastructure step (the volume made), while it stops the running container
    const stopping = gate()
    const stopHeld = gate()
    const getContainer = docker.getContainer.bind(docker)
    docker.getContainer = (id: string) => {
      const c = getContainer(id)
      if (id !== 'c1') return c
      return {
        ...c,
        stop: async (o?: { t?: number }) => {
          stopping.open()
          await stopHeld.wait
          return c.stop(o)
        },
      }
    }
    // and the delete at the Docker volume's removal, under the volume's lock
    const removing = gate()
    const removeHeld = gate()
    const getVolume = docker.getVolume.bind(docker)
    docker.getVolume = (name: string) => {
      const v = getVolume(name)
      return {
        ...v,
        remove: async () => {
          removing.open()
          await removeHeld.wait
          return v.remove()
        },
      }
    }

    const id = engine.enqueue('svc_q', { trigger: 'apply', actor: 'admin' })
    await stopping.wait
    expect(docker.calls.filter((c) => c.startsWith('volume.'))).toEqual([`volume.create ${vol}`])
    const deleting = engine.removeVolume('data')
    await removing.wait
    stopHeld.open()
    // the create waits for the delete: it never lands between the Docker volume's removal and the folder's
    await new Promise((r) => setTimeout(r, 20))
    expect(docker.calls).not.toContain('container.create')
    removeHeld.open()
    await deleting
    await engine.whenDone(id)
    // made again, bound to a new empty folder, before the container that mounts it: never a plain volume of that
    // name, without a folder, which Space station would refuse as not its own
    expect(docker.calls.filter((c) => c.startsWith('volume.') || c === 'container.create')).toEqual([
      `volume.create ${vol}`,
      `volume.remove ${vol}`,
      `volume.create ${vol}`,
      'container.create',
    ])
    expect(docker.volumeOptions.get(vol)?.Options).toMatchObject({ device: folders(app).device })
    expect(readdirSync(folders(app).dir)).toEqual([])
    expect(readDeploymentLog(app, id).map((l) => l.m)).toContain(
      `Created volume data (folder ${folders(app).device})`,
    )
  })

  it('is refused when a foreign one appears between the check and the create', async () => {
    const { app, docker } = setup()
    // Docker hands back a same-named volume someone else created between the check and the create
    docker.createVolume = async (o) => {
      docker.volumes.set(o.Name, { 'com.docker.compose.project': 'shop' })
      return docker.getVolume(o.Name)
    }
    await expect(ensureServiceInfra(app, 'shop', 'db', spec, () => {})).rejects.toThrow(
      /not created by this Space station/,
    )
  })
})

// ── delete service ──────────────────────────────────────────────────────────────────────────────────────────────

describe('deleting a service', () => {
  const volume = (app: App, v: string) => {
    const dir = join(app.cfg.dataDir, 'volumes', v)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'file'), v)
    return {
      [LABEL.managed]: 'true',
      [LABEL.instance]: app.instanceId,
      [LABEL.role]: 'volume',
      [LABEL.volume]: v,
    }
  }

  it('removes the volumes it was deployed with and their folders; keeps foreign and staged-only ones', async () => {
    const { app, docker, engine } = setup()
    const spec = imageSpec('postgres:17', { mounts: [volumeMount('data'), volumeMount('cache')] })
    const draft = { ...spec, mounts: [...spec.mounts, volumeMount('staged')] }
    addService(app, 'svc_db', 'db', spec, { draft })
    docker.volumes.set(volumeName('data'), {
      'com.docker.compose.project': 'shop',
      'com.docker.compose.volume': 'data',
    })
    docker.volumes.set(volumeName('cache'), volume(app, 'cache'))
    docker.volumes.set(volumeName('staged'), volume(app, 'staged'))

    const result = await engine.deleteService('svc_db', true, 'admin')

    expect([...docker.volumes.keys()].sort()).toEqual([volumeName('data'), volumeName('staged')])
    expect(docker.calls.filter((c) => c.startsWith('volume.remove'))).toEqual([
      `volume.remove ${volumeName('cache')}`,
    ])
    expect(readdirSync(join(app.cfg.dataDir, 'volumes'))).toEqual(['staged'])
    expect(result).toEqual({ keptVolumes: ['data (not created by Space station)'], failedVolumes: [] })
    expect(listAudit(app.db, 1)[0]?.detail).toBe('with volumes; kept data (not created by Space station)')
  })

  it('keeps a volume a service of another project uses; the last one to go removes it', async () => {
    const { app, docker, engine } = setup()
    app.db.run(
      `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_blog', 'blog', 'Blog', 1, 1)`,
    )
    const spec = imageSpec('postgres:17', { mounts: [volumeMount('data')] })
    addService(app, 'svc_db', 'db', spec)
    addService(app, 'svc_pg', 'pg', spec, { project: 'prj_blog' })
    docker.volumes.set(volumeName('data'), volume(app, 'data'))

    expect(await engine.deleteService('svc_db', true, 'admin')).toEqual({
      keptVolumes: ['data (used by blog/pg)'],
      failedVolumes: [],
    })
    expect(docker.volumes.has(volumeName('data'))).toBe(true)
    expect(readFileSync(join(app.cfg.dataDir, 'volumes', 'data', 'file'), 'utf8')).toBe('data')

    expect(await engine.deleteService('svc_pg', true, 'admin')).toEqual({
      keptVolumes: [],
      failedVolumes: [],
    })
    expect(docker.volumes.has(volumeName('data'))).toBe(false)
    expect(existsSync(join(app.cfg.dataDir, 'volumes', 'data'))).toBe(false)
  })

  it('reports a volume it could not remove once the service is gone, instead of failing', async () => {
    const { app, docker, engine } = setup()
    addService(app, 'svc_db', 'db', imageSpec('postgres:17', { mounts: [volumeMount('data')] }))
    docker.volumes.set(volumeName('data'), volume(app, 'data'))
    // a container Space station did not create mounts it, so Docker would refuse
    docker.containers.push({
      Id: 'hand-made',
      Names: ['/hand-made'],
      State: 'exited',
      Labels: {},
      Image: 'x',
      volumes: [volumeName('data')],
    })

    const result = await engine.deleteService('svc_db', true, 'admin')

    expect(app.db.get(`SELECT id FROM services WHERE id = 'svc_db'`)).toBeUndefined()
    expect(result.failedVolumes).toEqual([
      'data (Still in use by the container hand-made, which Space station did not create for a service)',
    ])
    expect(docker.volumes.has(volumeName('data'))).toBe(true)
    expect(existsSync(join(app.cfg.dataDir, 'volumes', 'data', 'file'))).toBe(true)
    expect(listAudit(app.db, 1)[0]?.detail).toMatch(/^with volumes; could not remove data \(Still in use/)
  })

  it('removes a symbolic link in place of a volume folder, never what it points to', async () => {
    const { app, docker, engine } = setup()
    addService(app, 'svc_db', 'db', imageSpec('postgres:17', { mounts: [volumeMount('data')] }))
    docker.volumes.set(volumeName('data'), {
      ...baseLabels(app.instanceId, 'volume'),
      [LABEL.volume]: 'data',
    })
    const precious = join(app.cfg.dataDir, 'precious')
    mkdirSync(precious)
    writeFileSync(join(precious, 'file'), 'keep me')
    mkdirSync(join(app.cfg.dataDir, 'volumes'))
    symlinkSync(precious, join(app.cfg.dataDir, 'volumes', 'data'))

    expect(await engine.deleteService('svc_db', true, 'admin')).toEqual({
      keptVolumes: [],
      failedVolumes: [],
    })
    expect(docker.volumes.has(volumeName('data'))).toBe(false)
    expect(readdirSync(join(app.cfg.dataDir, 'volumes'))).toEqual([])
    expect(readFileSync(join(precious, 'file'), 'utf8')).toBe('keep me')
  })

  it.skipIf(process.getuid?.() === 0)(
    'reports a volume whose folder it could not remove, once the Docker volume is gone',
    async () => {
      const { app, docker, engine } = setup()
      addService(app, 'svc_db', 'db', imageSpec('postgres:17', { mounts: [volumeMount('data')] }))
      docker.volumes.set(volumeName('data'), volume(app, 'data'))
      // files a container wrote as another user, and a Docker that sees another folder: no helper may remove them
      const locked = join(app.cfg.dataDir, 'volumes', 'data', 'locked')
      mkdirSync(locked)
      writeFileSync(join(locked, 'file'), 'x')
      chmodSync(locked, 0o500)
      cleanup.push(() => execFileSync('chmod', ['-R', 'u+rwx', app.cfg.dataDir]))
      helper.sees = 'a check file written by someone else'

      const result = await engine.deleteService('svc_db', true, 'admin')

      expect(app.db.get(`SELECT id FROM services WHERE id = 'svc_db'`)).toBeUndefined()
      expect(docker.volumes.has(volumeName('data'))).toBe(false)
      expect(result.failedVolumes).toEqual([
        expect.stringMatching(/^data \(its folder: Some files in .* belong to another user/),
      ])
      expect(listAudit(app.db, 1)[0]?.detail).toMatch(/^with volumes; could not remove data \(its folder: /)
    },
  )

  it('finishes once the service is gone, whatever Docker or the disk refuses after that', async () => {
    const { app, docker, engine, changes } = setup()
    let rendered = 0
    engine.routesChanged = async () => {
      rendered++
      return { live: true }
    }
    const spec = imageSpec('postgres:17', { mounts: [volumeMount('data')] })
    addService(app, 'svc_db', 'db', spec, { active: 'dep_1' })
    addDeployment(app, { id: 'dep_1', service_id: 'svc_db', seq: 1, status: 'active' }, spec)
    docker.volumes.set(volumeName('data'), volume(app, 'data'))
    docker.listImages = async () => {
      throw dockerError(500, 'content digest not found')
    }

    expect(await engine.deleteService('svc_db', true, 'admin')).toEqual({
      keptVolumes: [],
      failedVolumes: [],
    })
    expect(app.db.get(`SELECT id FROM services WHERE id = 'svc_db'`)).toBeUndefined()
    expect(docker.volumes.has(volumeName('data'))).toBe(false)
    expect(listAudit(app.db, 1)[0]).toMatchObject({ action: 'service.delete', target: 'shop/db' })
    expect(changes).toContainEqual({ kind: 'project', projectId: 'prj_shop' })
    expect(rendered).toBe(1)
  })

  it('keeps its volumes while another service cannot be read (it may use them)', async () => {
    const { app, docker, engine } = setup()
    addService(app, 'svc_db', 'db', imageSpec('postgres:17', { mounts: [volumeMount('data')] }))
    addService(app, 'svc_api', 'api', imageSpec('nginx:1'))
    app.db.run(`UPDATE services SET spec = '{"source":42}' WHERE id = 'svc_api'`)
    docker.volumes.set(volumeName('data'), volume(app, 'data'))

    const result = await engine.deleteService('svc_db', true, 'admin')

    expect(app.db.get(`SELECT id FROM services WHERE id = 'svc_db'`)).toBeUndefined()
    expect([...docker.volumes.keys()]).toEqual([volumeName('data')])
    expect(docker.calls.filter((c) => c.startsWith('volume.remove'))).toEqual([])
    expect(result.keptVolumes).toEqual(["data (another service's settings cannot be read)"])
    expect(listAudit(app.db, 1)[0]?.detail).toBe(
      "with volumes; kept data (another service's settings cannot be read)",
    )
  })

  it('stops its running container gracefully before removing it, and forces only when the stop fails', async () => {
    const { app, docker, engine, mine } = setup()
    addService(app, 'svc_db', 'db', imageSpec('postgres:17'))
    const labels = mine({ [LABEL.role]: 'service', [LABEL.serviceId]: 'svc_db' })
    docker.containers.push(
      { Id: 'c-active', Names: ['/shop-db-2'], State: 'running', Labels: labels, Image: 'i', volumes: [] },
      { Id: 'c-old', Names: ['/shop-db-1'], State: 'exited', Labels: labels, Image: 'i', volumes: [] },
      // someone else's container carrying the service-id label only
      {
        Id: 'c-user',
        Names: ['/x'],
        State: 'running',
        Labels: { [LABEL.serviceId]: 'svc_db' },
        Image: 'i',
        volumes: [],
      },
    )
    await engine.deleteService('svc_db', false, 'admin')
    // with their anonymous volumes (v): named volumes stay
    expect(docker.calls).toEqual([
      'container.update c-active no',
      'container.stop c-active t=own',
      'container.remove c-active v',
      'container.remove c-old v',
    ])
    expect(docker.containers.map((c) => c.Id)).toEqual(['c-user'])

    addService(app, 'svc_stuck', 'stuck', imageSpec('postgres:17'))
    docker.calls = []
    docker.containers.push({
      Id: 'c-stuck',
      Names: ['/shop-stuck-1'],
      State: 'running',
      Labels: mine({ [LABEL.role]: 'service', [LABEL.serviceId]: 'svc_stuck' }),
      Image: 'i',
      volumes: [],
      stopFails: true,
    })
    await engine.deleteService('svc_stuck', false, 'admin')
    expect(docker.calls.slice(-2)).toEqual(['container.remove c-stuck v', 'container.remove c-stuck force v'])
  })

  it('writes down the image names its own variables made secret, before they go with it', async () => {
    const { app, engine } = setup()
    const secret = { TAG: { value: 's3cr3t', secret: true, buildArg: false } }
    addService(app, 'svc_db', 'db', imageSpec('postgres:17', { variables: secret }))
    const web = imageSpec('quay.io/acme/app:${{db.TAG}}')
    addService(app, 'svc_web', 'web', web)
    addDeployment(
      app,
      { id: 'dep_web', service_id: 'svc_web', seq: 1, status: 'removed', image_id: 'sha256:a' },
      web,
    )
    app.db.run(
      `INSERT INTO tracked_images (image_id, ref, kind, first_seen_at)
       VALUES ('sha256:a', 'quay.io/acme/app:s3cr3t', 'pulled', 1), ('sha256:b', 'nginx:1.29', 'pulled', 1)`,
    )
    await engine.deleteService('svc_db', false, 'admin')
    expect(app.db.all('SELECT image_id, written FROM tracked_images ORDER BY image_id')).toEqual([
      { image_id: 'sha256:a', written: 'quay.io/acme/app:${{db.TAG}}' },
      { image_id: 'sha256:b', written: null },
    ])
  })

  it('and those a variable made secret that the same apply, or a rollback, takes away', async () => {
    const written = 'quay.io/acme/app:${{shared.TAG}}'
    const own = 'quay.io/acme/job:${{TAG}}'
    const { app, engine } = setup()
    app.engine = engine
    Object.assign(app.cfg, { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443 })
    const TAG = { value: 's3cr3t', secret: true, buildArg: false }
    app.db.run('UPDATE projects SET shared_vars = :v, shared_vars_draft = :d', {
      v: storeVars(app.box, { TAG }),
      d: storeVars(app.box, {}),
    })
    const web = imageSpec(written)
    addService(app, 'svc_web', 'web', web)
    addDeployment(
      app,
      { id: 'dep_web', service_id: 'svc_web', seq: 1, status: 'removed', image_id: 'sha256:a' },
      web,
    )
    // job's name reached its own variable once; a rollback to #1 takes both away
    const secret = imageSpec(own, { variables: { TAG } })
    addService(app, 'svc_job', 'job', secret, { nextSeq: 3 })
    addDeployment(
      app,
      { id: 'dep_1', service_id: 'svc_job', seq: 1, status: 'superseded', image_id: 'sha256:plain' },
      imageSpec('nginx:1.29'),
    )
    addDeployment(
      app,
      { id: 'dep_2', service_id: 'svc_job', seq: 2, status: 'removed', image_id: 'sha256:b' },
      secret,
    )
    app.db.run(
      `INSERT INTO tracked_images (image_id, ref, kind, first_seen_at)
       VALUES ('sha256:a', 'quay.io/acme/app:s3cr3t', 'pulled', 1), ('sha256:b', 'quay.io/acme/job:s3cr3t', 'pulled', 1)`,
    )
    const recorded = () =>
      app.db
        .all<{ written: string | null }>('SELECT written FROM tracked_images ORDER BY image_id')
        .map((r) => r.written)
    // the deploys themselves are not what this is about
    engine.enqueue = () => 'dep_new'
    engine.whenDone = async () => {}

    // each on its own: what an earlier step wrote down is forgotten again
    await rollbackTo(app, deployment(app, 'dep_1'), 'admin')
    expect(getService(app, 'svc_job')?.spec?.variables).toEqual({})
    expect(recorded()).toEqual([written, own])
    app.db.run('UPDATE tracked_images SET written = NULL')

    app.db.run(`UPDATE services SET pending_delete = 1 WHERE id = 'svc_web'`)
    expect(await applyStaged(app, 'prj_shop', 'admin')).toMatchObject({ deleteErrors: [] })
    expect(getService(app, 'svc_web')).toBeNull()
    expect(getProject(app, 'prj_shop')?.shared).toEqual({})
    expect(recorded()[0]).toBe(written)
  })

  it('never touches a container started by hand from an image Space station built for it', async () => {
    const { app, docker, engine, mine } = setup()
    addService(app, 'svc_api', 'api', imageSpec('x'))
    docker.containers.push(
      {
        Id: 'c-api',
        Names: ['/shop-api-1'],
        State: 'running',
        Labels: mine({ [LABEL.role]: 'service', [LABEL.serviceId]: 'svc_api' }),
        Image: 'sha256:built',
        volumes: [],
      },
      // `docker run -d space-station/shop-api:1-abc node worker.js`: Docker copies the image's labels onto
      // the container
      ...['running', 'exited'].map((State) => ({
        Id: `c-worker-${State}`,
        Names: [`/worker-${State}`],
        State,
        Labels: mine({ [LABEL.role]: 'image', [LABEL.serviceId]: 'svc_api' }),
        Image: 'sha256:built',
        volumes: [],
      })),
    )
    await engine.deleteService('svc_api', false, 'admin')
    expect(docker.calls.filter((c) => c.startsWith('container.'))).toEqual([
      'container.update c-api no',
      'container.stop c-api t=own',
      'container.remove c-api v',
    ])
    expect(docker.containers.map((c) => [c.Id, c.State])).toEqual([
      ['c-worker-running', 'running'],
      ['c-worker-exited', 'exited'],
    ])
  })

  it('untags only its own tags, without force, and never touches images of others', async () => {
    const { app, docker, engine, mine } = setup()
    const api = builtImageRepo('shop', 'api')
    const web = builtImageRepo('shop', 'web')
    addService(app, 'svc_api', 'api', imageSpec('x'))
    addDeployment(
      app,
      { id: 'dep_1', service_id: 'svc_api', seq: 1, status: 'superseded', image_ref: `${api}:1-aaa` },
      imageSpec('x'),
    )
    addDeployment(
      app,
      { id: 'dep_2', service_id: 'svc_api', seq: 2, status: 'active', image_ref: `${api}:2-bbb` },
      imageSpec('x'),
    )
    const built = (serviceId: string) => mine({ [LABEL.role]: 'image', [LABEL.serviceId]: serviceId })
    docker.images.push(
      { Id: 'sha256:own', RepoTags: [`${api}:1-aaa`], RepoDigests: [], Labels: built('svc_api') },
      // web built it, api reused it (before builds were per service)
      {
        Id: 'sha256:shared',
        RepoTags: [`${web}:1-bbb`, `${api}:2-bbb`],
        RepoDigests: [],
        Labels: built('svc_web'),
      },
      // api built it, web reused it: web's tag keeps it
      { Id: 'sha256:reused', RepoTags: [`${web}:3-ccc`], RepoDigests: [], Labels: built('svc_api') },
      { Id: 'sha256:dangling', RepoTags: [], RepoDigests: [], Labels: built('svc_api') },
      { Id: 'sha256:user', RepoTags: [`${api}:9-mine`], RepoDigests: [], Labels: {} },
      {
        Id: 'sha256:other-install',
        RepoTags: [`${api}:7-ddd`],
        RepoDigests: [],
        Labels: { ...baseLabels('another-install', 'image'), [LABEL.serviceId]: 'svc_api' },
      },
    )
    await engine.deleteService('svc_api', false, 'admin')
    expect(docker.calls.filter((c) => c.startsWith('image.')).sort()).toEqual([
      'image.remove sha256:dangling',
      `image.remove ${api}:1-aaa`,
      `image.remove ${api}:2-bbb`,
    ])
    expect(docker.images.map((i) => [i.Id, i.RepoTags])).toEqual([
      ['sha256:shared', [`${web}:1-bbb`]],
      ['sha256:reused', [`${web}:3-ccc`]],
      ['sha256:user', [`${api}:9-mine`]],
      ['sha256:other-install', [`${api}:7-ddd`]],
    ])
  })
})

describe('a staged deletion, run by an apply', () => {
  /**
   * Services old and db, both staged for deletion with their volumes, and an apply that runs: it is stopping the
   * container of old, which takes until `release`.
   */
  async function applying() {
    const s = setup()
    const { app, docker, engine, mine } = s
    app.engine = engine
    addService(app, 'svc_old', 'old', imageSpec('nginx:1'))
    addService(app, 'svc_db', 'db', imageSpec('postgres:17', { mounts: [volumeMount('data')] }))
    docker.containers.push({
      Id: 'c-old',
      Names: ['/shop-old-1'],
      State: 'running',
      Labels: mine({ [LABEL.role]: 'service', [LABEL.serviceId]: 'svc_old' }),
      Image: 'i',
      volumes: [],
    })
    mkdirSync(join(app.cfg.dataDir, 'volumes', 'data'), { recursive: true })
    docker.volumes.set(volumeName('data'), {
      ...baseLabels(app.instanceId, 'volume'),
      [LABEL.volume]: 'data',
    })
    // in this order: the deletes run in the order of the project page
    app.db.run(`UPDATE services SET pending_delete = 2, position = CASE id WHEN 'svc_old' THEN 1 ELSE 2 END`)
    const stopping = Promise.withResolvers<void>()
    const stopped = Promise.withResolvers<void>()
    const getContainer = docker.getContainer.bind(docker)
    docker.getContainer = (id) => {
      const c = getContainer(id)
      return {
        ...c,
        stop: async (o) => {
          stopping.resolve()
          await stopped.promise
          return c.stop(o)
        },
      }
    }
    const result = applyStaged(app, 'prj_shop', 'admin')
    await stopping.promise
    return { ...s, result, release: () => stopped.resolve() }
  }
  const stagedDeletes = (app: App) => app.db.all('SELECT slug, pending_delete FROM services ORDER BY slug')

  it('is not run once it is taken back, also while the deletes before it run', async () => {
    const { app, docker, engine, result, release } = await applying()
    // old is on its way; db still waits for its turn, so Keep service is taken
    expect([engine.deleting('svc_old'), engine.deleting('svc_db')]).toEqual([true, false])
    app.db.run(`UPDATE services SET pending_delete = 0 WHERE id = 'svc_db'`)
    release()
    expect(await result).toEqual({
      deploymentIds: [],
      deleteErrors: [],
      keptClashes: [],
      keptVolumes: [],
      volumeErrors: [],
    })
    expect(stagedDeletes(app)).toEqual([{ slug: 'db', pending_delete: 0 }])
    expect([...docker.volumes.keys()]).toEqual([volumeName('data')])
    expect(existsSync(join(app.cfg.dataDir, 'volumes', 'data'))).toBe(true)
    expect(listAudit(app.db, 10).filter((a) => a.action === 'service.delete')).toHaveLength(1)
    expect(engine.deleting('svc_old')).toBe(false)
  })

  it('says so when it is taken back and another service was given its hostname or host port', async () => {
    const { app, docker, engine } = setup()
    app.engine = engine
    Object.assign(app.cfg, { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443 })
    app.db.run(
      `INSERT INTO domains (id, name, cert_mode, created_at, updated_at)
       VALUES ('dom_example1', 'example.com', 'internal', 1, 1)`,
    )
    const base = imageSpec('nginx:1')
    const reachable = serviceSpecSchema.parse({
      ...base,
      ports: [{ hostIp: '', hostPort: 8080, containerPort: 80, protocol: 'tcp' }],
      routes: [{ id: 'rt_app00001', domainId: 'dom_example1', subdomain: 'app', containerPort: 80 }],
    })
    addService(app, 'svc_a', 'a', reachable)
    addService(app, 'svc_c', 'c', base)
    addService(app, 'svc_b', 'b', base, { draft: reachable })
    app.db.run(`UPDATE services SET pending_delete = 1 WHERE id IN ('svc_a', 'svc_c')`)
    // the deploy itself is not what this is about
    engine.enqueue = () => 'dep_b'
    engine.whenDone = async () => {}
    // Keep service, while the apply waits for a's turn
    const deleteService = engine.deleteService.bind(engine)
    engine.deleteService = async (id, ...rest) => {
      app.db.run(`UPDATE services SET pending_delete = 0 WHERE id = 'svc_a'`)
      return deleteService(id, ...rest)
    }
    expect(await applyStaged(app, 'prj_shop', 'admin')).toMatchObject({
      deploymentIds: ['dep_b'],
      deleteErrors: [],
      keptClashes: [
        'a: Host port 8080/tcp is already used by service b',
        'a: app.example.com is already used by shop/b',
      ],
    })
    // the deletes after it still ran
    expect(app.db.all('SELECT slug FROM services ORDER BY slug')).toEqual([{ slug: 'a' }, { slug: 'b' }])
    expect(docker.calls).toEqual([])
  })

  it('keeps the volumes when it is staged again without them meanwhile', async () => {
    const { app, docker, result, release } = await applying()
    app.db.run(`UPDATE services SET pending_delete = 1 WHERE id = 'svc_db'`)
    release()
    await result
    expect(stagedDeletes(app)).toEqual([])
    expect([...docker.volumes.keys()]).toEqual([volumeName('data')])
  })

  it('can be taken back again after a delete that failed', async () => {
    const { app, docker, engine } = setup()
    addService(app, 'svc_db', 'db', imageSpec('postgres:17'))
    app.db.run('UPDATE services SET pending_delete = 1')
    docker.failLists = 1
    await expect(engine.deleteService('svc_db', false, 'admin', { staged: true })).rejects.toThrow(
      'daemon hiccup',
    )
    expect(engine.deleting('svc_db')).toBe(false)
    expect(stagedDeletes(app)).toEqual([{ slug: 'db', pending_delete: 1 }])
  })
})

// ── retention ───────────────────────────────────────────────────────────────────────────────────────────────────

describe('retention after a deploy', () => {
  it('stops an earlier container that still runs before it removes it, and removes only its own built tags', async () => {
    const { app, docker, engine, mine } = setup()
    const repo = builtImageRepo('shop', 'tools')
    addService(app, 'svc_tools', 'tools', imageSpec('redis:7'), { active: 'dep_8', nextSeq: 9 })
    for (let seq = 1; seq <= 8; seq++) {
      const ref = seq === 1 ? 'space-station/tools:1.0' : seq === 2 ? `${repo}:2-abc1234` : 'redis:7'
      const image = seq === 1 ? 'sha256:user' : seq === 2 ? 'sha256:built' : 'sha256:redis'
      const running = seq === 4 || seq === 8
      addDeployment(
        app,
        {
          id: `dep_${seq}`,
          service_id: 'svc_tools',
          seq,
          status: seq === 8 ? 'active' : 'superseded',
          image_ref: ref,
          image_id: image,
          container_id: `c${seq}`,
        },
        imageSpec('redis:7', {}, seq === 4 ? 42 : 30),
      )
      docker.containers.push({
        Id: `c${seq}`,
        Names: [`/shop-tools-${seq}`],
        State: running ? 'running' : 'exited',
        Labels: mine({ [LABEL.role]: 'service', [LABEL.serviceId]: 'svc_tools' }),
        Image: image,
        volumes: [],
      })
    }
    docker.images.push(
      // the user's own image, named in the panel's namespace
      { Id: 'sha256:user', RepoTags: ['space-station/tools:1.0'], RepoDigests: [], Labels: {} },
      {
        Id: 'sha256:built',
        RepoTags: [`${repo}:2-abc1234`],
        RepoDigests: [],
        Labels: mine({ [LABEL.role]: 'image', [LABEL.serviceId]: 'svc_tools' }),
      },
    )

    // a redeploy whose pull fails: retention still runs when it ends
    const id = engine.enqueue('svc_tools', { trigger: 'redeploy', actor: 'admin' })
    await engine.whenDone(id)
    expect(deployment(app, id).status).toBe('failed')

    // with its own stop timeout, so it ends as cleanly as a container a deploy replaces
    expect(docker.calls.indexOf('container.stop c4 t=42')).toBeGreaterThan(-1)
    expect(docker.calls.indexOf('container.stop c4 t=42')).toBeLessThan(
      docker.calls.indexOf('container.remove c4 force v'),
    )
    expect(docker.calls.filter((c) => c.includes(' c8'))).toEqual([])
    expect(docker.containers.map((c) => c.Id)).toEqual(['c8'])
    // with their anonymous volumes (image VOLUMEs no mount covers): unlabelled, nothing else would remove them
    expect(docker.calls.filter((c) => c.startsWith('container.remove')).sort()).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((seq) => `container.remove c${seq} force v`),
    )
    expect(docker.calls.filter((c) => c.startsWith('image.remove'))).toEqual([
      `image.remove ${repo}:2-abc1234`,
    ])
    expect(docker.images.map((i) => i.Id)).toEqual(['sha256:user'])
  })

  it('removes the tag of every deployment that ran in the container, so its built image goes with it', async () => {
    const { app, docker, engine, mine } = setup()
    const repo = builtImageRepo('shop', 'tools')
    addService(app, 'svc_tools', 'tools', imageSpec('redis:7'), { active: 'dep_4', nextSeq: 5 })
    // #2 and #3 were live updates of #1's container: each tagged the same build again
    const refs = [1, 2, 3].map((seq) => `${repo}:${seq}-abc1234`)
    for (let seq = 1; seq <= 4; seq++)
      addDeployment(
        app,
        {
          id: `dep_${seq}`,
          service_id: 'svc_tools',
          seq,
          status: seq === 4 ? 'active' : 'superseded',
          image_ref: refs[seq - 1] ?? 'redis:7',
          image_id: seq === 4 ? 'sha256:redis' : 'sha256:built',
          container_id: seq === 4 ? 'c4' : 'c1',
        },
        imageSpec('redis:7'),
      )
    for (const [Id, State, Image] of [
      ['c1', 'exited', 'sha256:built'],
      ['c4', 'running', 'sha256:redis'],
    ] as const)
      docker.containers.push({
        Id,
        Names: [`/shop-tools-${Id.slice(1)}`],
        State,
        Labels: mine({ [LABEL.role]: 'service', [LABEL.serviceId]: 'svc_tools' }),
        Image,
        volumes: [],
      })
    docker.images.push({
      Id: 'sha256:built',
      RepoTags: [...refs],
      RepoDigests: [],
      Labels: mine({ [LABEL.role]: 'image', [LABEL.serviceId]: 'svc_tools' }),
    })
    await engine.recoverInterrupted()
    expect(docker.containers.map((c) => c.Id)).toEqual(['c4'])
    expect(docker.images).toEqual([])
    for (const seq of [1, 2, 3])
      expect(deployment(app, `dep_${seq}`)).toMatchObject({ status: 'removed', container_id: null })
    expect(deployment(app, 'dep_4')).toMatchObject({ status: 'active', container_id: 'c4' })
  })
})

// ── a failed deploy ─────────────────────────────────────────────────────────────────────────────────────────────

describe('a deploy that fails after its container was created', () => {
  it('stops the new container with the service stop timeout', async () => {
    const { app, docker, engine, mine } = setup()
    const spec = imageSpec('redis:7', {}, 55)
    addService(app, 'svc_q', 'q', spec, { active: 'dep_1', nextSeq: 2 })
    addDeployment(
      app,
      {
        id: 'dep_1',
        service_id: 'svc_q',
        seq: 1,
        status: 'active',
        image_ref: 'redis:7',
        image_id: 'sha256:redis',
        container_id: 'c1',
      },
      spec,
    )
    docker.images.push({ Id: 'sha256:redis', RepoTags: ['redis:7'], RepoDigests: [], Labels: {} })
    const labels = mine({ [LABEL.role]: 'service', [LABEL.serviceId]: 'svc_q' })
    docker.containers.push({
      Id: 'c1',
      Names: ['/shop-q-1'],
      State: 'running',
      Labels: labels,
      Image: 'sha256:redis',
      volumes: [],
    })
    // created and running, then the deploy fails (the fake cannot inspect it)
    docker.next = {
      Id: 'c2',
      Names: ['/shop-q-2'],
      State: 'running',
      Labels: labels,
      Image: 'sha256:redis',
      volumes: [],
    }

    const id = engine.enqueue('svc_q', { trigger: 'redeploy', actor: 'admin' })
    await engine.whenDone(id)
    expect(deployment(app, id).status).toBe('failed')
    expect(docker.calls).toContain('container.stop c2 t=55')
    expect(docker.containers.find((c) => c.Id === 'c2')).toMatchObject({ State: 'exited', restart: 'no' })
    expect(readDeploymentLog(app, id).map((l) => l.m)).toContain('Stopping the new container (timeout 55s)')
    // the previous deployment keeps running
    expect(docker.calls.filter((c) => c.includes(' c1'))).toEqual([])
  })
})

// ── image digests ───────────────────────────────────────────────────────────────────────────────────────────────

describe('the repo digest of a kept or rolled-back image', () => {
  it('is carried forward when the image no longer reports one (containerd store, tag moved)', async () => {
    const { app, docker, engine } = setup()
    const spec = imageSpec('redis:7')
    addService(app, 'svc_cache', 'cache', spec, { active: 'dep_2', nextSeq: 3 })
    addDeployment(
      app,
      {
        id: 'dep_1',
        service_id: 'svc_cache',
        seq: 1,
        status: 'superseded',
        image_ref: 'redis:7',
        image_id: 'sha256:old',
        repo_digest: 'redis@sha256:aaa',
      },
      spec,
    )
    addDeployment(
      app,
      {
        id: 'dep_2',
        service_id: 'svc_cache',
        seq: 2,
        status: 'active',
        image_ref: 'redis:7',
        image_id: 'sha256:cur',
        repo_digest: 'redis@sha256:bbb',
      },
      spec,
    )
    docker.images.push(
      { Id: 'sha256:old', RepoTags: [], RepoDigests: [], Labels: {} },
      { Id: 'sha256:cur', RepoTags: [], RepoDigests: [], Labels: {} },
    )

    // an apply keeps the current image
    const kept = engine.enqueue('svc_cache', { trigger: 'apply', actor: 'admin' })
    await engine.whenDone(kept)
    expect(deployment(app, kept)).toMatchObject({ image_id: 'sha256:cur', repo_digest: 'redis@sha256:bbb' })

    // a rollback finds the old image by id
    const rb = engine.enqueue('svc_cache', {
      trigger: 'rollback',
      from: deployment(app, 'dep_1'),
      actor: 'admin',
    })
    await engine.whenDone(rb)
    expect(deployment(app, rb)).toMatchObject({ image_id: 'sha256:old', repo_digest: 'redis@sha256:aaa' })
  })
})

// ── rollback to a deployment whose image is gone (docker image prune, or retention) ─────────────────────────────

describe('a rollback to a deployment whose image is gone', () => {
  /** Service cache running deployment #2; #1 ran an image that is no longer on the host. */
  function pruned(digest: string | null) {
    const s = setup()
    const spec = imageSpec('redis:7')
    addService(s.app, 'svc_cache', 'cache', spec, { active: 'dep_2', nextSeq: 3 })
    for (const seq of [1, 2])
      addDeployment(
        s.app,
        {
          id: `dep_${seq}`,
          service_id: 'svc_cache',
          seq,
          status: seq === 1 ? 'superseded' : 'active',
          image_ref: 'redis:7',
          image_id: seq === 1 ? 'sha256:old' : 'sha256:cur',
          repo_digest: seq === 1 ? digest : 'redis@sha256:bbb',
        },
        spec,
      )
    s.docker.images.push({
      Id: 'sha256:cur',
      RepoTags: ['redis:7'],
      RepoDigests: ['redis@sha256:bbb'],
      Labels: {},
    })
    const rollback = async () => {
      const id = s.engine.enqueue('svc_cache', {
        trigger: 'rollback',
        from: deployment(s.app, 'dep_1'),
        actor: 'a',
      })
      await s.engine.whenDone(id)
      return id
    }
    return { ...s, rollback }
  }

  it('pulls it again by its repo digest, never by its tag (which names a newer image now)', async () => {
    const { app, docker, rollback } = pruned('redis@sha256:aaa')
    docker.pullable.set('redis@sha256:aaa', {
      Id: 'sha256:old',
      RepoTags: [],
      RepoDigests: ['redis@sha256:aaa'],
      Labels: {},
    })
    const id = await rollback()
    expect(docker.calls.filter((c) => c.startsWith('pull'))).toEqual(['pull redis@sha256:aaa'])
    expect(deployment(app, id)).toMatchObject({ image_id: 'sha256:old', repo_digest: 'redis@sha256:aaa' })
    expect(readDeploymentLog(app, id).map((l) => l.m)).toContain(
      'The image is gone; pulling redis@sha256:aaa',
    )
  })

  it('fails without a repo digest, before any pull or container', async () => {
    const { app, docker, rollback } = pruned(null)
    const id = await rollback()
    expect(deployment(app, id)).toMatchObject({
      status: 'failed',
      error: 'The image of that deployment no longer exists and cannot be pulled by digest',
    })
    expect(docker.calls.filter((c) => c.startsWith('pull') || c.startsWith('container.'))).toEqual([])
    // the running deployment is left as it was
    expect(getService(app, 'svc_cache')?.activeDeploymentId).toBe('dep_2')
    expect(deployment(app, 'dep_2').status).toBe('active')
  })

  it('fails when the digest cannot be pulled, and the running deployment stays', async () => {
    const { app, docker, rollback } = pruned('redis@sha256:aaa')
    const id = await rollback()
    expect(docker.calls.filter((c) => c.startsWith('pull'))).toEqual(['pull redis@sha256:aaa'])
    expect(deployment(app, id)).toMatchObject({ status: 'failed', error: 'offline' })
    expect(getService(app, 'svc_cache')?.activeDeploymentId).toBe('dep_2')
    expect(deployment(app, 'dep_2').status).toBe('active')
  })

  it('of a GitHub source rebuilds its commit (here: reuses this service’s build of it with the same settings)', async () => {
    const { app, docker, engine, mine } = setup()
    const source: GithubSource = {
      type: 'github',
      repo: 'org/app',
      branch: 'main',
      commit: null,
      rootDir: '',
      dockerfile: 'Dockerfile',
      target: '',
    }
    const spec = defaultSpec(source)
    const first = 'a'.repeat(40)
    addService(app, 'svc_app', 'app', spec, { active: 'dep_2', nextSeq: 3 })
    for (const seq of [1, 2])
      addDeployment(
        app,
        {
          id: `dep_${seq}`,
          service_id: 'svc_app',
          seq,
          status: seq === 1 ? 'removed' : 'active',
          image_ref: `${builtImageRepo('shop', 'app')}:${seq}-${seq === 1 ? 'aaaaaaa' : 'bbbbbbb'}`,
          image_id: seq === 1 ? 'sha256:gone' : 'sha256:cur',
        },
        spec,
      )
    // what the rollback carries over (a message, so the commit needs no lookup)
    app.db.run(
      `UPDATE deployments SET git_sha = :sha, git_message = 'first', git_author = 'ann' WHERE id = 'dep_1'`,
      {
        sha: first,
      },
    )
    docker.images.push({
      Id: 'sha256:rebuilt',
      RepoTags: [],
      RepoDigests: [],
      Labels: mine({
        [LABEL.role]: 'image',
        [LABEL.serviceId]: 'svc_app',
        [BUILD_KEY_LABEL]: buildKey(source, first, [], []),
      }),
    })
    const id = engine.enqueue('svc_app', { trigger: 'rollback', from: deployment(app, 'dep_1'), actor: 'a' })
    await engine.whenDone(id)
    expect(deployment(app, id)).toMatchObject({
      git_sha: first,
      git_message: 'first',
      image_id: 'sha256:rebuilt',
      image_ref: `${builtImageRepo('shop', 'app')}:3-aaaaaaa`,
    })
    const log = readDeploymentLog(app, id).map((l) => l.m)
    expect(log).toContain('The image of deployment #1 is gone; rebuilding its commit')
    expect(log).toContain(`Commit aaaaaaa "first" by ann`)
  })
})

// ── recovery after a restart ────────────────────────────────────────────────────────────────────────────────────

describe('recovering after a Space station restart', () => {
  it('fails interrupted rows even when one cannot be recovered, and stops stray containers', async () => {
    const { app, docker, engine, mine, changes } = setup()
    const container = (Id: string, serviceId: string, deploymentId: string, State = 'running') =>
      ({
        Id,
        Names: [`/${Id}`],
        State,
        Labels: mine({
          [LABEL.role]: 'service',
          [LABEL.serviceId]: serviceId,
          [LABEL.deployment]: deploymentId,
        }),
        Image: 'i',
        volumes: [],
      }) as FakeContainer

    // a service whose active deployment's snapshot no longer reads: its interrupted row cannot be fully recovered
    addService(app, 'svc_broken', 'broken', imageSpec('x'), { active: 'dep_b1', nextSeq: 3 })
    addDeployment(
      app,
      { id: 'dep_b1', service_id: 'svc_broken', seq: 1, status: 'active', container_id: 'cb1' },
      '{}',
    )
    addDeployment(
      app,
      { id: 'dep_b2', service_id: 'svc_broken', seq: 2, status: 'deploying' },
      imageSpec('x'),
    )
    docker.containers.push(container('cb1', 'svc_broken', 'dep_b1', 'exited'))

    // a start-first cutover cut short (dep_a2 still runs next to the active dep_a3), and an interrupted dep_a4
    addService(app, 'svc_api', 'api', imageSpec('x'), { active: 'dep_a3', nextSeq: 5 })
    addDeployment(
      app,
      { id: 'dep_a2', service_id: 'svc_api', seq: 2, status: 'superseded', container_id: 'ca2' },
      imageSpec('x', {}, 42),
    )
    addDeployment(
      app,
      { id: 'dep_a3', service_id: 'svc_api', seq: 3, status: 'active', container_id: 'ca3' },
      imageSpec('x'),
    )
    addDeployment(
      app,
      { id: 'dep_a4', service_id: 'svc_api', seq: 4, status: 'deploying', container_id: 'ca4' },
      imageSpec('x', {}, 77),
    )
    docker.containers.push(
      container('ca2', 'svc_api', 'dep_a2'),
      container('ca3', 'svc_api', 'dep_a3'),
      container('ca4', 'svc_api', 'dep_a4'),
      { Id: 'user', Names: ['/user'], State: 'running', Labels: {}, Image: 'i', volumes: [] },
      {
        Id: 'other-install',
        Names: ['/other'],
        State: 'running',
        Labels: { ...baseLabels('another-install', 'service'), [LABEL.serviceId]: 'svc_api' },
        Image: 'i',
        volumes: [],
      },
    )

    const recovery = engine.recoverInterrupted()
    // claimed before it returns (the panel listens right after): both services show as recovering meanwhile
    const status = (id: string) => engine.status(getService(app, id) as Service).status
    expect([status('svc_broken'), status('svc_api')]).toEqual(['recovering', 'recovering'])
    await expect(recovery).resolves.toBeUndefined()
    expect([status('svc_broken'), status('svc_api')]).not.toContain('recovering')

    for (const id of ['dep_b2', 'dep_a4'])
      expect(deployment(app, id)).toMatchObject({
        status: 'failed',
        error: 'Interrupted by a Space station restart',
      })
    expect(readDeploymentLog(app, 'dep_b2').map((l) => l.m)).toEqual([
      'Interrupted: Space station stopped while this deployment was running',
      expect.stringMatching(/^Recovery failed/),
    ])
    expect(docker.calls).toEqual(
      expect.arrayContaining([
        'container.update ca4 no',
        'container.stop ca4 t=77',
        'container.update ca2 no',
        'container.stop ca2 t=42',
      ]),
    )
    // the active container keeps running, with its deployment's restart policy set again
    expect(docker.calls.filter((c) => /ca3|user|other-install|cb1/.test(c))).toEqual([
      'container.update ca3 unless-stopped',
    ])
    expect(docker.containers.filter((c) => c.State === 'running').map((c) => c.Id)).toEqual([
      'ca3',
      'user',
      'other-install',
    ])
    expect(changes).toEqual(
      expect.arrayContaining([
        { kind: 'deployment', projectId: 'prj_shop', serviceId: 'svc_broken', deploymentId: 'dep_b2' },
        { kind: 'deployment', projectId: 'prj_shop', serviceId: 'svc_api', deploymentId: 'dep_a4' },
        { kind: 'service', projectId: 'prj_shop', serviceId: 'svc_api' },
      ]),
    )
  })
})

describe('starting on a restored older database', () => {
  it('leaves running the containers of deployments it does not know, and gives new containers unused names', async () => {
    const { app, docker, engine, mine } = setup()
    const container = (Id: string, serviceId: string, deploymentId: string, seq: number, State: string) =>
      ({
        Id,
        Names: [`/${Id}`],
        State,
        Labels: mine({
          [LABEL.role]: 'service',
          [LABEL.serviceId]: serviceId,
          [LABEL.deployment]: deploymentId,
          [LABEL.seq]: String(seq),
        }),
        Image: 'i',
        volumes: [],
      }) as FakeContainer
    // the copy knows deployment #1 of web; #2 and #3 were made after it, and #3 serves the service now
    addService(app, 'svc_web', 'web', imageSpec('x'), { active: 'dep_w1', nextSeq: 2 })
    addDeployment(
      app,
      { id: 'dep_w1', service_id: 'svc_web', seq: 1, status: 'active', container_id: 'cw1' },
      imageSpec('x'),
    )
    // a service whose number is ahead already keeps it
    addService(app, 'svc_db', 'db', imageSpec('x'), { nextSeq: 9 })
    docker.containers.push(
      container('cw1', 'svc_web', 'dep_w1', 1, 'exited'),
      container('cw2', 'svc_web', 'dep_w2', 2, 'exited'),
      container('cw3', 'svc_web', 'dep_w3', 3, 'running'),
      container('cd3', 'svc_db', 'dep_d3', 3, 'exited'),
      // a hand-made container's number does not count
      {
        Id: 'hand',
        Names: ['/hand'],
        State: 'exited',
        Labels: mine({ [LABEL.role]: 'image', [LABEL.serviceId]: 'svc_web', [LABEL.seq]: '50' }),
        Image: 'i',
        volumes: [],
      },
    )

    await engine.recoverInterrupted()
    expect(docker.calls.filter((c) => c.includes(' cw'))).toEqual([])
    expect(docker.containers.find((c) => c.Id === 'cw3')?.State).toBe('running')
    const nextSeq = (id: string) =>
      app.db.get<{ next_seq: number }>('SELECT next_seq FROM services WHERE id = :id', { id })?.next_seq
    expect([nextSeq('svc_web'), nextSeq('svc_db')]).toEqual([4, 9])

    const id = engine.enqueue('svc_web', { trigger: 'redeploy', actor: 'admin' })
    expect(deployment(app, id).seq).toBe(4)
    await engine.whenDone(id)
  })
})

// ── builds ──────────────────────────────────────────────────────────────────────────────────────────────────────

describe('build reuse', () => {
  it('reuses only an image this service built', async () => {
    const { app, docker, mine } = setup()
    const source: GithubSource = {
      type: 'github',
      repo: 'org/app',
      branch: 'main',
      commit: null,
      rootDir: '',
      dockerfile: 'Dockerfile',
      target: '',
    }
    const sha = 'a'.repeat(40)
    const key = buildKey(source, sha, [], [])
    const image = (Id: string, Labels: Labels): FakeImage => ({ Id, RepoTags: [], RepoDigests: [], Labels })
    docker.images.push(
      image(
        'sha256:sibling',
        mine({ [LABEL.role]: 'image', [LABEL.serviceId]: 'svc_web', [BUILD_KEY_LABEL]: key }),
      ),
      image('sha256:other-install', {
        ...baseLabels('another-install', 'image'),
        [LABEL.serviceId]: 'svc_api',
        [BUILD_KEY_LABEL]: key,
      }),
      image('sha256:spoofed', { [BUILD_KEY_LABEL]: key }),
    )
    const cancelled = new AbortController()
    cancelled.abort()
    const input = {
      app,
      projectSlug: 'shop',
      serviceSlug: 'api',
      serviceId: 'svc_api',
      seq: 3,
      source,
      sha,
      variables: {},
      env: {},
      token: null,
      log: { sys() {}, out() {}, err() {} },
      signal: cancelled.signal,
    }
    // nothing to reuse: it goes on to build (and stops there, being cancelled)
    await expect(buildFromGitHub(input)).rejects.toThrow('Cancelled')
    expect(docker.calls).toEqual([])

    docker.images.push(
      image(
        'sha256:own',
        mine({ [LABEL.role]: 'image', [LABEL.serviceId]: 'svc_api', [BUILD_KEY_LABEL]: key }),
      ),
    )
    const tag = `${builtImageRepo('shop', 'api')}:3-aaaaaaa`
    await expect(buildFromGitHub(input)).resolves.toMatchObject({ id: 'sha256:own', reused: true, tag })
    expect(docker.calls).toEqual([`image.tag sha256:own ${tag}`])
  })

  it('names built images after the install, so two installs never share tags', async () => {
    const before = process.env.SPACE_STATION_DOCKER_PREFIX
    try {
      for (const [prefix, repo] of [
        [undefined, 'space-station/shop-api'],
        ['my.panel_2', 'my-panel-2/shop-api'],
      ] as const) {
        if (prefix === undefined) delete process.env.SPACE_STATION_DOCKER_PREFIX
        else process.env.SPACE_STATION_DOCKER_PREFIX = prefix
        vi.resetModules()
        const naming = await import('#/core/naming.ts')
        expect(naming.builtImageRepo('shop', 'api')).toBe(repo)
      }
    } finally {
      if (before === undefined) delete process.env.SPACE_STATION_DOCKER_PREFIX
      else process.env.SPACE_STATION_DOCKER_PREFIX = before
      vi.resetModules()
    }
  })
})

describe('the build slot', () => {
  it('lets a cancelled waiter give up its place at once', async () => {
    const sem = new Semaphore(1)
    let release = () => {}
    const first = sem.run(() => new Promise<void>((r) => (release = r)))
    const ac = new AbortController()
    const ran: string[] = []
    const cancelled = sem.run(async () => void ran.push('cancelled'), ac.signal)
    const next = sem.run(async () => void ran.push('next'))
    ac.abort()
    await expect(cancelled).rejects.toThrow('Cancelled')
    expect(sem.full).toBe(true)
    release()
    await first
    await next
    expect(ran).toEqual(['next'])
    expect(sem.full).toBe(false)
    // already cancelled: never queued
    await expect(sem.run(async () => void ran.push('late'), ac.signal)).rejects.toThrow('Cancelled')
    expect(sem.full).toBe(false)
  })

  it('still runs a task that was handed the slot just before its cancel', async () => {
    const sem = new Semaphore(1)
    let release = () => {}
    const first = sem.run(() => new Promise<void>((r) => (release = r)))
    const ac = new AbortController()
    let ran = false
    const granted = sem.run(async () => {
      await new Promise((r) => setTimeout(r, 5))
      ran = true
    }, ac.signal)
    release()
    await first
    ac.abort()
    await granted
    expect(ran).toBe(true)
    expect(sem.full).toBe(false)
  })
})

describe('sleep', () => {
  it('leaves no listener on the signal, and does not wait on one that has aborted already', async () => {
    const ac = new AbortController()
    for (let i = 0; i < 3; i++) await sleep(1, ac.signal)
    expect(getEventListeners(ac.signal, 'abort')).toEqual([])

    // an abort ends the wait early, and so does one from before it
    const waiting = sleep(60_000, ac.signal)
    ac.abort()
    await waiting
    await sleep(60_000, ac.signal)
    expect(getEventListeners(ac.signal, 'abort')).toEqual([])
  })
})

// ── Docker events ───────────────────────────────────────────────────────────────────────────────────────────────

describe('the Docker event subscription', () => {
  it('keeps exactly one stream: start() again closes the previous one, stop() the last', async () => {
    const { app, docker } = setup()
    const states = new ContainerStates(app)
    await states.start()
    await states.start()
    expect(docker.streams.map((s) => s.destroyed)).toEqual([true, false])
    states.stop()
    expect(docker.streams.map((s) => s.destroyed)).toEqual([true, true])
  })

  it('closes the stream of an attempt whose first listing failed', async () => {
    const { app, docker } = setup()
    const states = new ContainerStates(app)
    docker.failLists = 1
    await states.start()
    expect(docker.streams.map((s) => s.destroyed)).toEqual([true])
    // a start() (bootstrap reconnecting) replaces the pending retry instead of adding to it
    await states.start()
    states.stop()
    expect(docker.streams.map((s) => s.destroyed)).toEqual([true, true])
  })
})
