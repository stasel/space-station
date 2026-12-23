import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type ServiceSpec } from '@space-station/shared'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { volumeName } from '#/core/naming.ts'
import { sealVariables, storeSpec } from '#/core/specs.ts'
import { UsageUnknownError, usage } from '#/core/usage.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// A throwaway panel database: no Docker (the Networks routes skip it without a connection; the Volumes list gets an
// empty one, and an empty volumes folder), only the records, core/usage.ts and the routers that turn its answer into
// today's strings. volumes-api.test.ts has the volumes' states.
const dir = mkdtempSync(join(tmpdir(), 'panel-usage-'))
const silent = () => {}
const log = {
  info: silent,
  warn: silent,
  error: silent,
  debug: silent,
  trace: silent,
  fatal: silent,
  child: () => log,
}
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), log as never)
const db = new Db(join(dir, 'space-station.db'))
const box = new SecretBox(randomBytes(32))
/** The server-wide variables, sealed as the settings hold them. */
let globalVars: unknown = null
/** The Docker volumes volumes.list finds: none, unless a test puts some there. */
let dockerVolumes: {
  Name: string
  Labels: Record<string, string>
  CreatedAt?: string
  Driver?: string
  Options?: Record<string, string>
}[] = []
const app = {
  // the Networks list's members have a status; no service runs here
  engine: { status: () => ({ status: 'new', active: null }) },
  // the data dir as Docker sees it is the data dir itself, in or out of a container
  cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443, dataDir: dir, hostDataDir: dir },
  log,
  db,
  box,
  bus: { change() {} },
  // the server-wide variables a volume name with references reads; none unless a test sets some
  settings: { get: (key: string) => (key === 'globalVars' ? globalVars : null) },
  docker: {
    conn: null,
    // volumes.list asks Docker for the volumes that exist: dockerVolumes, and it lists those services use
    get: () => ({ docker: { listVolumes: async () => ({ Volumes: dockerVolumes }) } }),
    requireReachable: () => {},
  },
  instanceId: 'usage-test',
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

/** The Docker volume of the volume `pg`. */
const pg = volumeName('pg')

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  dockerVolumes = []
  globalVars = null
  db.run('DELETE FROM deployments')
  db.run('DELETE FROM services')
  db.run('DELETE FROM projects')
  db.run('DELETE FROM networks')
})

const spec = (o: { shared?: string[]; volumes?: string[] } = {}): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'nginx:1' }),
  networking: { mode: 'bridge', shared: o.shared ?? [] },
  mounts: (o.volumes ?? []).map((v) => ({
    type: 'volume' as const,
    volume: v,
    target: `/${v}`,
    readOnly: false,
  })),
})

let clock = 1_000
function project(slug: string): string {
  const id = `prj_${slug}`
  db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, :t, :t)', {
    id,
    slug,
    t: clock++,
  })
  return id
}

/**
 * A service with applied settings (`spec`), staged changes (`draft`) and a current deployment (`deployed`: its
 * snapshot, or `unreadable`), each optional. Created one after another, so they list in this order.
 */
function service(
  projectId: string,
  slug: string,
  o: {
    spec?: ServiceSpec
    draft?: ServiceSpec
    deployed?: ServiceSpec | 'unreadable'
    /** The mounts the current deployment resolved its references to. */
    deployedMounts?: ServiceSpec['mounts']
    pendingDelete?: 1 | 2
  },
): string {
  const id = `svc_${projectId}_${slug}`
  const t = clock++
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, draft, pending_delete, created_at, updated_at)
     VALUES (:id, :p, :slug, :slug, :spec, :draft, :pd, :t, :t)`,
    {
      id,
      p: projectId,
      slug,
      spec: o.spec ? storeSpec(box, o.spec) : null,
      draft: o.draft ? storeSpec(box, o.draft) : null,
      pd: o.pendingDelete ?? 0,
      t,
    },
  )
  if (o.deployed) {
    const deploymentId = `dep_${id}`
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, mounts, container_name, created_at)
       VALUES (:id, :s, 1, 'active', 'apply', :spec, :mounts, :name, :t)`,
      {
        id: deploymentId,
        s: id,
        spec: o.deployed === 'unreadable' ? '{"source":42}' : storeSpec(box, o.deployed),
        mounts: o.deployedMounts ? JSON.stringify(o.deployedMounts) : null,
        name: `${slug}-1`,
        t,
      },
    )
    db.run('UPDATE services SET active_deployment_id = :d WHERE id = :id', { d: deploymentId, id })
  }
  return id
}

