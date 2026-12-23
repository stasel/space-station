import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ContainerSnapshot, defaultSpec, type ServiceSpec } from '@space-station/shared'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { volumeName } from '#/core/naming.ts'
import { storeSpec } from '#/core/specs.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import type { ContainerStates } from '#/docker/state.ts'
import { Engine } from '#/engine/engine.ts'
import { removeProjectNetworks } from '#/engine/infra.ts'
import { withProjectLocks } from '#/engine/locks.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// Renaming a project is audited. Deleting a project: with its services and, when asked, their volumes, each service's
// right after it (volumes are the server's, so one a service of another project uses stays, and so does one this
// install did not create); refused while a service is busy or cannot be read, or the slug typed does not match;
// stopped halfway in a consistent state when Docker refuses a container. Its preview says the same beforehand. Then
// its project and names networks go, but only those this install created for it and only while no container is on
// them; Docker trouble never fails that part. A throwaway database and data dir, the real Engine, and a fake Docker.

const INSTANCE = 'project-delete-test'
type Labels = Record<string, string>
const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })
const matches = (labels: Labels | null | undefined, filters: string[] = []) =>
  filters.every((f) => {
    const [k = '', v] = f.split('=')
    return v === undefined ? !!labels && k in labels : labels?.[k] === v
  })

interface FakeNetwork {
  labels: Labels | null
  /** Running containers, as network inspect lists them. */
  running?: string[]
  /** Stopped or created containers that have the network in their settings. */
  stopped?: string[]
  removeFails?: boolean
}

interface FakeContainer {
  Id: string
  Names: string[]
  State: string
  Labels: Labels
  /** The Docker volumes it mounts. */
  volumes: string[]
  /** Docker refuses to remove it, forced or not. */
  removeFails?: boolean
  /** Its stop waits for this. */
  stopGate?: Promise<void>
}

class FakeDocker {
  calls: string[] = []
  networks = new Map<string, FakeNetwork>()
  containers: FakeContainer[] = []
  volumes = new Map<string, Labels | null>()

  getNetwork(name: string) {
    return {
      inspect: async () => {
        this.calls.push(`inspect ${name}`)
        const n = this.networks.get(name)
        if (!n) throw dockerError(404, `network ${name} not found`)
        return {
          Name: name,
          Labels: n.labels,
          Containers: Object.fromEntries((n.running ?? []).map((id) => [id, { Name: id }])),
        }
      },
      remove: async () => {
        this.calls.push(`remove ${name}`)
        const n = this.networks.get(name)
        if (!n) throw dockerError(404, `network ${name} not found`)
        if (n.removeFails) throw dockerError(500, 'error while removing network')
        this.networks.delete(name)
      },
    }
  }

  async listContainers(opts: {
    all?: boolean
    filters?: { network?: string[]; label?: string[]; volume?: string[] }
  }) {
    const f = opts.filters ?? {}
    if (f.network) {
      this.calls.push(`listContainers ${f.network.join(',')}`)
      const ids = f.network.flatMap((name) => [
        ...(this.networks.get(name)?.running ?? []),
        ...(opts.all ? (this.networks.get(name)?.stopped ?? []) : []),
      ])
      return ids.map((Id) => ({ Id, Labels: {} }))
    }
    return this.containers
      .filter(
        (c) =>
          (opts.all || c.State === 'running') &&
          matches(c.Labels, f.label) &&
          (!f.volume || f.volume.some((v) => c.volumes.includes(v))),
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
      update: async () => {},
      stop: async () => {
        const c = find()
        await c.stopGate
        c.State = 'exited'
      },
      remove: async (o: { force?: boolean } = {}) => {
        this.calls.push(`container.remove ${id}${o.force ? ' force' : ''}`)
        const c = find()
        if (c.removeFails) throw dockerError(500, `could not remove container ${id}: device or resource busy`)
        if (c.State === 'running' && !o.force) throw dockerError(409, 'container is running')
        this.containers = this.containers.filter((x) => x !== c)
      },
    }
  }

  getVolume(name: string) {
    return {
      inspect: async () => {
        if (!this.volumes.has(name)) throw dockerError(404, 'no such volume')
        return { Name: name, Labels: this.volumes.get(name), Driver: 'local', Options: null }
      },
      remove: async () => {
        this.calls.push(`volume.remove ${name}`)
        this.volumes.delete(name)
      },
    }
  }

  async listVolumes() {
    return {
      Volumes: [...this.volumes].map(([Name, Labels]) => ({ Name, Labels, Driver: 'local', Options: null })),
    }
  }

  async listImages() {
    return []
  }
}

