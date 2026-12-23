import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, referencedServices, type ServiceSpec } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { getService, type Project, type Service } from '#/core/records.ts'
import { serviceReferences } from '#/core/references.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { Engine } from '#/engine/engine.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'
import {
  arrange,
  CARD_HEIGHT,
  CARD_WIDTH,
  dropPlaces,
  floatingEdgePoints,
  inView,
  loadViewport,
  type Point,
  placeNodes,
  saveViewport,
} from '../../../web/src/lib/canvas.ts'

// The project canvas: the arrows between services (referencedServices in packages/shared, core/references.ts), the
// places cards are saved at (services.layout, a duplicate's place), and the canvas's geometry in the browser
// (apps/web/src/lib/canvas.ts). A throwaway database; Docker is a stub that lists no containers.

const vars = (values: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(values).map(([k, value]) => [k, { value, secret: false, buildArg: false }]),
  )

const spec = (values: Record<string, string> = {}): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'nginx:1' }),
  variables: vars(values),
})

describe('referencedServices', () => {
  const services = new Set(['api', 'db', 'cache', 'worker'])

  it('finds the services a service names, and only those', () => {
    const found = referencedServices(
      'api',
      {
        URL: 'postgres://${{db.USER}}@${{ db.SPACE_STATION_PRIVATE_DOMAIN }}',
        OWN: '${{URL}} ${{api.URL}}',
        GLOBAL: '${{global.TOKEN}}',
        // a dotted name whose head is no service is a plain key
        DOTTED: '${{some.key}}',
      },
      {},
      services,
    )
    expect([...found]).toEqual(['db'])
  })

  it('follows shared variables, through each other, without looping', () => {
    const found = referencedServices(
      'api',
      { A: '${{shared.CACHE}}' },
      {
        CACHE: 'redis://${{cache.HOST}} ${{NEXT}}',
        NEXT: '${{worker.X}} ${{shared.CACHE}}',
        UNUSED: '${{db.X}}',
      },
      services,
    )
    expect([...found].sort()).toEqual(['cache', 'worker'])
  })

  it('does not follow into the values of the services it references', () => {
    // db's own values are db's arrows, not api's
    expect([...referencedServices('api', { A: '${{db.URL}}' }, {}, services)]).toEqual(['db'])
  })
})

describe('serviceReferences', () => {
  const project = (shared: Record<string, string>, sharedDraft?: Record<string, string>) =>
    ({ shared: vars(shared), sharedDraft: sharedDraft ? vars(sharedDraft) : null }) as unknown as Project
  const service = (id: string, s: Partial<Pick<Service, 'spec' | 'draft' | 'pendingDelete'>>) =>
    ({ id, slug: id, spec: null, draft: null, pendingDelete: 0, ...s }) as Service

  it('marks the references only the staged settings have, and leaves out those they drop', () => {
    const refs = serviceReferences(project({}), [
      service('api', {
        spec: spec({ A: '${{db.X}}', B: '${{cache.X}}' }),
        draft: spec({ A: '${{db.X}}', C: '${{worker.X}}' }),
      }),
      service('db', { spec: spec() }),
      service('cache', { spec: spec() }),
      // new: staged only
      service('worker', { draft: spec({ Q: '${{db.X}}' }) }),
    ])
    expect(refs).toEqual([
      { from: 'api', to: 'db', staged: false, dependsOn: false, references: true },
      { from: 'api', to: 'worker', staged: true, dependsOn: false, references: true },
      { from: 'worker', to: 'db', staged: true, dependsOn: false, references: true },
    ])
  })

  it('reads the staged shared variables for the staged view', () => {
    const refs = serviceReferences(project({ S: '${{db.X}}' }, { S: '${{cache.X}}' }), [
      service('api', { spec: spec({ A: '${{shared.S}}' }) }),
      service('db', { spec: spec() }),
      service('cache', { spec: spec() }),
    ])
    expect(refs).toEqual([{ from: 'api', to: 'cache', staged: true, dependsOn: false, references: true }])
  })

  it('keeps the arrows of a service staged for deletion, and the arrows to it', () => {
    const refs = serviceReferences(project({}), [
      service('api', { spec: spec({ A: '${{db.X}}' }), pendingDelete: 1 }),
      service('db', { spec: spec() }),
      service('web', { spec: spec({ A: '${{api.X}}' }) }),
    ])
    expect(refs).toEqual([
      { from: 'api', to: 'db', staged: false, dependsOn: false, references: true },
      { from: 'web', to: 'api', staged: false, dependsOn: false, references: true },
    ])
  })
})

