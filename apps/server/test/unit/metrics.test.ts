import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec } from '@space-station/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { MetricsSampler } from '#/metrics/sampler.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { metricsRouter } from '#/trpc/routers/metrics.ts'

// metrics.service against a throwaway database and a sampler without samples: no Docker, no HTTP.
const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} }
const MIN = 60_000
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
  vi.useRealTimers()
})

function setup() {
  vi.useFakeTimers({ toFake: ['Date'] })
  // the start of a minute: the 1h window then starts exactly an hour ago
  const now = Math.ceil(Date.now() / MIN) * MIN
  vi.setSystemTime(now)
  const dir = mkdtempSync(join(tmpdir(), 'panel-metrics-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
  const db = new Db(join(dir, 'space-station.db'))
  cleanup.push(() => db.close())
  const box = new SecretBox(randomBytes(32))
  const metrics = { recent: () => [], current: () => null }
  const app = { log: quiet, db, box, metrics, instanceId: 'metrics-test' } as unknown as App
  const spec = storeSpec(box, defaultSpec({ type: 'image', image: 'app:1' }))
  db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', 0, 0)`,
  )
  const addService = (id: string) =>
    db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, next_seq, created_at, updated_at)
       VALUES (:id, 'prj_shop', :id, :id, :spec, 1, 0, 0)`,
      { id, spec },
    )
  /** A deployment of the service; `started` and `created` in minutes ago (it never started without `started`). */
  const addDeployment = (
    serviceId: string,
    seq: number,
    status: string,
    trigger: string,
    created: number,
    started?: number,
  ) =>
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, created_at, started_at)
       VALUES (:id, :s, :seq, :status, :trigger, :spec, :created, :started)`,
      {
        id: `dep_${serviceId.slice(4, 7)}_${String(seq).padStart(6, '0')}`,
        s: serviceId,
        seq,
        status,
        trigger,
        spec,
        created: now - created * MIN,
        started: started === undefined ? null : now - started * MIN,
      },
    )
  const api = metricsRouter.createCaller({
    app,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  } as never)
  /** Stored one-minute rows of a steady service, for the `count` minutes before the current one. */
  const addMinutes = (
    serviceId: string,
    count: number,
    row: { cpu: number; mem: number; rx: number; tx: number },
  ) =>
    db.tx(() => {
      const nowMinute = now / MIN
      for (let m = nowMinute - count; m < nowMinute; m++)
        db.run(
          `INSERT INTO metrics_1m (service_id, minute, cpu_pct, mem_bytes, mem_limit, net_rx, net_tx)
           VALUES (:s, :m, :cpu, :mem, :lim, :rx, :tx)`,
          { s: serviceId, m, ...row, lim: 512 * 1024 * 1024 },
        )
    })
  return { now, api, addService, addDeployment, addMinutes }
}