/** Each listed service as `label via[ leaving]`, per key. */
function brief(map: Map<string, { label: string; via: string; leaving: boolean }[]>) {
  return Object.fromEntries(
    [...map].map(([key, uses]) => [
      key,
      uses.map((u) => `${u.label} ${u.via}${u.leaving ? ' leaving' : ''}`),
    ]),
  )
}

describe('usage', () => {
  it('lists a service by its applied settings, with who it is', () => {
    const shop = project('shop')
    const id = service(shop, 'db', { spec: spec({ shared: ['data'], volumes: ['pg'] }) })
    const found = usage(app)
    const use = {
      serviceId: id,
      projectId: shop,
      projectSlug: 'shop',
      serviceSlug: 'db',
      label: 'shop/db',
      via: 'applied',
      leaving: false,
    }
    expect(found.networks).toEqual(new Map([['data', [use]]]))
    expect(found.volumes).toEqual(new Map([['pg', [use]]]))
  })

  it('tells applied, staged only and current deployment only apart', () => {
    const shop = project('shop')
    // a new service: staged, never applied, never deployed
    service(shop, 'new', { draft: spec({ shared: ['data'], volumes: ['pg'] }) })
    // applied, but its first deploy never got a container
    service(shop, 'failed', { spec: spec({ shared: ['data'], volumes: ['pg'] }) })
    // its applied settings dropped both, and that deploy failed: the current deployment still has them
    service(shop, 'old', { spec: spec(), deployed: spec({ shared: ['data'], volumes: ['pg'] }) })
    // a staged edit adds them to a running service
    service(shop, 'adds', {
      spec: spec(),
      draft: spec({ shared: ['data'], volumes: ['pg'] }),
      deployed: spec(),
    })
    const found = usage(app)
    const expected = [
      'shop/new staged',
      'shop/failed applied',
      'shop/old deployment leaving',
      'shop/adds staged',
    ]
    expect(brief(found.networks)).toEqual({ data: expected })
    expect(brief(found.volumes)).toEqual({ pg: expected })
  })

  it('lists a service once per network and volume, for the strongest reason', () => {
    const shop = project('shop')
    const both = spec({ shared: ['data', 'data'], volumes: ['pg', 'pg'] })
    // in the applied settings, the staged ones and the current deployment
    service(shop, 'all', {
      spec: both,
      draft: { ...both, source: { type: 'image', image: 'nginx:2' } },
      deployed: both,
    })
    // applied and deployed, but a staged edit detaches it
    service(shop, 'detach', { spec: both, draft: spec(), deployed: both })
    // applied and deployed, and the service is staged for deletion
    service(shop, 'gone', { spec: both, deployed: both, pendingDelete: 1 })
    // the staged edit adds back what the failed deploy's settings dropped: staged, and staying
    service(shop, 'back', { spec: spec(), draft: both, deployed: both })
    const expected = [
      'shop/all applied',
      'shop/detach applied leaving',
      'shop/gone applied leaving',
      'shop/back staged',
    ]
    const found = usage(app)
    expect(brief(found.networks)).toEqual({ data: expected })
    expect(brief(found.volumes)).toEqual({ pg: expected })
  })

  it('lists what a staged edit adds to a service staged for deletion, as leaving', async () => {
    const shop = project('shop')
    const adds = spec({ shared: ['data'], volumes: ['pg'] })
    // the staged edit adds both, then the service is staged for deletion: the apply drops the edit unapplied
    service(shop, 'gone', { spec: spec(), draft: adds, deployed: spec(), pendingDelete: 1 })
    // the same, while its current deployment still has both (the applied settings dropped them)
    service(shop, 'old', { spec: spec(), draft: adds, deployed: adds, pendingDelete: 2 })
    // never deployed, and its delete is staged with its volumes
    service(shop, 'new', { spec: spec(), draft: adds, pendingDelete: 2 })
    const expected = ['shop/gone staged leaving', 'shop/old staged leaving', 'shop/new staged leaving']
    const found = usage(app)
    expect(brief(found.networks)).toEqual({ data: expected })
    expect(brief(found.volumes)).toEqual({ pg: expected })
    // undoing the delete brings the staged edit back, so a removal is still refused while it is staged
    await expect(api.volumes.delete({ volume: 'pg', confirm: 'pg' })).rejects.toThrow(
      'Detach it first from: shop/gone, shop/old, shop/new',
    )
  })

  it('keys volumes by their name: one volume of the server, which services of every project share', () => {
    const shop = project('shop')
    const blog = project('blog')
    service(shop, 'db', { spec: spec({ shared: ['data'], volumes: ['data'] }) })
    service(blog, 'db', { spec: spec({ shared: ['data'], volumes: ['data', 'blog-only'] }) })
    const found = usage(app)
    expect(brief(found.volumes)).toEqual({
      data: ['shop/db applied', 'blog/db applied'],
      'blog-only': ['blog/db applied'],
    })
    // like a shared network, which is one for every project
    expect(brief(found.networks)).toEqual({ data: ['shop/db applied', 'blog/db applied'] })
  })

  it('names a volume with references by the one it resolves to, applied, staged and deployed each as its own', () => {
    globalVars = sealVariables(box, {
      MEDIA: { value: 'media', secret: false, buildArg: false },
      NEXT: { value: 'media2', secret: false, buildArg: false },
    })
    const shop = project('shop')
    const at = (volume: string): ServiceSpec['mounts'] => [
      { type: 'volume', volume, target: '/m', readOnly: false },
    ]
    const mounting = (volume: string): ServiceSpec => ({ ...spec(), mounts: at(volume) })
    service(shop, 'app', { spec: mounting('${{global.MEDIA}}') })
    service(shop, 'next', { spec: spec(), draft: mounting('${{global.NEXT}}-${{SPACE_STATION_SERVICE}}') })
    // deployed while the variable said otherwise: the deployment's resolved mounts say which volume it has
    service(shop, 'old', {
      spec: spec(),
      deployed: mounting('${{global.MEDIA}}'),
      deployedMounts: at('media-before'),
    })
    // one that does not resolve names no volume, and the rest is still listed
    service(shop, 'bad', { spec: mounting('${{global.MISSING}}') })
    expect(brief(usage(app).volumes)).toEqual({
      media: ['shop/app applied'],
      'media2-next': ['shop/next staged'],
      'media-before': ['shop/old deployment leaving'],
    })
  })

  it('leaves out what nobody uses: bind mounts, a service using nothing', () => {
    const shop = project('shop')
    service(shop, 'web', {
      spec: { ...spec(), mounts: [{ type: 'bind', source: '/srv/web', target: '/web', readOnly: true }] },
    })
    const found = usage(app)
    expect(found.networks).toEqual(new Map())
    expect(found.volumes).toEqual(new Map())
  })

  it("lists the project network's members by project: services in bridge mode, not those on the host's network", () => {
    const shop = project('shop')
    const blog = project('blog')
    const host = { ...spec(), networking: { mode: 'host' as const, shared: [] } }
    service(shop, 'api', { spec: spec() })
    // on the host's network: never on the project network
    service(shop, 'vpn', { spec: host })
    // a staged switch to the host's network leaves it; a staged switch away from it joins it
    service(shop, 'moves', { spec: spec(), draft: host, deployed: spec() })
    service(shop, 'joins', { spec: host, draft: spec() })
    service(blog, 'web', { draft: spec() })
    service(blog, 'old', { spec: spec(), pendingDelete: 1 })
    expect(brief(usage(app).projectNetworks)).toEqual({
      [shop]: ['shop/api applied', 'shop/moves applied leaving', 'shop/joins staged'],
      [blog]: ['blog/web staged', 'blog/old applied leaving'],
    })
  })

  it('in strict mode, fails on a service whose current deployment cannot be read; otherwise goes by its settings', () => {
    const shop = project('shop')
    service(shop, 'api', { spec: spec({ shared: ['data'] }), deployed: 'unreadable' })
    expect(brief(usage(app).networks)).toEqual({ data: ['shop/api applied'] })
    const message =
      'The current deployment of shop/api cannot be read, so Space station cannot tell what it uses'
    expect(() => usage(app, { strict: true })).toThrow(UsageUnknownError)
    expect(() => usage(app, { strict: true })).toThrow(message)
  })

  it('in strict mode, fails on a service whose settings cannot be read; otherwise leaves it out', () => {
    const shop = project('shop')
    service(shop, 'ok', { spec: spec({ shared: ['data'] }) })
    const broken = service(shop, 'api', { spec: spec({ shared: ['data'] }) })
    db.run('UPDATE services SET spec = :s WHERE id = :id', { s: '{"source":42}', id: broken })
    expect(brief(usage(app).networks)).toEqual({ data: ['shop/ok applied'] })
    expect(() => usage(app, { strict: true })).toThrow(UsageUnknownError)
    expect(() => usage(app, { strict: true })).toThrow(
      'The settings of service api cannot be read, so Space station cannot tell what it uses',
    )
  })
})

