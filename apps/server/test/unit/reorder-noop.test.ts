import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type Mount, type ServiceSpec } from '@space-station/shared'
import { afterAll, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { saveDraft } from '#/core/records.ts'
import { loadSpec, storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { isDraftNoop } from '#/engine/apply.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'
import { mapping, route } from '../../../../packages/shared/test/fixtures/ports.ts'

// An edit that only reorders port mappings, HTTP addresses, mounts or shared networks stages nothing. A throwaway
// database; no Docker.

const dir = mkdtempSync(join(tmpdir(), 'panel-reorder-noop-'))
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
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
const db = new Db(join(dir, 'space-station.db'))
const box = new SecretBox(randomBytes(32))
const app = {
  cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443 },
  log: quiet,
  db,
  box,
  bus: { change() {} },
  settings: { get: () => null },
  docker: { conn: null },
  instanceId: 'reorder-noop',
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

const DOMAIN = 'dom_reorder001'
db.run(
  `INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES (:id, 'example.com', 'internal', 1, 1)`,
  { id: DOMAIN },
)

/** HTTP addresses of the subdomains, all to one port. */
const routes = (containerPort: number, ...subdomains: string[]) =>
  subdomains.map((s) => route(s, containerPort, DOMAIN))
const volume = (name: string, target: string): Mount => ({
  type: 'volume',
  volume: name,
  target,
  readOnly: false,
})
const v = (value: string) => ({ value, secret: false, buildArg: false })

const applied: ServiceSpec = {
  ...defaultSpec({ type: 'image', image: 'nginx:alpine' }),
  ports: [mapping(5000, 15000), mapping(5001, 15001)],
  routes: [...routes(80, 'app', 'www', 'shop'), ...routes(8080, 'admin')],
  mounts: [volume('data', '/data'), volume('cache', '/cache')],
  networking: { mode: 'bridge', shared: ['monitoring', 'backend'] },
  variables: { LOG_LEVEL: v('info') },
}
/** The applied spec with its mappings, HTTP addresses, mounts and shared networks in another order; app is still first. */
const reordered: ServiceSpec = {
  ...applied,
  ports: [mapping(5001, 15001), mapping(5000, 15000)],
  routes: [...routes(80, 'app'), ...routes(8080, 'admin'), ...routes(80, 'shop', 'www')],
  mounts: [volume('cache', '/cache'), volume('data', '/data')],
  networking: { mode: 'bridge', shared: ['backend', 'monitoring'] },
}

let n = 0
/** A project with one applied service, as after a deploy. */
function fixture() {
  n++
  const projectId = `prj_ro_${String(n).padStart(6, '0')}`
  const serviceId = `svc_ro_${String(n).padStart(6, '0')}`
  const slug = `ro${n}`
  const t = Date.now()
  db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, :t, :t)', {
    id: projectId,
    slug,
    t,
  })
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, created_at, updated_at)
     VALUES (:id, :p, 'api', 'api', :spec, :t, :t)`,
    { id: serviceId, p: projectId, spec: storeSpec(box, applied), t },
  )
  return { projectId, serviceId, slug }
}

/** The draft as stored in the row, not as read through toService. */
function storedDraft(serviceId: string): ServiceSpec | null {
  const row = db.get<{ draft: string | null }>('SELECT draft FROM services WHERE id = :id', { id: serviceId })
  return loadSpec(box, row?.draft ?? null)
}

describe('reordering stages nothing', () => {
  it('stores no draft when a settings section is only reordered', async () => {
    const f = fixture()
    for (const change of [
      { section: 'ports', value: reordered.ports },
      { section: 'routes', value: reordered.routes },
      { section: 'mounts', value: reordered.mounts },
      { section: 'networking', value: reordered.networking },
    ] as const) {
      await api.services.update({ id: f.serviceId, change })
      expect(storedDraft(f.serviceId)).toBeNull()
    }
  })

  it('stores no draft when an edit is undone in another order', async () => {
    const f = fixture()
    const only80 = routes(80, 'app', 'www', 'shop')
    await api.services.update({ id: f.serviceId, change: { section: 'routes', value: only80 } })
    expect(storedDraft(f.serviceId)).not.toBeNull()
    // the removed address comes back, in another order
    const back = [...routes(80, 'app'), ...routes(8080, 'admin'), ...routes(80, 'www', 'shop')]
    await api.services.update({ id: f.serviceId, change: { section: 'routes', value: back } })
    expect(storedDraft(f.serviceId)).toBeNull()
  })

  it('stores a draft when the reorder changes the first HTTP address, and shows that change', async () => {
    const f = fixture()
    const value = [...routes(8080, 'admin'), ...routes(80, 'app', 'www', 'shop')]
    await api.services.update({ id: f.serviceId, change: { section: 'routes', value } })
    expect(storedDraft(f.serviceId)?.routes).toEqual(value)
    const detail = await api.services.get({ id: f.serviceId })
    expect(detail.staged).toBe(true)
    expect(detail.changes.map((c) => [c.label, c.before, c.after])).toEqual([
      ['First HTTP address', 'app.example.com', 'admin.example.com'],
    ])
    expect((await api.projects.get({ slug: f.slug })).stagedCount).toBe(1)
  })

  it('stores no draft when a variable edit undoes the only other change of a reordered draft', async () => {
    const f = fixture()
    saveDraft(app, f.serviceId, { ...reordered, variables: { LOG_LEVEL: v('debug') } })
    await api.variables.upsert({
      target: { kind: 'service', serviceId: f.serviceId },
      key: 'LOG_LEVEL',
      value: 'info',
    })
    expect(storedDraft(f.serviceId)).toBeNull()
  })

  it('isDraftNoop ignores the order of mappings, HTTP addresses, mounts and shared networks', () => {
    expect(isDraftNoop(applied, reordered)).toBe(true)
    expect(isDraftNoop(applied, { ...reordered, variables: { LOG_LEVEL: v('debug') } })).toBe(false)
    expect(isDraftNoop(applied, { ...applied, routes: [...applied.routes].reverse() })).toBe(false)
    expect(isDraftNoop(null, applied)).toBe(false)
  })
})
