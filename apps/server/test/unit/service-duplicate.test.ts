import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type ServiceSpec, sameSpec } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { getProject, getService, listServices, saveDraft } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { stagedSummary } from '#/engine/apply.ts'
import { Engine } from '#/engine/engine.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'
import { copyDefaults, copyName, copySlug, copyVolumes } from '../../../web/src/lib/duplicate-service.ts'

// Duplicating a service (services.duplicate): the copy is a new staged service with what the original's sheet shows
// (its staged settings, else its applied ones), secret values included, next to it on the page; its slug is checked
// as a new service's is; its volumes are the original's unless renamed; it is audited; and the review's regular
// checks refuse what it still shares with the original (a hostname). A copy in another project: the original stays,
// and the target's review checks the copy there. Also the names the Duplicate dialog suggests
// (apps/web/src/lib/duplicate-service.ts). A throwaway database; Docker is a stub that lists no containers.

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
}

const DOMAIN = 'dom_dup0000001'

let dir: string
let app: App
let api: ReturnType<typeof appRouter.createCaller>
let clock: number
let ids: number

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'panel-service-duplicate-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  app = {
    cfg: { caddyHttpPort: 80, caddyHttpsPort: 443, port: 3000 },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus: { change() {}, deploymentDone() {} },
    settings: new Settings(db),
    docker: new DockerHolder(),
    instanceId: 'service-duplicate',
  } as unknown as App
  app.engine = new Engine(app, { get: () => null } as never)
  app.docker.conn = { docker: { listContainers: async () => [] } } as never
  api = appRouter.createCaller({
    app,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '192.168.1.20',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  })
  clock = 1_000
  ids = 0
  db.run(
    `INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES (:id, 'example.com', 'internal', 1, 1)`,
    { id: DOMAIN },
  )
})

afterEach(() => {
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
})

const nextId = (prefix: string) => `${prefix}_${String(++ids).padStart(10, '0')}`

function addProject(slug: string): string {
  const id = nextId('prj')
  app.db.run(
    'INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, :t, :t)',
    { id, slug, t: ++clock },
  )
  return id
}

