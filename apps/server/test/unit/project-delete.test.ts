import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import { removeProjectNetworks } from '#/engine/infra.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// Deleting a project removes its project and names networks, but only those this install created for it and only
// while no container is on them; Docker trouble never fails the delete. A throwaway database and a fake Docker.

const INSTANCE = 'project-delete-test'
type Labels = Record<string, string>
const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })

interface FakeNetwork {
  labels: Labels | null
  /** Running containers, as network inspect lists them. */
  running?: string[]
  /** Stopped or created containers that have the network in their settings. */
  stopped?: string[]
  removeFails?: boolean
}

class FakeDocker {
  calls: string[] = []
  networks = new Map<string, FakeNetwork>()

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

  async listContainers(opts: { all?: boolean; filters?: { network?: string[] } }) {
    this.calls.push(`listContainers ${opts.filters?.network?.join(',')}`)
    const ids = (opts.filters?.network ?? []).flatMap((name) => [
      ...(this.networks.get(name)?.running ?? []),
      ...(opts.all ? (this.networks.get(name)?.stopped ?? []) : []),
    ])
    return ids.map((Id) => ({ Id, Labels: {} }))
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
const app = {
  cfg: { port: 3000 },
  log,
  db,
  box: new SecretBox(randomBytes(32)),
  bus: { change() {} },
  settings: { get: () => null },
  docker,
  instanceId: INSTANCE,
  engine: { status: () => ({ status: 'online', active: null, container: null }) },
} as unknown as App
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
  warnings.length = 0
})

/** The labels ensureServiceInfra and syncNames give a project's networks. */
const ours = (project: string, name: string): Labels => ({
  ...baseLabels(INSTANCE, 'network'),
  [LABEL.network]: name,
  [LABEL.project]: project,
})

const projectRow = (slug: string) => db.get('SELECT 1 FROM projects WHERE slug = :s', { s: slug })

describe('projects.delete', () => {
  it('removes the project and names networks Space station created for the project', async () => {
    fake.networks.set('p-shop', { labels: ours('shop', 'p-shop') })
    fake.networks.set('p-shop_names', { labels: ours('shop', 'p-shop_names') })
    // a shared network (and its names network) a service of the project created: it belongs to its own record
    fake.networks.set('s-shop', { labels: ours('shop', 's-shop') })
    fake.networks.set('s-shop_names', { labels: ours('shop', 's-shop_names') })
    const { id } = await api.projects.create({ name: 'Shop', slug: 'shop' })
    expect(await api.projects.delete({ id })).toEqual({ ok: true })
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
    await expect(api.projects.delete({ id })).rejects.toThrow(/Delete the services of this project first/)
    expect(projectRow('busy')).toBeDefined()
    expect(fake.calls).toEqual([])
    expect(fake.networks.has('p-busy')).toBe(true)
  })

  it('still deletes the project when Docker is unavailable, and logs that the networks stay', async () => {
    docker.conn = null
    docker.error = 'Cannot connect to the Docker daemon'
    const { id } = await api.projects.create({ name: 'Offline', slug: 'offline' })
    expect(await api.projects.delete({ id })).toEqual({ ok: true })
    expect(projectRow('offline')).toBeUndefined()
    expect(warnings).toEqual(['kept the networks of the deleted project'])
  })

  it('still deletes the project when Docker fails to remove a network', async () => {
    fake.networks.set('p-stuck', { labels: ours('stuck', 'p-stuck'), removeFails: true })
    fake.networks.set('p-stuck_names', { labels: ours('stuck', 'p-stuck_names') })
    const { id } = await api.projects.create({ name: 'Stuck', slug: 'stuck' })
    expect(await api.projects.delete({ id })).toEqual({ ok: true })
    expect(projectRow('stuck')).toBeUndefined()
    // one failure does not keep the other network
    expect([...fake.networks.keys()]).toEqual(['p-stuck'])
    expect(warnings).toEqual(['cannot remove the network of the deleted project'])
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