describe('serviceReferences: dependencies', () => {
  const project = { shared: {}, sharedDraft: null } as unknown as Project
  const service = (id: string, s: Partial<Pick<Service, 'spec' | 'draft' | 'pendingDelete'>>) =>
    ({ id, slug: id, spec: null, draft: null, pendingDelete: 0, ...s }) as Service
  const deps = (dependsOn: string[], values: Record<string, string> = {}) => ({ ...spec(values), dependsOn })

  it('draws one arrow per pair, a dependency and a reference together', () => {
    const refs = serviceReferences(project, [
      service('api', { spec: deps(['db', 'cache'], { A: '${{db.X}}' }) }),
      service('db', { spec: spec() }),
      service('cache', { spec: spec() }),
    ])
    expect(refs).toEqual([
      { from: 'api', to: 'db', staged: false, dependsOn: true, references: true },
      { from: 'api', to: 'cache', staged: false, dependsOn: true, references: false },
    ])
  })

  it('marks a dependency only the staged settings have, also over a reference that is there now', () => {
    const refs = serviceReferences(project, [
      service('api', { spec: spec({ A: '${{db.X}}' }), draft: deps(['db', 'cache'], { A: '${{db.X}}' }) }),
      service('db', { spec: spec() }),
      service('cache', { spec: spec() }),
    ])
    expect(refs).toEqual([
      { from: 'api', to: 'db', staged: true, dependsOn: true, references: true },
      { from: 'api', to: 'cache', staged: true, dependsOn: true, references: false },
    ])
  })

  it('leaves a reference as it is when the staged settings drop the dependency', () => {
    const refs = serviceReferences(project, [
      service('api', { spec: deps(['db'], { A: '${{db.X}}' }), draft: spec({ A: '${{db.X}}' }) }),
      service('db', { spec: spec() }),
    ])
    expect(refs).toEqual([{ from: 'api', to: 'db', staged: false, dependsOn: false, references: true }])
  })

  it('leaves out a service the project does not have, and the service itself', () => {
    const refs = serviceReferences(project, [service('api', { spec: deps(['gone', 'api']) })])
    expect(refs).toEqual([])
  })
})