const warnings: string[] = []
const log = {
  info() {},
  warn(_obj: unknown, msg: string) {
    warnings.push(msg)
  },
  debug() {},
  trace() {},
  fatal() {},
  error() {},
  child() {
    return log
  },
}
const dir = mkdtempSync(join(tmpdir(), 'panel-project-delete-'))
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), log as never)
const db = new Db(join(dir, 'space-station.db'))
const docker = new DockerHolder()
const changes: string[] = []
const app = {
  // the data dir is where Docker sees it too (no container in between)
  cfg: { port: 3000, dataDir: dir, hostDataDir: dir },
  log,
  db,
  box: new SecretBox(randomBytes(32)),
  bus: {
    change(c: { kind: string }) {
      changes.push(c.kind)
    },
  },
  settings: { get: () => null },
  docker,
  instanceId: INSTANCE,
} as unknown as App
const states = {
  get: () => null,
  inspect: async (): Promise<ContainerSnapshot | null> => null,
  details: async () => null,
}
const engine = new Engine(app, states as unknown as ContainerStates)
;(app as { engine: Engine }).engine = engine
const api = appRouter.createCaller({
  app,
  user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
  token: 't',
  ip: '127.0.0.1',
  userAgent: 'test',
  secure: false,
  reply: {} as never,
})

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

let fake: FakeDocker
beforeEach(() => {
  fake = new FakeDocker()
  docker.conn = { docker: fake } as never
  docker.error = null
  warnings.length = 0
  changes.length = 0
  vi.restoreAllMocks()
})

/** The labels ensureServiceInfra and syncNames give a project's networks. */
const ours = (project: string, name: string): Labels => ({
  ...baseLabels(INSTANCE, 'network'),
  [LABEL.network]: name,
  [LABEL.project]: project,
})

const projectRow = (slug: string) => db.get('SELECT 1 FROM projects WHERE slug = :s', { s: slug })
const serviceSlugs = (projectId: string) =>
  db
    .all<{ slug: string }>('SELECT slug FROM services WHERE project_id = :p ORDER BY position, created_at', {
      p: projectId,
    })
    .map((r) => r.slug)

const volumeMount = (volume: string) => ({
  type: 'volume' as const,
  volume,
  target: `/${volume}`,
  readOnly: false,
})
const specWith = (volumes: string[]): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'busybox:1.37' }),
  mounts: volumes.map(volumeMount),
})

