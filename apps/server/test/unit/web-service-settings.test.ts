import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type ServiceSpec, sourceSchema } from '@space-station/shared'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { getService } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// The service actions that queue a deployment, against a throwaway database: no Docker, no HTTP.
// The engine only records what would have been queued.
const dir = mkdtempSync(join(tmpdir(), 'panel-web-service-settings-'))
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
const box = new SecretBox(randomBytes(32))
const queued: { serviceId: string; trigger: string }[] = []
const app = {
  cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443 },
  log,
  db,
  box,
  bus: { change() {} },
  settings: { get: () => null },
  docker: { conn: null },
  instanceId: 'web-service-settings',
  engine: {
    status: () => ({ status: 'online', active: null, container: null }),
    deleting: () => false,
    enqueue(serviceId: string, opts: { trigger: string }) {
      queued.push({ serviceId, trigger: opts.trigger })
      return `dep_wss_queued_${queued.length}`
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

beforeEach(() => {
  queued.length = 0
})

const SHA = 'a'.repeat(40)
let n = 0

/** An applied (deployed) service with one earlier deployment to roll back to. */
function appliedService(spec: ServiceSpec): { serviceId: string; deploymentId: string; slug: string } {
  n++
  const projectId = `prj_wss_${String(n).padStart(6, '0')}`
  const serviceId = `svc_wss_${String(n).padStart(6, '0')}`
  const deploymentId = `dep_wss_${String(n).padStart(6, '0')}`
  const slug = `svc${n}`
  db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, 1, 1)', {
    id: projectId,
    slug: `wss${n}`,
  })
  db.run(
    `INSERT INTO services (id, project_id, slug, name, icon, spec, position, created_at, updated_at)
     VALUES (:id, :p, :slug, :slug, '', :spec, 1, 1, 1)`,
    { id: serviceId, p: projectId, slug, spec: storeSpec(box, spec) },
  )
  db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, created_at)
     VALUES (:id, :s, 1, 'superseded', 'apply', :spec, NULL, 1)`,
    { id: deploymentId, s: serviceId, spec: storeSpec(box, spec) },
  )
  return { serviceId, deploymentId, slug }
}

describe('a service staged for deletion', () => {
  it('queues no redeploy, commit build or rollback until the deletion is deployed or discarded', async () => {
    const spec = defaultSpec(sourceSchema.parse({ type: 'github', repo: 'owner/app', branch: 'main' }))
    const { serviceId, deploymentId, slug } = appliedService(spec)
    await api.services.stageDelete({ id: serviceId, confirm: slug })
    expect(getService(app, serviceId)?.pendingDelete).toBe(1)

    await expect(api.services.redeploy({ id: serviceId })).rejects.toThrow('staged for deletion')
    await expect(api.services.deployCommit({ id: serviceId, sha: SHA })).rejects.toThrow(
      'staged for deletion',
    )
    await expect(api.services.rollback({ deploymentId })).rejects.toThrow('staged for deletion')
    expect(queued).toEqual([])
    // the rollback did not make the old deployment's settings current either
    expect(getService(app, serviceId)?.spec).toEqual(spec)

    // keeping the service unfreezes it
    await api.services.unstageDelete({ id: serviceId })
    await api.services.redeploy({ id: serviceId })
    await api.services.deployCommit({ id: serviceId, sha: SHA })
    await api.services.rollback({ deploymentId })
    expect(queued).toEqual([
      { serviceId, trigger: 'redeploy' },
      { serviceId, trigger: 'commit' },
      { serviceId, trigger: 'rollback' },
    ])
  })

  it('refuses them with its volumes staged for deletion too', async () => {
    const { serviceId, slug } = appliedService(defaultSpec({ type: 'image', image: 'redis:8-alpine' }))
    await api.services.stageDelete({ id: serviceId, withVolumes: true, confirm: slug })
    expect(getService(app, serviceId)?.pendingDelete).toBe(2)
    await expect(api.services.redeploy({ id: serviceId })).rejects.toThrow('staged for deletion')
    expect(queued).toEqual([])
  })
})

describe('the volumes the delete dialog offers', () => {
  it('are the applied ones: a staged edit that unmounts a volume does not hide it', async () => {
    const spec: ServiceSpec = {
      ...defaultSpec({ type: 'image', image: 'postgres:17' }),
      mounts: [{ type: 'volume', volume: 'pgdata', target: '/var/lib/postgresql/data', readOnly: false }],
    }
    const { serviceId } = appliedService(spec)
    await api.services.update({ id: serviceId, change: { section: 'mounts', value: [] } })
    const detail = await api.services.get({ id: serviceId })
    // the card counts the staged mounts; deleting the service removes the volumes of the applied ones (svc.spec)
    expect(detail.volumes).toBe(0)
    expect(detail.spec?.mounts).toEqual(spec.mounts)
  })
})

describe('staging settings that cannot work', () => {
  const pg = (): ServiceSpec => ({
    ...defaultSpec({ type: 'image', image: 'postgres:17' }),
    mounts: [{ type: 'volume', volume: 'pgdata', target: '/var/lib/postgresql/data', readOnly: false }],
  })

  it('refuses a tmpfs on the path of a volume, which would hide it', async () => {
    const { serviceId } = appliedService(pg())
    const advanced = { ...pg().advanced, tmpfs: [{ target: '/var/lib/postgresql/data/', sizeMb: null }] }
    await expect(
      api.services.update({ id: serviceId, change: { section: 'advanced', value: advanced } }),
    ).rejects.toThrow('advanced.tmpfs.0.target: /var/lib/postgresql/data is mounted twice')
    expect(getService(app, serviceId)?.draft).toBeNull()
  })

  it('refuses an uptime health check as long as the time the deploy waits for it', async () => {
    const { serviceId } = appliedService(pg())
    const deploy = { ...pg().deploy, healthcheck: { type: 'uptime' as const, seconds: 180 } }
    await expect(
      api.services.update({ id: serviceId, change: { section: 'deploy', value: deploy } }),
    ).rejects.toThrow(
      'deploy.healthTimeoutSeconds: Give up after (120s) must be longer than the 180s of uptime',
    )
    await api.services.update({
      id: serviceId,
      change: { section: 'deploy', value: { ...deploy, healthTimeoutSeconds: 240 } },
    })
    expect(getService(app, serviceId)?.draft?.deploy.healthTimeoutSeconds).toBe(240)
  })
})