describe('canvas geometry', () => {
  it('places cards without a place in a grid below the placed ones, in order', () => {
    const places = placeNodes([
      { id: 'a', canvas: { x: 100, y: 40 } },
      { id: 'b', canvas: null },
      { id: 'c', canvas: { x: -20, y: 300 } },
      { id: 'd', canvas: null },
    ])
    expect(places.get('a')).toEqual({ x: 100, y: 40 })
    expect(places.get('c')).toEqual({ x: -20, y: 300 })
    const below = 300 + CARD_HEIGHT + 48
    expect(places.get('b')).toEqual({ x: -20, y: below })
    expect(places.get('d')).toEqual({ x: -20 + CARD_WIDTH + 48, y: below })
    // none placed: from the origin
    expect(placeNodes([{ id: 'x', canvas: null }]).get('x')).toEqual({ x: 0, y: 0 })
  })

  it('saves the places shown with the first drop, so no other card moves', () => {
    const services: { id: string; canvas: Point | null }[] = ['a', 'b', 'c', 'd', 'e'].map((id) => ({
      id,
      canvas: null,
    }))
    const before = placeNodes(services)
    const shown = [...before].map(([id, position]) => ({ id, position }))
    const saved = dropPlaces(services, shown, [{ id: 'c', position: { x: 620.4, y: 19.6 } }])
    expect(saved.find((p) => p.id === 'c')).toEqual({ id: 'c', x: 620, y: 20 })
    const at = new Map(saved.map(({ id, x, y }) => [id, { x, y }]))
    const after = placeNodes(services.map((s) => ({ ...s, canvas: at.get(s.id) ?? s.canvas })))
    expect(after).toEqual(new Map(before).set('c', { x: 620, y: 20 }))
  })

  it('saves only the moved card once every card has a place, and none of a service that is gone', () => {
    const services = [
      { id: 'a', canvas: { x: 0, y: 0 } },
      { id: 'b', canvas: { x: 304, y: 0 } },
    ]
    const shown = [
      { id: 'a', position: { x: 0, y: 0 } },
      { id: 'b', position: { x: 304, y: 0 } },
      { id: 'gone', position: { x: 608, y: 0 } },
    ]
    const moved = { id: 'b', position: { x: 400, y: 50 } }
    expect(dropPlaces(services, shown, [moved])).toEqual([{ id: 'b', x: 400, y: 50 }])
    expect(dropPlaces(services, shown, [{ id: 'gone', position: { x: 1, y: 1 } }])).toEqual([])
  })

  it('arranges in columns so every arrow points right, cutting cycles', () => {
    const services = ['web', 'api', 'db', 'cache', 'lone'].map((id) => ({ id, canvas: null }))
    const places = arrange(services, [
      { from: 'web', to: 'api' },
      { from: 'api', to: 'db' },
      { from: 'api', to: 'cache' },
    ])
    const x = (id: string) => places.get(id)?.x as number
    expect(x('web')).toBeLessThan(x('api'))
    expect(x('api')).toBeLessThan(x('db'))
    expect(x('db')).toBe(x('cache'))
    expect(x('lone')).toBe(x('db'))
    // the right-most column keeps the services' order
    expect(places.get('db')?.y).toBeLessThan(places.get('cache')?.y as number)

    const cyclic = arrange(
      ['a', 'b'].map((id) => ({ id, canvas: null })),
      [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'a' },
      ],
    )
    expect(cyclic.size).toBe(2)
  })

  it('arranges in even rows, with more room below a card too tall for its row', () => {
    const services = ['a', 'b', 'c', 'd'].map((id) => ({ id, canvas: null }))
    const heights: Record<string, number> = { a: 120, b: 229.5, c: 151 }
    const places = arrange(services, [], (id) => heights[id])
    const y = (id: string) => places.get(id)?.y as number
    expect(y('b')).toBe(CARD_HEIGHT + 48)
    // clear of the tall card, and of the badge above its own
    expect(y('c') - (y('b') + 229.5)).toBeGreaterThanOrEqual(20)
    // back to the even rows, a card that was not measured included
    expect(y('d') - y('c')).toBe(CARD_HEIGHT + 48)
  })

  it('meets each card at the border facing the other', () => {
    const a = { x: 0, y: 0, width: 200, height: 100 }
    const b = { x: 400, y: 0, width: 200, height: 100 }
    expect(floatingEdgePoints(a, b, 0)).toEqual({
      source: { x: 200, y: 50, side: 'right' },
      target: { x: 400, y: 50, side: 'left' },
    })
    const below = { x: 0, y: 400, width: 200, height: 100 }
    const ends = floatingEdgePoints(a, below, 4)
    expect(ends.source).toEqual({ x: 100, y: 100, side: 'bottom' })
    expect(ends.target).toEqual({ x: 100, y: 396, side: 'top' })
  })

  it('tells whether a card is in sight', () => {
    const size = { width: 1000, height: 600 }
    const card = { x: 100, y: 100, width: 256, height: 150 }
    expect(inView(card, { x: 0, y: 0, zoom: 1 }, size)).toBe(true)
    expect(inView(card, { x: 800, y: 0, zoom: 1 }, size)).toBe(false)
    expect(inView(card, { x: 0, y: 0, zoom: 4 }, size)).toBe(false)
  })

  it('keeps the viewport per project, ignoring what it cannot read', () => {
    const store = new Map<string, string>()
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    }
    expect(loadViewport(storage, 'p1')).toBeNull()
    saveViewport(storage, 'p1', { x: 10, y: -5, zoom: 0.5 })
    expect(loadViewport(storage, 'p1')).toEqual({ x: 10, y: -5, zoom: 0.5 })
    expect(loadViewport(storage, 'p2')).toBeNull()
    store.set('space-station.canvas.p3', '{"x":1,"y":2,"zoom":0}')
    store.set('space-station.canvas.p4', 'not json')
    expect(loadViewport(storage, 'p3')).toBeNull()
    expect(loadViewport(storage, 'p4')).toBeNull()
  })
})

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