let position = 0
/** A deployed service (its applied settings mount `volumes`) with a running container that mounts them. */
function addService(
  projectId: string,
  slug: string,
  volumes: string[],
  o: { draft?: string[]; container?: Partial<FakeContainer> } = {},
): string {
  const id = `svc_${slug}${randomBytes(3).toString('hex')}`
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, draft, position, created_at, updated_at)
     VALUES (:id, :p, :slug, :slug, :spec, :draft, :pos, :t, :t)`,
    {
      id,
      p: projectId,
      slug,
      spec: storeSpec(app.box, specWith(volumes)),
      draft: o.draft ? storeSpec(app.box, specWith(o.draft)) : null,
      pos: position++,
      t: Date.now(),
    },
  )
  fake.containers.push({
    Id: `c-${id}`,
    Names: [`/${slug}`],
    State: 'running',
    Labels: { ...baseLabels(INSTANCE, 'service'), [LABEL.serviceId]: id },
    volumes: volumes.map(volumeName),
    ...o.container,
  })
  return id
}

/** A volume this install created, with a file in its folder. */
function addVolume(
  volume: string,
  labels: Labels | null = { ...baseLabels(INSTANCE, 'volume'), [LABEL.volume]: volume },
) {
  const folder = join(dir, 'volumes', volume)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'file'), volume)
  fake.volumes.set(volumeName(volume), labels)
}
const volumeFolders = () =>
  readdirSync(join(dir, 'volumes'))
    .filter((n) => !n.startsWith('.'))
    .sort()

describe('projects.delete', () => {
  it('removes the project and names networks Space station created for the project', async () => {
    fake.networks.set('p-shop', { labels: ours('shop', 'p-shop') })
    fake.networks.set('p-shop_names', { labels: ours('shop', 'p-shop_names') })
    // a shared network (and its names network) a service of the project created: it belongs to its own record
    fake.networks.set('s-shop', { labels: ours('shop', 's-shop') })
    fake.networks.set('s-shop_names', { labels: ours('shop', 's-shop_names') })
    const { id } = await api.projects.create({ name: 'Shop', slug: 'shop' })
    expect(await api.projects.delete({ id, confirm: 'shop' })).toEqual({
      ok: true,
      services: [],
      removedVolumes: [],
      keptVolumes: [],
      failedVolumes: [],
    })
    expect(projectRow('shop')).toBeUndefined()
    expect([...fake.networks.keys()]).toEqual(['s-shop', 's-shop_names'])
    expect(fake.calls).toContain('remove p-shop')
    expect(fake.calls).toContain('remove p-shop_names')
    expect(fake.calls.filter((c) => c.includes('s-shop'))).toEqual([])
    expect(warnings).toEqual([])
  })

  it('keeps the precondition: a project with services is not deleted and Docker is not asked', async () => {
    fake.networks.set('p-busy', { labels: ours('busy', 'p-busy') })
    const { id } = await api.projects.create({ name: 'Busy', slug: 'busy' })
    db.run(
      `INSERT INTO services (id, project_id, slug, name, created_at, updated_at) VALUES ('svc_busy0001', :p, 'web', 'web', 1, 1)`,
      { p: id },
    )
    await expect(api.projects.delete({ id, confirm: 'busy' })).rejects.toThrow(
      /Delete the services of this project first/,
    )
    expect(projectRow('busy')).toBeDefined()
    expect(fake.calls).toEqual([])
    expect(fake.networks.has('p-busy')).toBe(true)
  })

  it('still deletes the project when Docker is unavailable, and logs that the networks stay', async () => {
    docker.conn = null
    docker.error = 'Cannot connect to the Docker daemon'
    const { id } = await api.projects.create({ name: 'Offline', slug: 'offline' })
    expect(await api.projects.delete({ id, confirm: 'offline' })).toMatchObject({ ok: true })
    expect(projectRow('offline')).toBeUndefined()
    expect(warnings).toEqual(['kept the networks of the deleted project'])
  })

  it('still deletes the project when Docker fails to remove a network', async () => {
    fake.networks.set('p-stuck', { labels: ours('stuck', 'p-stuck'), removeFails: true })
    fake.networks.set('p-stuck_names', { labels: ours('stuck', 'p-stuck_names') })
    const { id } = await api.projects.create({ name: 'Stuck', slug: 'stuck' })
    expect(await api.projects.delete({ id, confirm: 'stuck' })).toMatchObject({ ok: true })
    expect(projectRow('stuck')).toBeUndefined()
    // one failure does not keep the other network
    expect([...fake.networks.keys()]).toEqual(['p-stuck'])
    expect(warnings).toEqual(['cannot remove the network of the deleted project'])
  })
})

describe('projects.delete with its services', () => {
  it('refuses when the slug typed does not match, and deletes nothing', async () => {
    const { id } = await api.projects.create({ name: 'Typo', slug: 'typo' })
    addService(id, 'web', [])
    await expect(api.projects.delete({ id, deleteServices: true, confirm: 'typo ' })).rejects.toThrow(
      'Type typo to confirm',
    )
    expect(projectRow('typo')).toBeDefined()
    expect(serviceSlugs(id)).toEqual(['web'])
    expect(fake.calls).toEqual([])
  })

  it('refuses while a service of the project is busy, and deletes nothing', async () => {
    const { id } = await api.projects.create({ name: 'Deploying', slug: 'deploying' })
    addService(id, 'web', [])
    const api2 = addService(id, 'api', [])
    vi.spyOn(engine, 'busy').mockImplementation((serviceId) => serviceId === api2)
    await expect(api.projects.delete({ id, deleteServices: true, confirm: 'deploying' })).rejects.toThrow(
      'api is deploying or busy: try again once it is done',
    )
    expect(serviceSlugs(id)).toEqual(['web', 'api'])
    expect(fake.calls).toEqual([])
  })

  it('deletes every service, then the project, its networks and its shared variables', async () => {
    fake.networks.set('p-cascade', { labels: ours('cascade', 'p-cascade') })
    const { id } = await api.projects.create({ name: 'Cascade', slug: 'cascade' })
    db.run(`UPDATE projects SET shared_vars = :v WHERE id = :id`, {
      v: JSON.stringify({ A: { value: 'x', secret: false } }),
      id,
    })
    addService(id, 'web', ['cascade-data'])
    addService(id, 'worker', [])
    addVolume('cascade-data')

    const result = await api.projects.delete({ id, deleteServices: true, confirm: 'cascade' })

    expect(result).toEqual({
      ok: true,
      services: ['web', 'worker'],
      removedVolumes: [],
      keptVolumes: [],
      failedVolumes: [],
    })
    expect(projectRow('cascade')).toBeUndefined()
    expect(serviceSlugs(id)).toEqual([])
    expect(fake.containers).toEqual([])
    expect(fake.networks.has('p-cascade')).toBe(false)
    // without "Also delete its volumes" the volume stays, with its files
    expect(fake.volumes.has(volumeName('cascade-data'))).toBe(true)
    expect(existsSync(join(dir, 'volumes', 'cascade-data', 'file'))).toBe(true)
    // one entry for the project, after one per service
    const entries = listAudit(db, 3).map((e) => [e.action, e.target, e.detail])
    expect(entries).toEqual([
      ['project.delete', 'cascade', 'with its services web, worker'],
      ['service.delete', 'cascade/worker', ''],
      ['service.delete', 'cascade/web', ''],
    ])
    expect(changes).toContain('projects')
  })

  it('removes the volumes only its services use, even when two of them share one; keeps one another project uses', async () => {
    const { id } = await api.projects.create({ name: 'Shop', slug: 'shop2' })
    const blog = (await api.projects.create({ name: 'Blog', slug: 'blog2' })).id
    // two services of this project on one volume: the first one deleted must not keep it for the second
    addService(id, 'db', ['shop2-data', 'shop2-cache'])
    addService(id, 'api', ['shop2-data'], { draft: ['shop2-data', 'shop2-staged'] })
    addService(blog, 'pg', ['shop2-cache'])
    for (const v of ['shop2-data', 'shop2-cache', 'shop2-staged']) addVolume(v)

    const preview = await api.projects.deletePreview({ id })
    expect(preview.services.map((s) => [s.slug, s.busy])).toEqual([
      ['db', false],
      ['api', false],
    ])
    expect(preview.volumes).toEqual([
      { volume: 'shop2-data', keptBecause: null },
      { volume: 'shop2-cache', keptBecause: 'used by blog2/pg' },
    ])

    const result = await api.projects.delete({
      id,
      deleteServices: true,
      withVolumes: true,
      confirm: 'shop2',
    })

    expect(result).toMatchObject({
      services: ['db', 'api'],
      removedVolumes: ['shop2-data'],
      keptVolumes: ['shop2-cache (used by blog2/pg)'],
      failedVolumes: [],
    })
    expect([...fake.volumes.keys()].sort()).toEqual([volumeName('shop2-cache'), volumeName('shop2-staged')])
    // a mount only staged never held the service's data: that volume is not the project's to delete
    expect(volumeFolders()).toEqual(expect.arrayContaining(['shop2-cache', 'shop2-staged']))
    expect(volumeFolders()).not.toContain('shop2-data')
    // blog's service and its container are untouched
    expect(serviceSlugs(blog)).toEqual(['pg'])
    expect(fake.containers.map((c) => c.Names[0])).toEqual(['/pg'])
    expect(listAudit(db, 1)[0]).toMatchObject({
      action: 'project.delete',
      target: 'shop2',
      detail:
        'with its services db, api; with volumes: removed shop2-data; kept shop2-cache (used by blog2/pg)',
    })
    expect(changes).toContain('volumes')
  })

  it('stops at a service Docker refuses: those before it are gone, the rest and the project stay, and it says so', async () => {
    fake.networks.set('p-half', { labels: ours('half', 'p-half') })
    const { id } = await api.projects.create({ name: 'Half', slug: 'half' })
    addService(id, 'web', ['half-web'])
    addService(id, 'api', ['half-api'], { container: { removeFails: true } })
    addService(id, 'cache', [])
    addVolume('half-web')
    addVolume('half-api')

    const err = await api.projects
      .delete({ id, deleteServices: true, withVolumes: true, confirm: 'half' })
      .catch((e: unknown) => e as Error)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe(
      [
        'Could not delete the service api: could not remove container c-' +
          db.get<{ id: string }>(`SELECT id FROM services WHERE slug = 'api' AND project_id = :p`, { p: id })
            ?.id +
          ': device or resource busy',
        'Deleted web. Still there: api, cache and the project. Delete the project again to go on.',
        // the volume of api, which is still there, was not looked at: it is not reported as kept for api
        'Volumes: removed half-web.',
      ].join('\n'),
    )
    expect(projectRow('half')).toBeDefined()
    expect(serviceSlugs(id)).toEqual(['api', 'cache'])
    expect(fake.containers.map((c) => c.Names[0])).toEqual(['/api', '/cache'])
    // the volume of the service that went is gone, as with a delete of that service alone; the networks stay
    expect(fake.volumes.has(volumeName('half-web'))).toBe(false)
    expect(fake.volumes.has(volumeName('half-api'))).toBe(true)
    expect(fake.networks.has('p-half')).toBe(true)
    expect(listAudit(db, 1)[0]).toMatchObject({
      action: 'project.delete_failed',
      target: 'half',
      detail: expect.stringMatching(/^could not delete api: .*; deleted web; volumes: removed half-web$/),
    })

    // once Docker lets go, deleting again goes on from there, api's volume with it
    for (const c of fake.containers) c.removeFails = false
    expect(
      await api.projects.delete({ id, deleteServices: true, withVolumes: true, confirm: 'half' }),
    ).toMatchObject({
      services: ['api', 'cache'],
      removedVolumes: ['half-api'],
      keptVolumes: [],
    })
    expect(projectRow('half')).toBeUndefined()
    expect(fake.volumes.has(volumeName('half-api'))).toBe(false)
  })

  it('refuses without Docker while the project has services, before anything is deleted', async () => {
    const { id } = await api.projects.create({ name: 'Down', slug: 'down' })
    addService(id, 'web', [])
    docker.conn = null
    docker.error = 'Cannot connect to the Docker daemon'
    await expect(api.projects.delete({ id, deleteServices: true, confirm: 'down' })).rejects.toThrow(
      /Docker is unavailable/,
    )
    // connected once, and gone since
    docker.conn = { docker: fake } as never
    docker.unreachable = 'connect ENOENT /var/run/docker.sock'
    await expect(api.projects.delete({ id, deleteServices: true, confirm: 'down' })).rejects.toThrow(
      'Docker is unavailable: connect ENOENT /var/run/docker.sock',
    )
    docker.unreachable = null
    expect(serviceSlugs(id)).toEqual(['web'])
  })

  it('also deletes a service staged in the project while the delete runs', async () => {
    const { id } = await api.projects.create({ name: 'Late', slug: 'late' })
    addService(id, 'web', [])
    const deleteService = engine.deleteService.bind(engine)
    let added = false
    vi.spyOn(engine, 'deleteService').mockImplementation(async (...args) => {
      if (!added) {
        added = true
        db.run(
          `INSERT INTO services (id, project_id, slug, name, position, created_at, updated_at)
           VALUES ('svc_late0001', :p, 'late', 'late', 99, 1, 1)`,
          { p: id },
        )
      }
      return deleteService(...args)
    })
    expect(await api.projects.delete({ id, deleteServices: true, confirm: 'late' })).toMatchObject({
      services: ['web', 'late'],
    })
    expect(projectRow('late')).toBeUndefined()
  })

  it("runs under the project's lock: an apply asked for meanwhile waits for it, then finds the project gone", async () => {
    const { id } = await api.projects.create({ name: 'Locked', slug: 'locked' })
    const stopped = Promise.withResolvers<void>()
    addService(id, 'web', [], { container: { stopGate: stopped.promise } })
    const deleting = api.projects.delete({ id, deleteServices: true, confirm: 'locked' })
    // the service is busy now (its delete runs): the apply waits for the project's lock
    await vi.waitFor(() =>
      expect(
        engine.busy(
          db.get<{ id: string }>(`SELECT id FROM services WHERE project_id = :p`, { p: id })?.id ?? '',
        ),
      ).toBe(true),
    )
    const applying = api.changes.deploy({ projectId: id })
    let applied = false
    void applying
      .catch(() => {})
      .finally(() => {
        applied = true
      })
    await new Promise((r) => setTimeout(r, 20))
    expect(applied).toBe(false)
    stopped.resolve()
    await expect(deleting).resolves.toMatchObject({ services: ['web'] })
    await expect(applying).rejects.toThrow('Project not found')
  })
})

describe('project delete: volumes along the way, the preview and the refusals', () => {
  /** A service row whose applied settings cannot be read (as after a master key change). */
  function addUnreadable(projectId: string, slug: string): string {
    const id = `svc_${slug}${randomBytes(3).toString('hex')}`
    db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, position, created_at, updated_at)
       VALUES (:id, :p, :slug, :slug, '{not json', :pos, 1, 1)`,
      { id, p: projectId, slug, pos: position++ },
    )
    return id
  }
  const removeRow = (id: string) => db.run('DELETE FROM services WHERE id = :id', { id })

  it("removes a service's volumes right after it, so a delete cut short leaves none of them behind", async () => {
    const { id } = await api.projects.create({ name: 'Cut', slug: 'cut' })
    addService(id, 'web', ['cut-web'])
    addService(id, 'api', [])
    addVolume('cut-web')
    const deleteService = engine.deleteService.bind(engine)
    const there: boolean[] = []
    vi.spyOn(engine, 'deleteService').mockImplementation(async (...args) => {
      there.push(fake.volumes.has(volumeName('cut-web')))
      return deleteService(...args)
    })
    expect(
      await api.projects.delete({ id, deleteServices: true, withVolumes: true, confirm: 'cut' }),
    ).toMatchObject({ services: ['web', 'api'], removedVolumes: ['cut-web'], keptVolumes: [] })
    // there while web went, gone before api went: a restart in between would not leave it behind
    expect(there).toEqual([true, false])
    expect(volumeFolders()).not.toContain('cut-web')
  })

  it('removes a volume kept for a service of the project that only mounts it in its staged changes', async () => {
    const { id } = await api.projects.create({ name: 'Draft', slug: 'draftuse' })
    addService(id, 'web', ['draftuse-data'])
    // deployed without it, staged to mount it: a user of it until it is deleted too
    addService(id, 'api', [], { draft: ['draftuse-data'] })
    addVolume('draftuse-data')
    expect((await api.projects.deletePreview({ id })).volumes).toEqual([
      { volume: 'draftuse-data', keptBecause: null },
    ])
    const result = await api.projects.delete({
      id,
      deleteServices: true,
      withVolumes: true,
      confirm: 'draftuse',
    })
    expect(result).toMatchObject({ removedVolumes: ['draftuse-data'], keptVolumes: [], failedVolumes: [] })
    expect(fake.volumes.has(volumeName('draftuse-data'))).toBe(false)
  })

  it('keeps a same-named Docker volume this install did not create, and says so beforehand', async () => {
    const { id } = await api.projects.create({ name: 'Foreign', slug: 'fgn' })
    addService(id, 'web', ['fgn-data'])
    addVolume('fgn-data', null)
    expect((await api.projects.deletePreview({ id })).volumes).toEqual([
      { volume: 'fgn-data', keptBecause: 'not created by Space station' },
    ])
    const result = await api.projects.delete({ id, deleteServices: true, withVolumes: true, confirm: 'fgn' })
    expect(result).toMatchObject({
      removedVolumes: [],
      keptVolumes: ['fgn-data (not created by Space station)'],
      failedVolumes: [],
    })
    expect(fake.volumes.has(volumeName('fgn-data'))).toBe(true)
    expect(existsSync(join(dir, 'volumes', 'fgn-data', 'file'))).toBe(true)
    expect(fake.calls).not.toContain(`volume.remove ${volumeName('fgn-data')}`)
  })

  it('leaves out of the preview a volume that does not exist yet: there is nothing to remove', async () => {
    const { id } = await api.projects.create({ name: 'Pending', slug: 'pend' })
    addService(id, 'web', ['pend-data', 'pend-real'])
    addVolume('pend-real')
    expect((await api.projects.deletePreview({ id })).volumes).toEqual([
      { volume: 'pend-real', keptBecause: null },
    ])
    await api.projects.delete({ id, deleteServices: true, confirm: 'pend' })
  })

  it("keeps every volume while another project's service cannot be read, in the preview and the delete", async () => {
    const { id } = await api.projects.create({ name: 'Unknown', slug: 'unk' })
    const other = (await api.projects.create({ name: 'Broken', slug: 'unkother' })).id
    addService(id, 'web', ['unk-data'])
    addVolume('unk-data')
    const broken = addUnreadable(other, 'odd')
    try {
      expect((await api.projects.deletePreview({ id })).volumes).toEqual([
        { volume: 'unk-data', keptBecause: "another service's settings cannot be read" },
      ])
      const result = await api.projects.delete({
        id,
        deleteServices: true,
        withVolumes: true,
        confirm: 'unk',
      })
      expect(result).toMatchObject({
        services: ['web'],
        removedVolumes: [],
        keptVolumes: ["unk-data (another service's settings cannot be read)"],
      })
      expect(fake.volumes.has(volumeName('unk-data'))).toBe(true)
    } finally {
      removeRow(broken)
    }
  })

  it('refuses, before anything is deleted, while a service of the project cannot be read', async () => {
    const { id } = await api.projects.create({ name: 'Unreadable', slug: 'unread' })
    addService(id, 'web', [])
    const broken = addUnreadable(id, 'odd')
    try {
      await expect(api.projects.delete({ id, deleteServices: true, confirm: 'unread' })).rejects.toThrow(
        /The settings of service odd cannot be read/,
      )
      expect(serviceSlugs(id)).toEqual(['web', 'odd'])
      expect(projectRow('unread')).toBeDefined()
      expect(fake.calls).toEqual([])
    } finally {
      removeRow(broken)
    }
  })

  it('lists a service whose settings cannot be read in the preview, as the delete refuses it', async () => {
    const { id } = await api.projects.create({ name: 'Unreadable preview', slug: 'unreadprev' })
    addService(id, 'web', ['unreadprev-data'])
    addVolume('unreadprev-data')
    const broken = addUnreadable(id, 'odd')
    try {
      // the project page leaves it out (listServices): the dialog shows it, and why
      expect(
        (await api.projects.deletePreview({ id })).services.map((s) => [s.slug, s.busy, s.unreadable]),
      ).toEqual([
        ['web', false, null],
        ['odd', false, expect.stringMatching(/JSON|Unexpected|Expected/)],
      ])
      await expect(
        api.projects.delete({ id, deleteServices: true, withVolumes: true, confirm: 'unreadprev' }),
      ).rejects.toThrow(/The settings of service odd cannot be read/)
      expect(serviceSlugs(id)).toEqual(['web', 'odd'])
      expect(fake.volumes.has(volumeName('unreadprev-data'))).toBe(true)
    } finally {
      removeRow(broken)
    }
  })

  it('records the volumes it looks at, so the delete after one cut short still removes those it kept', async () => {
    const { id } = await api.projects.create({ name: 'Gap', slug: 'gap' })
    addService(id, 'web', ['gap-data'])
    // deployed without it, staged to mount it: it keeps the volume while it is there
    addService(id, 'api', [], { draft: ['gap-data'] })
    addVolume('gap-data')
    const recorded = () =>
      db.get<{ v: string | null }>('SELECT delete_volumes AS v FROM projects WHERE id = :id', { id })?.v
    const deleteService = engine.deleteService.bind(engine)
    const before: (string | null | undefined)[] = []
    let cut = true
    vi.spyOn(engine, 'deleteService').mockImplementation(async (serviceId, ...rest) => {
      before.push(recorded())
      // what a restart right after web went would leave: web gone, api and the project still there
      if (cut && serviceSlugs(id)[0] === 'api') {
        cut = false
        throw new Error('stopped here')
      }
      return deleteService(serviceId, ...rest)
    })
    await expect(
      api.projects.delete({ id, deleteServices: true, withVolumes: true, confirm: 'gap' }),
    ).rejects.toThrow(/Could not delete the service api: stopped here/)
    // written before the first service went
    expect(before[0]).toBe(JSON.stringify(['gap-data']))
    expect(serviceSlugs(id)).toEqual(['api'])
    expect(fake.volumes.has(volumeName('gap-data'))).toBe(true)
    expect(recorded()).toBe(JSON.stringify(['gap-data']))

    // the next delete knows of it, though no service left was deployed with it
    expect((await api.projects.deletePreview({ id })).volumes).toEqual([
      { volume: 'gap-data', keptBecause: null },
    ])
    expect(
      await api.projects.delete({ id, deleteServices: true, withVolumes: true, confirm: 'gap' }),
    ).toMatchObject({ services: ['api'], removedVolumes: ['gap-data'], keptVolumes: [], failedVolumes: [] })
    expect(fake.volumes.has(volumeName('gap-data'))).toBe(false)
    expect(volumeFolders()).not.toContain('gap-data')
    expect(projectRow('gap')).toBeUndefined()
  })

  it('does not record anything for a delete that keeps the volumes', async () => {
    const { id } = await api.projects.create({ name: 'No record', slug: 'norec' })
    addService(id, 'web', ['norec-data'])
    addService(id, 'api', [])
    addVolume('norec-data')
    const deleteService = engine.deleteService.bind(engine)
    vi.spyOn(engine, 'deleteService').mockImplementation(async (serviceId, ...rest) => {
      if (serviceSlugs(id)[0] === 'api') throw new Error('stopped here')
      return deleteService(serviceId, ...rest)
    })
    await expect(api.projects.delete({ id, deleteServices: true, confirm: 'norec' })).rejects.toThrow(
      /stopped here/,
    )
    expect(
      db.get<{ v: string | null }>('SELECT delete_volumes AS v FROM projects WHERE id = :id', { id })?.v,
    ).toBeNull()
    expect(fake.volumes.has(volumeName('norec-data'))).toBe(true)
  })

  it('marks a busy service in the preview', async () => {
    const { id } = await api.projects.create({ name: 'Busy preview', slug: 'busyprev' })
    addService(id, 'web', [])
    const worker = addService(id, 'worker', [])
    vi.spyOn(engine, 'busy').mockImplementation((serviceId) => serviceId === worker)
    expect((await api.projects.deletePreview({ id })).services.map((s) => [s.slug, s.busy])).toEqual([
      ['web', false],
      ['worker', true],
    ])
  })
})

