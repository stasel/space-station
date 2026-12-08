import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type Mount, type PortSpec, type ServiceSpec } from '@space-station/shared'
import { afterAll, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { getProject, getService, saveDraft } from '#/core/records.ts'
import { loadSpec, storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { isDraftNoop, stagedSummary } from '#/engine/apply.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// An edit that only reorders ports, mounts or shared networks stages nothing, and a draft stored before that rule
// (one that changes nothing) is not shown or counted as a staged change. A throwaway database; no Docker.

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
const enqueued: string[] = []
const app = {
  cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443 },
  log: quiet,
  db,
  box,
  bus: { change() {} },
  settings: { get: () => null },
  docker: { conn: null },
  instanceId: 'reorder-noop',
  engine: {
    status: () => ({ status: 'online', active: null, container: null }),
    enqueue: (serviceId: string) => {
      enqueued.push(serviceId)
      return 'dep_enqueued01'
    },
  },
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

const port = (containerPort: number, subdomains: string[] = [], hostPort?: number): PortSpec => ({
  containerPort,
  protocol: 'tcp',
  name: '',
  proxy: subdomains.map((subdomain) => ({ domainId: DOMAIN, subdomain })),
  host: hostPort ? { hostPort, hostIp: '' } : null,
})
const volume = (name: string, target: string): Mount => ({
  type: 'volume',
  volume: name,
  target,
  readOnly: false,
})
const v = (value: string) => ({ value, secret: false, buildArg: false })

function must<T>(x: T | null | undefined): T {
  if (x === null || x === undefined) throw new Error('missing')
  return x
}

const applied: ServiceSpec = {
  ...defaultSpec({ type: 'image', image: 'nginx:alpine' }),
  ports: [port(80, ['app', 'www', 'shop']), port(8080, ['admin']), port(5000, [], 15000)],
  mounts: [volume('data', '/data'), volume('cache', '/cache')],
  networking: { mode: 'bridge', shared: ['monitoring', 'backend'] },
  variables: { LOG_LEVEL: v('info') },
}
/** The applied spec with its ports, hostnames, mounts and shared networks in another order; app is still first. */
const reordered: ServiceSpec = {
  ...applied,
  ports: [port(80, ['app', 'shop', 'www']), port(5000, [], 15000), port(8080, ['admin'])],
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
      { section: 'mounts', value: reordered.mounts },
      { section: 'networking', value: reordered.networking },
    ] as const) {
      await api.services.update({ id: f.serviceId, change })
      expect(storedDraft(f.serviceId)).toBeNull()
    }
  })

  it('stores no draft when an edit is undone in another order', async () => {
    const f = fixture()
    const only80 = [port(80, ['app', 'www', 'shop'])]
    await api.services.update({ id: f.serviceId, change: { section: 'ports', value: only80 } })
    expect(storedDraft(f.serviceId)).not.toBeNull()
    // the removed ports come back, in another order
    const back = [...only80, port(5000, [], 15000), port(8080, ['admin'])]
    await api.services.update({ id: f.serviceId, change: { section: 'ports', value: back } })
    expect(storedDraft(f.serviceId)).toBeNull()
  })

  it('stores a draft when the reorder changes the first hostname, and shows that change', async () => {
    const f = fixture()
    const value = [port(8080, ['admin']), port(80, ['app', 'www', 'shop']), port(5000, [], 15000)]
    await api.services.update({ id: f.serviceId, change: { section: 'ports', value } })
    expect(storedDraft(f.serviceId)?.ports).toEqual(value)
    const detail = await api.services.get({ id: f.serviceId })
    expect(detail.staged).toBe(true)
    expect(detail.changes.map((c) => [c.label, c.before, c.after])).toEqual([
      ['First public hostname', 'app.example.com', 'admin.example.com'],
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

  it('isDraftNoop ignores the order of ports, mounts and shared networks', () => {
    expect(isDraftNoop(applied, reordered)).toBe(true)
    expect(isDraftNoop(applied, { ...reordered, variables: { LOG_LEVEL: v('debug') } })).toBe(false)
    expect(isDraftNoop(applied, { ...applied, ports: [...applied.ports].reverse() })).toBe(false)
    expect(isDraftNoop(null, applied)).toBe(false)
  })
})

describe('a stored draft that changes nothing', () => {
  it('is not shown or counted as a staged change', async () => {
    const f = fixture()
    // as an older version stored it, when order still counted
    saveDraft(app, f.serviceId, reordered)
    expect(storedDraft(f.serviceId)).not.toBeNull()

    expect(getService(app, f.serviceId)?.draft).toBeNull()
    const summary = await stagedSummary(app, must(getProject(app, f.projectId)))
    expect(summary.items).toEqual([])
    expect(summary.count).toBe(0)
    expect((await api.projects.list()).find((p) => p.slug === f.slug)?.staged).toBe(0)
    const project = await api.projects.get({ slug: f.slug })
    expect(project.stagedCount).toBe(0)
    expect(project.services.map((s) => s.staged)).toEqual([false])
    const detail = await api.services.get({ id: f.serviceId })
    expect([detail.staged, detail.draft, detail.changes]).toEqual([false, null, []])
  })

  it('is cleared by a rollback, so it cannot come back as a change against the older spec', async () => {
    const f = fixture()
    // without the hostnames, host port and shared networks: the services of the other fixtures hold them, and a
    // rollback is checked like an apply
    const older: ServiceSpec = {
      ...applied,
      ports: [],
      networking: { mode: 'bridge', shared: [] },
      variables: { LOG_LEVEL: v('warn') },
    }
    const deploymentId = `dep_ro_${String(n).padStart(6, '0')}`
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, created_at)
       VALUES (:id, :s, 1, 'superseded', 'apply', :spec, 1)`,
      { id: deploymentId, s: f.serviceId, spec: storeSpec(box, older) },
    )
    saveDraft(app, f.serviceId, reordered)
    await api.services.rollback({ deploymentId })
    expect(enqueued).toContain(f.serviceId)
    expect(storedDraft(f.serviceId)).toBeNull()
    expect(getService(app, f.serviceId)?.spec?.variables).toEqual({ LOG_LEVEL: v('warn') })
    expect(getService(app, f.serviceId)?.draft).toBeNull()
  })
})
