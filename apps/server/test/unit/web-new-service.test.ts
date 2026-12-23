import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_PORTS, MAX_ROUTES, SLUG_HINT } from '@space-station/shared'
import { afterAll, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { getService, listServices } from '#/core/records.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'
import { type MountRow, mountRowsFor, serviceSlugProblem } from '../../../web/src/lib/new-service.ts'

// A throwaway panel database: no Docker, no HTTP, only the routers and records.
const dir = mkdtempSync(join(tmpdir(), 'panel-web-new-service-'))
const log = {
  info() {},
  warn() {},
  debug() {},
  trace() {},
  fatal() {},
  error() {},
  child() {
    return log
  },
}
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), log as never)
const db = new Db(join(dir, 'space-station.db'))
const app = {
  cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443 },
  log,
  db,
  box: new SecretBox(randomBytes(32)),
  bus: { change() {} },
  settings: { get: () => null },
  docker: { conn: null },
  instanceId: 'web-new-service',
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

let n = 0
function project(): string {
  n++
  const id = `prj_wns_${String(n).padStart(6, '0')}`
  const t = Date.now()
  db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, :t, :t)', {
    id,
    slug: `wns${n}`,
    t,
  })
  return id
}

const source = { type: 'image' as const, image: 'redis:8-alpine' }

const DOMAIN = 'dom_wns000001'
db.run(
  "INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES (:id, 'example.com', 'internal', 1, 1)",
  { id: DOMAIN },
)

describe('creating a service', () => {
  it('refuses the slug "shared", which ${{shared.KEY}} references would never reach', async () => {
    const projectId = project()
    await expect(api.services.create({ projectId, name: 'Shared', source })).rejects.toThrow(
      '"shared" is reserved',
    )
    await expect(api.services.create({ projectId, name: 'Cache', slug: 'shared', source })).rejects.toThrow(
      '"shared" is reserved',
    )
    expect(listServices(app, projectId)).toEqual([])
    const r = await api.services.create({ projectId, name: 'Shared cache', source })
    expect(r.slug).toBe('shared-cache')
  })

  it(`accepts at most ${MAX_PORTS} port mappings`, async () => {
    const projectId = project()
    const ports = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ containerPort: 1000 + i, hostPort: 11000 + i }))
    await expect(
      api.services.create({ projectId, name: 'Too many', source, ports: ports(MAX_PORTS + 1) }),
    ).rejects.toThrow()
    const r = await api.services.create({ projectId, name: 'Many', source, ports: ports(MAX_PORTS) })
    expect(r.slug).toBe('many')
  })

  it(`stages HTTP addresses on known domains, at most ${MAX_ROUTES}`, async () => {
    const projectId = project()
    const routes = (count: number, domainId = DOMAIN) =>
      Array.from({ length: count }, (_, i) => ({ domainId, subdomain: `app${i}`, containerPort: 80 }))
    await expect(
      api.services.create({ projectId, name: 'Nowhere', source, routes: routes(1, 'dom_missing01') }),
    ).rejects.toThrow(/Unknown domain/)
    await expect(
      api.services.create({ projectId, name: 'Too many', source, routes: routes(MAX_ROUTES + 1) }),
    ).rejects.toThrow()
    expect(listServices(app, projectId)).toEqual([])

    const r = await api.services.create({ projectId, name: 'Web', source, routes: routes(1) })
    expect(getService(app, r.id)?.draft?.routes).toEqual([
      { domainId: DOMAIN, subdomain: 'app0', containerPort: 80, bufferRequests: false, http3: true },
    ])
    // the routes section of an edit is checked the same way
    await expect(
      api.services.update({ id: r.id, change: { section: 'routes', value: routes(1, 'dom_missing01') } }),
    ).rejects.toThrow(/Unknown domain/)
    await expect(
      api.services.update({ id: r.id, change: { section: 'routes', value: routes(MAX_ROUTES + 1) } }),
    ).rejects.toThrow()
    await api.services.update({ id: r.id, change: { section: 'routes', value: routes(MAX_ROUTES) } })
    expect(getService(app, r.id)?.draft?.routes).toHaveLength(MAX_ROUTES)
  })

  it('stages its variables with their secret and build-time flags', async () => {
    const projectId = project()
    const github = { type: 'github' as const, repo: 'acme/app', branch: 'main', dockerfile: 'Dockerfile' }
    const r = await api.services.create({
      projectId,
      name: 'App',
      source: github,
      variables: [
        { key: 'NODE_ENV', value: 'production', buildArg: true },
        { key: 'NPM_TOKEN', value: 's3cret', secret: true, buildArg: true },
        // both flags default to off, as before the dialog sent them
        { key: 'TZ', value: 'Europe/Amsterdam' },
      ],
    })
    expect(getService(app, r.id)?.draft?.variables).toEqual({
      NODE_ENV: { value: 'production', secret: false, buildArg: true },
      NPM_TOKEN: { value: 's3cret', secret: true, buildArg: true },
      TZ: { value: 'Europe/Amsterdam', secret: false, buildArg: false },
    })
  })

  it('stores the icon colour chosen, Auto by default, and refuses one it does not know', async () => {
    const projectId = project()
    const source = { type: 'image' as const, image: 'redis:7' }
    const red = await api.services.create({
      projectId,
      name: 'Cache',
      icon: 'database',
      iconColor: 'red',
      source,
    })
    expect([getService(app, red.id)?.icon, getService(app, red.id)?.iconColor]).toEqual(['database', 'red'])
    const auto = await api.services.create({ projectId, name: 'Queue', source })
    expect(getService(app, auto.id)?.iconColor).toBe('')
    await expect(
      api.services.create({ projectId, name: 'Odd', iconColor: 'mauve' as never, source }),
    ).rejects.toThrow()
  })
})