describe('withProjectLocks', () => {
  it('runs work on the same project one after the other, and takes several projects in a fixed order', async () => {
    const order: string[] = []
    const gate = Promise.withResolvers<void>()
    const first = withProjectLocks('prj_b', async () => {
      order.push('b start')
      await gate.promise
      order.push('b end')
    })
    // both orders of the same two projects: neither waits for the other forever
    const both = withProjectLocks(['prj_b', 'prj_a'], async () => order.push('a+b'))
    const other = withProjectLocks('prj_c', async () => order.push('c'))
    await other
    expect(order).toEqual(['b start', 'c'])
    gate.resolve()
    await Promise.all([first, both])
    expect(order).toEqual(['b start', 'c', 'b end', 'a+b'])
  })
})

describe('projects.update', () => {
  it('renames the project and records what changed in the audit log; the slug stays', async () => {
    const { id } = await api.projects.create({ name: 'Old name', slug: 'renamed' })
    await api.projects.update({ id, name: 'New name', description: 'About it' })
    expect(db.get('SELECT slug, name, description FROM projects WHERE id = :id', { id })).toEqual({
      slug: 'renamed',
      name: 'New name',
      description: 'About it',
    })
    expect(listAudit(db, 1)[0]).toMatchObject({
      action: 'project.update',
      target: 'renamed',
      detail: 'name "Old name" → "New name"; description',
      actor: 'admin',
    })
    expect(changes).toContain('projects')
    // saving what is already there records nothing
    const before = listAudit(db, 1)[0]?.id
    await api.projects.update({ id, name: 'New name', description: 'About it' })
    expect(listAudit(db, 1)[0]?.id).toBe(before)
  })
})