describe('deployment markers of the metrics charts', () => {
  it('are the deployments of the service that started in the range, oldest first', async () => {
    const { now, api, addService, addDeployment } = setup()
    addService('svc_api_000001')
    addService('svc_web_000001')
    // #1 ran two hours ago: only the longer ranges show it
    addDeployment('svc_api_000001', 1, 'superseded', 'apply', 121, 120)
    // #2 waited in the queue: it marks when it started, not when it was created
    addDeployment('svc_api_000001', 2, 'active', 'redeploy', 61, 20)
    // #3 was cancelled while #2 waited, and never started: it marks when it was created
    addDeployment('svc_api_000001', 3, 'cancelled', 'apply', 30)
    addDeployment('svc_api_000001', 4, 'failed', 'rollback', 5, 5)
    // another service's deployment is not a marker
    addDeployment('svc_web_000001', 1, 'active', 'apply', 10, 10)

    const hour = await api.service({ serviceId: 'svc_api_000001', range: '1h' })
    expect(hour.deployments).toEqual([
      { id: 'dep_api_000003', seq: 3, status: 'cancelled', trigger: 'apply', at: now - 30 * MIN },
      { id: 'dep_api_000002', seq: 2, status: 'active', trigger: 'redeploy', at: now - 20 * MIN },
      { id: 'dep_api_000004', seq: 4, status: 'failed', trigger: 'rollback', at: now - 5 * MIN },
    ])

    const sixHours = await api.service({ serviceId: 'svc_api_000001', range: '6h' })
    expect(sixHours.deployments.map((d) => d.seq)).toEqual([1, 3, 2, 4])
    expect(sixHours.deployments[0]).toEqual({
      id: 'dep_api_000001',
      seq: 1,
      status: 'superseded',
      trigger: 'apply',
      at: now - 120 * MIN,
    })
  })

  it('include the start of the range and leave out what came before', async () => {
    const { api, addService, addDeployment } = setup()
    addService('svc_api_000001')
    // a minute before the hour, and on it
    addDeployment('svc_api_000001', 1, 'superseded', 'apply', 61, 61)
    addDeployment('svc_api_000001', 2, 'active', 'apply', 60, 60)
    expect((await api.service({ serviceId: 'svc_api_000001' })).deployments.map((d) => d.seq)).toEqual([2])

    // over a week ago
    addDeployment('svc_api_000001', 3, 'superseded', 'apply', 7 * 1440 + 1)
    const week = await api.service({ serviceId: 'svc_api_000001', range: '7d' })
    expect(week.deployments.map((d) => d.seq)).toEqual([1, 2])
  })

  it('are empty for a service never deployed', async () => {
    const { api, addService } = setup()
    addService('svc_new_000001')
    expect((await api.service({ serviceId: 'svc_new_000001' })).deployments).toEqual([])
  })
})

describe('the metrics sampling interval', () => {
  it('is 10 s: the last hour reports it, longer ranges their grouping of stored minutes', async () => {
    const { api, addService } = setup()
    addService('svc_api_000001')
    const interval = async (range: '1h' | '6h' | '24h' | '7d') =>
      (await api.service({ serviceId: 'svc_api_000001', range })).intervalSeconds
    expect(await interval('1h')).toBe(10)
    expect(await interval('6h')).toBe(60)
    expect(await interval('24h')).toBe(4 * 60)
    expect(await interval('7d')).toBe(28 * 60)
  })

  it('reads the running containers every 10 s', async () => {
    vi.useFakeTimers()
    let lists = 0
    const docker = {
      async listContainers() {
        lists++
        return []
      },
    }
    const app = { log: quiet, db: { run() {} }, docker: { conn: { docker } }, instanceId: 'metrics-test' }
    const sampler = new MetricsSampler(app as unknown as App)
    sampler.start()
    cleanup.push(() => sampler.stop())
    await vi.advanceTimersByTimeAsync(0)
    expect(lists).toBe(1)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(lists).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(lists).toBe(2)
    await vi.advanceTimersByTimeAsync(50_000)
    expect(lists).toBe(7)
  })
})

describe('the longer ranges', () => {
  it('group the stored minutes into about 360 points, with the same traffic per second', async () => {
    const { api, addService, addMinutes } = setup()
    addService('svc_api_000001')
    // a week and a bit of steady use: 1 MB in and 0.5 MB out every minute
    addMinutes('svc_api_000001', 7 * 1440 + 20, { cpu: 25, mem: 100 * 2 ** 20, rx: 1_000_000, tx: 500_000 })
    for (const [range, group] of [
      ['6h', 1],
      ['24h', 4],
      ['7d', 28],
    ] as const) {
      const { points } = await api.service({ serviceId: 'svc_api_000001', range })
      // one more when the range does not start on a group's first minute
      expect(points.length, range).toBeGreaterThanOrEqual(360)
      expect(points.length, range).toBeLessThanOrEqual(361)
      for (const p of points) {
        expect(p.t % (group * MIN), range).toBe(0)
        expect(p).toMatchObject({ cpu: 25, mem: 100 * 2 ** 20 })
        // the groups cut short at either end of the range too
        expect(p.rx, range).toBeCloseTo(1_000_000 / 60, 6)
        expect(p.tx, range).toBeCloseTo(500_000 / 60, 6)
      }
    }
  })
})