/** A service at the end of the project: applied settings (`spec`), staged ones (`draft`), or both. */
function addService(
  projectId: string,
  slug: string,
  opts: { spec?: ServiceSpec; draft?: ServiceSpec; icon?: string; iconColor?: string; position?: number },
): string {
  const id = nextId('svc')
  const position =
    opts.position ??
    (app.db.get<{ n: number }>(
      'SELECT COALESCE(MAX(position), 0) + 1 AS n FROM services WHERE project_id = :p',
      {
        p: projectId,
      },
    )?.n as number)
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, icon, icon_color, spec, position, created_at, updated_at)
     VALUES (:id, :p, :slug, :name, :icon, :color, :spec, :pos, :t, :t)`,
    {
      id,
      p: projectId,
      slug,
      name: slug.toUpperCase(),
      icon: opts.icon ?? '',
      color: opts.iconColor ?? '',
      spec: opts.spec ? storeSpec(app.box, opts.spec) : null,
      pos: position,
      t: ++clock,
    },
  )
  if (opts.draft) saveDraft(app, id, opts.draft)
  return id
}

/** Every setting set to something other than its default, a secret variable and a reference included. */
const full = (over: Partial<ServiceSpec> = {}): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'postgres:17' }),
  variables: {
    POSTGRES_PASSWORD: { value: 's3cret-value', secret: true, buildArg: false },
    POSTGRES_DB: { value: 'app', secret: false, buildArg: false },
    URL: { value: 'postgres://${{POSTGRES_DB}}', secret: false, buildArg: false },
  },
  ports: [{ containerPort: 5432, protocol: 'tcp', hostPort: 15432, hostIp: '127.0.0.1' }],
  routes: [{ domainId: DOMAIN, subdomain: 'db', containerPort: 8080, bufferRequests: false, http3: true }],
  mounts: [
    { type: 'volume', volume: 'db-data', target: '/var/lib/postgresql/data', readOnly: false },
    { type: 'volume', volume: 'shared-config', target: '/etc/conf', readOnly: true },
    { type: 'bind', source: '/srv/backups', target: '/backups', readOnly: false },
  ],
  networking: { mode: 'bridge', shared: [] },
  deploy: { ...defaultSpec({ type: 'image', image: 'x' }).deploy, command: ['postgres', '-c', 'fsync=off'] },
  resources: { ...defaultSpec({ type: 'image', image: 'x' }).resources, memoryMb: 512, cpus: 1.5 },
  advanced: {
    ...defaultSpec({ type: 'image', image: 'x' }).advanced,
    capAdd: ['NET_ADMIN'],
    groupAdd: ['dialout'],
  },
  ...over,
})

const must = <T>(v: T | null | undefined): T => {
  if (v === null || v === undefined) throw new Error('missing')
  return v
}
const slugsOf = (projectId: string) => listServices(app, projectId).map((s) => s.slug)

describe('services.duplicate', () => {
  it('stages a copy of a deployed service with every setting, secret values included, next to it', async () => {
    const p = addProject('shop')
    addService(p, 'web', { spec: defaultSpec({ type: 'image', image: 'nginx:alpine' }) })
    const db = addService(p, 'db', { spec: full(), icon: 'database', iconColor: 'teal' })
    addService(p, 'worker', { spec: defaultSpec({ type: 'image', image: 'busybox' }) })

    const r = await api.services.duplicate({ id: db, name: 'DB copy', slug: 'db-copy' })
    expect(r.slug).toBe('db-copy')
    const copy = must(getService(app, r.id))
    // a new service: nothing applied, everything staged
    expect(copy.spec).toBeNull()
    expect(sameSpec(must(copy.draft), full())).toBe(true)
    expect(copy.draft?.variables.POSTGRES_PASSWORD).toEqual({
      value: 's3cret-value',
      secret: true,
      buildArg: false,
    })
    expect(copy.draft?.variables.URL?.value).toBe('postgres://${{POSTGRES_DB}}')
    expect([copy.name, copy.icon, copy.iconColor, copy.pendingDelete]).toEqual([
      'DB copy',
      'database',
      'teal',
      0,
    ])
    expect(slugsOf(p)).toEqual(['web', 'db', 'db-copy', 'worker'])
    // the original is left as it was
    const original = must(getService(app, db))
    expect([original.draft, sameSpec(must(original.spec), full())]).toEqual([null, true])
  })

  it('copies the staged settings of a deployed service, and a service never deployed', async () => {
    const p = addProject('shop')
    const staged = full({ source: { type: 'image', image: 'postgres:18' } })
    const db = addService(p, 'db', { spec: full(), draft: staged })
    const r = await api.services.duplicate({ id: db, name: 'Next', slug: 'next' })
    expect(sameSpec(must(getService(app, r.id)?.draft), staged)).toBe(true)

    const fresh = addService(p, 'fresh', { draft: full({ ports: [] }) })
    const again = await api.services.duplicate({ id: fresh, name: 'Fresh 2', slug: 'fresh-2' })
    expect(sameSpec(must(getService(app, again.id)?.draft), full({ ports: [] }))).toBe(true)
    // so is a copy of a copy, and the slug defaults to the name's
    const third = await api.services.duplicate({ id: again.id, name: 'Fresh three' })
    expect(third.slug).toBe('fresh-three')
    expect(slugsOf(p)).toEqual(['db', 'next', 'fresh', 'fresh-2', 'fresh-three'])
  })

  it('copies a service staged for deletion, without its deletion', async () => {
    const p = addProject('shop')
    const db = addService(p, 'db', { spec: full() })
    app.db.run('UPDATE services SET pending_delete = 2 WHERE id = :id', { id: db })
    const r = await api.services.duplicate({ id: db, name: 'Db 2', slug: 'db-2' })
    expect(must(getService(app, r.id)).pendingDelete).toBe(0)
  })

  it('places the copy right after the original when positions tie', async () => {
    const p = addProject('shop')
    // rows from before positions were set all have 0: the page orders them by creation
    const a = addService(p, 'a', { spec: full({ routes: [], ports: [] }), position: 0 })
    addService(p, 'b', { spec: full({ routes: [], ports: [] }), position: 0 })
    await api.services.duplicate({ id: a, name: 'A copy', slug: 'a-copy' })
    expect(slugsOf(p)).toEqual(['a', 'a-copy', 'b'])
  })

  it('refuses a slug a new service could not have, and stages nothing then', async () => {
    const p = addProject('shop')
    const db = addService(p, 'db', { spec: full() })
    addService(p, 'cache', { spec: full({ routes: [], ports: [] }) })
    const other = addProject('shop-db')
    addService(other, 'copy', { spec: full({ routes: [], ports: [] }) })
    await expect(api.services.duplicate({ id: db, name: 'Cache', slug: 'cache' })).rejects.toThrow(
      'This project already has a service called "cache"',
    )
    await expect(api.services.duplicate({ id: db, name: 'Shared', slug: 'shared' })).rejects.toThrow(
      'is reserved',
    )
    // shop-db-copy-1 would be the container of both
    await expect(api.services.duplicate({ id: db, name: 'DB copy', slug: 'db-copy' })).rejects.toThrow(
      'would clash with service copy of project shop-db',
    )
    expect(slugsOf(p)).toEqual(['db', 'cache'])
    expect(listAudit(app.db, 10).filter((e) => e.action === 'service.stage_duplicate')).toEqual([])
  })

  it('counts the slug of a service whose settings cannot be read as taken', async () => {
    const p = addProject('shop')
    const db = addService(p, 'db', { spec: full({ routes: [], ports: [] }) })
    const broken = addService(p, 'cache', { spec: full({ routes: [], ports: [] }) })
    const other = addProject('shop-db')
    const copy = addService(other, 'copy', { spec: full({ routes: [], ports: [] }) })
    for (const id of [broken, copy])
      app.db.run("UPDATE services SET spec = 'not json' WHERE id = :id", { id })
    expect(slugsOf(p)).toEqual(['db'])
    await expect(api.services.duplicate({ id: db, name: 'Cache', slug: 'cache' })).rejects.toThrow(
      'This project already has a service called "cache"',
    )
    await expect(api.services.duplicate({ id: db, name: 'DB copy', slug: 'db-copy' })).rejects.toThrow(
      'would clash with service copy of project shop-db',
    )
  })

  it('mounts the same volumes, or renamed ones; host folders stay as they are', async () => {
    const p = addProject('shop')
    const db = addService(p, 'db', { spec: full() })
    const same = await api.services.duplicate({ id: db, name: 'Same', slug: 'same' })
    expect(must(getService(app, same.id)?.draft).mounts).toEqual(full().mounts)

    const renamed = await api.services.duplicate({
      id: db,
      name: 'Own',
      slug: 'own',
      volumes: { 'db-data': 'own-data' },
    })
    expect(must(getService(app, renamed.id)?.draft).mounts).toEqual([
      { type: 'volume', volume: 'own-data', target: '/var/lib/postgresql/data', readOnly: false },
      { type: 'volume', volume: 'shared-config', target: '/etc/conf', readOnly: true },
      { type: 'bind', source: '/srv/backups', target: '/backups', readOnly: false },
    ])
    await expect(
      api.services.duplicate({ id: db, name: 'Bad', slug: 'bad', volumes: { 'not-mounted': 'x' } }),
    ).rejects.toThrow('db does not mount a volume called not-mounted')
  })

  it('is audited by the copy, from which service', async () => {
    const p = addProject('shop')
    const db = addService(p, 'db', { spec: full() })
    await api.services.duplicate({ id: db, name: 'DB copy', slug: 'db-copy' })
    const [row] = listAudit(app.db, 1)
    expect(row && { ...row, id: undefined, at: undefined }).toEqual({
      id: undefined,
      at: undefined,
      actor: 'admin',
      action: 'service.stage_duplicate',
      target: 'shop/db-copy',
      detail: 'from db',
      ip: '192.168.1.20',
    })
  })

  it("leaves port mappings and HTTP addresses to the review's checks, which refuse what the original holds", async () => {
    const p = addProject('shop')
    const db = addService(p, 'db', { spec: full() })
    const r = await api.services.duplicate({ id: db, name: 'DB copy', slug: 'db-copy' })
    const summary = await stagedSummary(app, { id: p, slug: 'shop' } as never)
    const item = must(summary.items.find((i) => i.serviceId === r.id))
    expect(item.kind).toBe('create')
    expect(item.errors.join('\n')).toContain('db.example.com is already used by shop/db')
    // and it shares the original's volumes, which is said too
    expect(item.warnings.map((w) => w.message)).toContain(
      'Volume db-data is also mounted by db: they read and write the same files',
    )
  })
})

const summaryOf = async (projectId: string) => stagedSummary(app, must(getProject(app, projectId)))

describe('services.duplicate to another project', () => {
  it('stages the copy there, last, placed by the page, with the slug checked against that project', async () => {
    const shop = addProject('shop')
    const blog = addProject('blog')
    addService(blog, 'web', { spec: defaultSpec({ type: 'image', image: 'nginx:alpine' }) })
    addService(blog, 'cache', { spec: defaultSpec({ type: 'image', image: 'redis:8' }) })
    const db = addService(shop, 'db', { spec: full() })
    app.db.run('UPDATE services SET canvas_x = 10, canvas_y = 20 WHERE id = :id', { id: db })

    // a slug the target has is refused, whatever the original's project has
    await expect(
      api.services.duplicate({ id: db, name: 'Cache', slug: 'cache', projectId: blog }),
    ).rejects.toThrow('This project already has a service called "cache"')
    // the original's own slug is free there
    const r = await api.services.duplicate({ id: db, name: 'DB', slug: 'db', projectId: blog })
    expect(r).toEqual({ id: r.id, slug: 'db', projectSlug: 'blog' })
    const copy = must(getService(app, r.id))
    expect([copy.projectId, copy.canvas, copy.pendingDelete]).toEqual([blog, null, 0])
    expect(sameSpec(must(copy.draft), full())).toBe(true)
    expect(slugsOf(blog)).toEqual(['web', 'cache', 'db'])
    expect(slugsOf(shop)).toEqual(['db'])
    // a copy: the original is left as it is
    expect(must(getService(app, db)).pendingDelete).toBe(0)
    const [row] = listAudit(app.db, 1)
    expect([row?.action, row?.target, row?.detail]).toEqual([
      'service.stage_duplicate',
      'blog/db',
      'from shop/db',
    ])
  })

  it('warns, without refusing, when the copy shares a volume with the original', async () => {
    const shop = addProject('shop')
    const blog = addProject('blog')
    const db = addService(shop, 'db', { spec: full({ ports: [], routes: [] }) })
    // no volume renames: both would run on the volume, which may be on purpose
    const r = await api.services.duplicate({ id: db, name: 'DB', slug: 'db', projectId: blog })
    const item = must((await summaryOf(blog)).items.find((i) => i.serviceId === r.id))
    expect(item.errors).toEqual([])
    expect(item.warnings.map((w) => w.message)).toContain(
      'Volume db-data is also mounted by shop/db: they read and write the same files',
    )
  })

  it("resolves the copy's references in the target, whose review refuses one that does not resolve", async () => {
    const shop = addProject('shop')
    const blog = addProject('blog')
    addService(shop, 'cache', { spec: defaultSpec({ type: 'image', image: 'redis:8' }) })
    const api_ = addService(shop, 'api', {
      spec: {
        ...defaultSpec({ type: 'image', image: 'nginx:alpine' }),
        variables: {
          CACHE: { value: 'redis://${{cache.SPACE_STATION_PRIVATE_DOMAIN}}', secret: false, buildArg: false },
        },
      },
    })
    const r = await api.services.duplicate({ id: api_, name: 'API', slug: 'api', projectId: blog })
    const item = must((await summaryOf(blog)).items.find((i) => i.serviceId === r.id))
    expect(item.errors.join('\n')).toContain('CACHE')
  })
})

describe('the names the Duplicate dialog suggests', () => {
  it("keeps the original's name and slug in another project when they are free there", () => {
    const none = { names: new Set<string>(), slugs: new Set<string>() }
    expect(copyDefaults({ name: 'API', slug: 'api' }, none, false)).toEqual({ name: 'API', slug: 'api' })
    expect(
      copyDefaults({ name: 'API', slug: 'api' }, { names: new Set(['API']), slugs: new Set(['api']) }, false),
    ).toEqual({ name: 'API copy', slug: 'api-copy' })
    // in its own project a copy is always called one
    expect(
      copyDefaults({ name: 'API', slug: 'api' }, { names: new Set(['API']), slugs: new Set(['api']) }, true),
    ).toEqual({ name: 'API copy', slug: 'api-copy' })
  })

  it('calls a copy "<name> copy", and numbers a copy of a copy', () => {
    expect(copyName('API')).toBe('API copy')
    expect(copyName('API', new Set(['API copy']))).toBe('API copy 2')
    expect(copyName('API copy', new Set(['API copy', 'API copy 2']))).toBe('API copy 3')
    expect(copyName('x'.repeat(64))).toHaveLength(64)
  })

  it('suggests a free slug of at most 32 characters', () => {
    expect(copySlug('api', new Set(['api']))).toBe('api-copy')
    expect(copySlug('api-copy', new Set(['api', 'api-copy']))).toBe('api-copy-2')
    expect(copySlug('api-copy-2', new Set(['api', 'api-copy', 'api-copy-2']))).toBe('api-copy-3')
    const long = copySlug('a'.repeat(32), new Set())
    expect([long.length <= 32, long.endsWith('-copy')]).toEqual([true, true])
  })

  it("names new volumes after the copy's slug, never one the server has", () => {
    expect(copyVolumes(['api-data', 'pgdata', 'api'], 'api', 'api-copy', new Set(['api-copy-data']))).toEqual(
      {
        'api-data': 'api-copy-data-2',
        pgdata: 'api-copy-pgdata',
        api: 'api-copy',
      },
    )
    const names = Object.values(
      copyVolumes(['a'.repeat(32), 'b'.repeat(32)], 'svc', 'c'.repeat(30), new Set()),
    )
    expect(new Set(names).size).toBe(2)
    for (const n of names) expect(n).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/)
  })
})