describe('removeProjectNetworks', () => {
  it('does nothing when the networks do not exist', async () => {
    await removeProjectNetworks(app, { slug: 'gone' })
    expect(fake.calls).toEqual(['inspect p-gone', 'inspect p-gone_names'])
    expect(warnings).toEqual([])
  })

  it.each([
    ['without labels', null],
    ['created by someone else', { 'com.docker.compose.network': 'default' }],
    ['of another panel install', { ...ours('shop', 'p-shop'), [LABEL.instance]: 'another-install' }],
    ['marked as not managed', { ...ours('shop', 'p-shop'), [LABEL.managed]: 'false' }],
    ['of another project', ours('other', 'p-shop')],
    ['without a project label', { ...baseLabels(INSTANCE, 'network'), [LABEL.network]: 'p-shop' }],
  ])('keeps a same-named network %s', async (_what, labels) => {
    fake.networks.set('p-shop', { labels })
    fake.networks.set('p-shop_names', { labels })
    await removeProjectNetworks(app, { slug: 'shop' })
    expect(fake.calls.filter((c) => c.startsWith('remove') || c.startsWith('listContainers'))).toEqual([])
    expect([...fake.networks.keys()]).toEqual(['p-shop', 'p-shop_names'])
    expect(warnings).toEqual([
      'kept a network Space station did not create for this project',
      'kept a network Space station did not create for this project',
    ])
  })

  it('keeps a network a running container is on', async () => {
    fake.networks.set('p-shop', { labels: ours('shop', 'p-shop'), running: ['c1'] })
    fake.networks.set('p-shop_names', { labels: ours('shop', 'p-shop_names') })
    await removeProjectNetworks(app, { slug: 'shop' })
    expect([...fake.networks.keys()]).toEqual(['p-shop'])
    expect(warnings).toEqual(['kept the network of the deleted project: containers are on it'])
  })

  it('keeps a network a stopped container would rejoin when it starts', async () => {
    fake.networks.set('p-shop', { labels: ours('shop', 'p-shop') })
    fake.networks.set('p-shop_names', { labels: ours('shop', 'p-shop_names'), stopped: ['c2'] })
    await removeProjectNetworks(app, { slug: 'shop' })
    expect(fake.calls).toContain('listContainers p-shop_names')
    expect([...fake.networks.keys()]).toEqual(['p-shop_names'])
    expect(warnings).toEqual(['kept the network of the deleted project: containers are on it'])
  })

  it('never throws when Docker fails', async () => {
    docker.conn = {
      docker: {
        getNetwork: () => ({
          inspect: async () => {
            throw new Error('socket hang up')
          },
        }),
      },
    } as never
    await expect(removeProjectNetworks(app, { slug: 'shop' })).resolves.toBeUndefined()
    expect(warnings).toEqual([
      'cannot remove the network of the deleted project',
      'cannot remove the network of the deleted project',
    ])
  })
})