describe('the slug of a new service, or of a copy (apps/web/src/lib/new-service.ts)', () => {
  const problem = (slug: string, o: Partial<Parameters<typeof serviceSlugProblem>[1]> = {}) =>
    serviceSlugProblem(slug, { taken: false, project: 'This project', required: true, ...o })

  it('says why it cannot be used: not a slug, taken in the project, or reserved for references', () => {
    expect(problem('api-2')).toBeNull()
    for (const slug of ['-api', 'api-', 'My API', 'a'.repeat(33)])
      expect(problem(slug), slug).toBe(`${SLUG_HINT}.`)
    expect(problem('api', { taken: true })).toBe('This project already has a service called api.')
    expect(problem('api', { taken: true, project: 'Shop' })).toBe('Shop already has a service called api.')
    expect(problem('shared')).toBe('"shared" is reserved for ${{shared.KEY}} references.')
    expect(problem('global')).toBe('"global" is reserved for ${{global.KEY}} references.')
  })

  it('says the rule of an empty one only once there must be one', () => {
    expect(problem('', { required: false })).toBeNull()
    expect(problem('')).toBe(`${SLUG_HINT}.`)
  })

  it('refuses the slugs the server refuses', async () => {
    const projectId = project()
    const source = { type: 'image' as const, image: 'redis:7' }
    await api.services.create({ projectId, name: 'API', slug: 'api', source })
    for (const slug of ['api', 'shared', 'global', 'api-', 'web']) {
      const staged = await api.services.create({ projectId, name: 'x', slug, source }).then(
        () => true,
        () => false,
      )
      expect(problem(slug, { taken: slug === 'api' }) === null, slug).toBe(staged)
    }
  })
})

describe('the mounts of the New service dialog (apps/web/src/lib/new-service.ts)', () => {
  const volume = (name: string, target: string, readOnly = false) =>
    ({ type: 'volume', volume: name, target, readOnly }) as const
  const DATA = '/var/lib/postgresql/data'

  it('gives each folder the image declares a volume of its own', () => {
    expect(mountRowsFor([DATA, '/'])).toEqual([
      { mount: volume('data', DATA), auto: 'data' },
      { mount: volume('data', '/'), auto: 'data' },
    ])
    expect(mountRowsFor([])).toEqual([])
  })

  it('keeps what the user added or changed when the source is changed, and only that', () => {
    const folder: MountRow = {
      mount: { type: 'bind', source: '/srv/init', target: '/docker-entrypoint-initdb.d', readOnly: true },
      auto: null,
    }
    const untouched = mountRowsFor([DATA])
    // another tag of the image: its default mount again, once, with the host folder
    expect(mountRowsFor([DATA], [...untouched, folder], [DATA])).toEqual([...untouched, folder])
    // another image, or a repository: the default mount goes with the image it came from
    expect(mountRowsFor(['/data'], [...untouched, folder], [DATA])).toEqual([
      { mount: volume('data', '/data'), auto: 'data' },
      folder,
    ])
    expect(mountRowsFor([], [...untouched, folder], [DATA])).toEqual([folder])
  })

  it('keeps a default mount the user changed, in place of the default for its path', () => {
    const renamed: MountRow = { mount: volume('shop-db', DATA), auto: null }
    expect(mountRowsFor([DATA], [renamed], [DATA])).toEqual([renamed])
    // still on its default volume name, which goes on following the slug
    const readOnly: MountRow = { mount: volume('data', DATA, true), auto: 'data' }
    expect(mountRowsFor([DATA], [readOnly], [DATA])).toEqual([readOnly])
    const moved: MountRow = { mount: volume('data', '/var/lib/postgresql'), auto: 'data' }
    expect(mountRowsFor(['/var/lib/postgresql'], [moved], [DATA])).toEqual([moved])
  })
})