describe('the Networks and Volumes routes', () => {
  function network(slug: string): string {
    const id = `net_${slug.padEnd(10, '0')}`
    db.run('INSERT INTO networks (id, slug, created_at) VALUES (:id, :slug, 1)', { id, slug })
    return id
  }

  it('name the services as before: project/service, "(current deployment)" when only that uses it', async () => {
    const shop = project('shop')
    const blog = project('blog')
    service(shop, 'api', { spec: spec({ shared: ['data'], volumes: ['pg'] }) })
    service(blog, 'web', { spec: spec(), deployed: spec({ shared: ['data'] }) })
    service(shop, 'new', { draft: spec({ shared: ['data'], volumes: ['pg'] }) })
    const id = network('data')
    network('idle')
    const users = ['shop/api', 'blog/web (current deployment)', 'shop/new']
    expect((await api.networks.list()).map((n) => [n.slug, n.services])).toEqual([
      ['data', users],
      ['idle', []],
    ])
    await expect(api.networks.delete({ id })).rejects.toThrow(`Detach it first from: ${users.join(', ')}`)
    service(blog, 'db', { spec: spec({ volumes: ['pg'] }) })
    // with who uses it, for links: the project and service of each, and why it is listed
    const [listed, ...more] = await api.volumes.list()
    expect(more).toEqual([])
    expect(listed).toMatchObject({ volume: 'pg', dockerName: pg, state: 'pending', createdAt: null })
    expect(listed?.users.map((u) => [u.projectSlug, u.serviceSlug, u.via])).toEqual([
      ['shop', 'api', 'applied'],
      ['shop', 'new', 'staged'],
      ['blog', 'db', 'applied'],
    ])
    await expect(api.volumes.delete({ volume: 'pg', confirm: 'pg' })).rejects.toThrow(
      'Detach it first from: shop/api, shop/new, blog/db',
    )
    // by the volume's name, as mounts name it: a Docker volume name is not one
    await expect(api.volumes.delete({ volume: pg, confirm: pg })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })
  })

  it('list the Docker volumes of volumes, not those made under another prefix or of the proxy', async () => {
    const shop = project('shop')
    service(shop, 'db', { spec: spec({ volumes: ['pg'] }) })
    const ours = (role: string, more: Record<string, string> = {}) => ({
      'space-station.managed': 'true',
      'space-station.instance': 'usage-test',
      'space-station.role': role,
      ...more,
    })
    /** A Docker volume of this install, bound to the volume's folder. */
    const bound = (volume: string) => ({
      Labels: ours('volume', { 'space-station.volume': volume }),
      Driver: 'local',
      Options: { type: 'none', o: 'bind', device: join(dir, 'volumes', volume) },
    })
    dockerVolumes = [
      // made for pg under another SPACE_STATION_DOCKER_PREFIX: not the Docker volume this install mounts
      { Name: 'another-prefix_pg', ...bound('pg') },
      { Name: pg, ...bound('pg'), CreatedAt: '2026-12-01T10:00:00Z' },
      { Name: volumeName('idle'), ...bound('idle') },
      { Name: 'space-station-caddy-data', Labels: ours('caddy') },
    ]
    for (const v of ['pg', 'idle']) mkdirSync(join(dir, 'volumes', v), { recursive: true })
    try {
      expect(
        (await api.volumes.list()).map((v) => [v.volume, v.state, v.createdAt, v.users.map((u) => u.label)]),
      ).toEqual([
        ['idle', 'ready', null, []],
        ['pg', 'ready', Date.parse('2026-12-01T10:00:00Z'), ['shop/db']],
      ])
    } finally {
      rmSync(join(dir, 'volumes'), { recursive: true, force: true })
    }
  })

  it('refuse a delete with the same message and code when a current deployment cannot be read', async () => {
    const shop = project('shop')
    service(shop, 'api', { spec: spec(), deployed: 'unreadable' })
    const id = network('data')
    const message =
      'The current deployment of shop/api cannot be read, so Space station cannot tell what it uses'
    await expect(api.networks.delete({ id })).rejects.toMatchObject({ code: 'BAD_REQUEST', message })
    await expect(api.volumes.delete({ volume: 'pg', confirm: 'pg' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message,
    })
    // the lists still load
    expect((await api.networks.list()).map((n) => n.services)).toEqual([[]])
    expect(db.get('SELECT slug FROM networks WHERE id = :id', { id })).toEqual({ slug: 'data' })
  })
})