describe('networks.delete', () => {
  const sharedRow = (slug: string) => db.get('SELECT 1 FROM networks WHERE slug = :s', { s: slug })
  const createShared = async (slug: string) => {
    await api.networks.create({ slug })
    return db.get<{ id: string }>('SELECT id FROM networks WHERE slug = :s', { s: slug })?.id as string
  }

  it('removes the shared network and the names network that carries its private DNS names', async () => {
    fake.networks.set('s-cache', { labels: ours('shop', 's-cache') })
    fake.networks.set('s-cache_names', { labels: ours('shop', 's-cache_names') })
    fake.networks.set('p-shop_names', { labels: ours('shop', 'p-shop_names') })
    const id = await createShared('cache')
    expect(await api.networks.delete({ id })).toEqual({ ok: true })
    expect(sharedRow('cache')).toBeUndefined()
    expect([...fake.networks.keys()]).toEqual(['p-shop_names'])
  })

  it('keeps same-named networks another install created, and deletes the record when they are missing', async () => {
    const foreign = { ...ours('shop', 's-ext'), [LABEL.instance]: 'another-install' }
    fake.networks.set('s-ext', { labels: foreign })
    fake.networks.set('s-ext_names', { labels: foreign })
    expect(await api.networks.delete({ id: await createShared('ext') })).toEqual({ ok: true })
    expect([...fake.networks.keys()]).toEqual(['s-ext', 's-ext_names'])
    expect(fake.calls.filter((c) => c.startsWith('remove'))).toEqual([])

    expect(await api.networks.delete({ id: await createShared('none') })).toEqual({ ok: true })
    expect(sharedRow('none')).toBeUndefined()
  })
})