describe('canvas places on the server', () => {
  let dir: string
  let app: App
  let api: ReturnType<typeof appRouter.createCaller>
  let ids = 0

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'panel-project-canvas-'))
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
      instanceId: 'project-canvas',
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
  })

  afterEach(() => {
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const nextId = (prefix: string) => `${prefix}_${String(++ids).padStart(10, '0')}`

  function addProject(slug: string): string {
    const id = nextId('prj')
    app.db.run(
      'INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, 1, 1)',
      { id, slug },
    )
    return id
  }

  function addService(projectId: string, slug: string, s: ServiceSpec): string {
    const id = nextId('svc')
    app.db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, position, created_at, updated_at)
       VALUES (:id, :p, :slug, :slug, :spec, :pos, :t, :t)`,
      { id, p: projectId, slug, spec: storeSpec(app.box, s), pos: ids, t: ids },
    )
    return id
  }

  it("saves places at once, for the project's own services only", async () => {
    const p = addProject('shop')
    const api1 = addService(p, 'api', spec({ DB: '${{db.URL}}' }))
    const db = addService(p, 'db', spec({ URL: 'x' }))
    const other = addService(addProject('other'), 'web', spec())

    const before = await api.projects.get({ slug: 'shop' })
    expect(before.services.map((s) => s.canvas)).toEqual([null, null])
    expect(before.references).toEqual([
      { from: api1, to: db, staged: false, dependsOn: false, references: true },
    ])

    await api.services.layout({
      projectId: p,
      positions: [
        { id: api1, x: 12.5, y: -40 },
        { id: db, x: 1e9, y: 0 },
      ],
    })
    expect(getService(app, api1)?.canvas).toEqual({ x: 12.5, y: -40 })
    // far away is kept within reach
    expect(getService(app, db)?.canvas).toEqual({ x: 100_000, y: 0 })
    // nothing is staged by it
    expect((await api.projects.get({ slug: 'shop' })).stagedCount).toBe(0)

    await expect(
      api.services.layout({ projectId: p, positions: [{ id: other, x: 1, y: 1 }] }),
    ).rejects.toThrow('not found')
    expect(getService(app, other)?.canvas).toBeNull()
    await expect(
      api.services.layout({ projectId: p, positions: [{ id: api1, x: Number.NaN, y: 1 }] }),
    ).rejects.toThrow()
  })

  it('puts a duplicate next to the original, or leaves it to the page', async () => {
    const p = addProject('shop')
    const placed = addService(p, 'api', spec())
    const loose = addService(p, 'db', spec())
    await api.services.layout({ projectId: p, positions: [{ id: placed, x: 100, y: 200 }] })
    const copy = await api.services.duplicate({ id: placed, name: 'Api 2', slug: 'api-2' })
    expect(getService(app, copy.id)?.canvas).toEqual({ x: 140, y: 240 })
    const copy2 = await api.services.duplicate({ id: loose, name: 'Db 2', slug: 'db-2' })
    expect(getService(app, copy2.id)?.canvas).toBeNull()
  })
})
