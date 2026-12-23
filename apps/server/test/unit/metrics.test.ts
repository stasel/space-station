import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec } from '@space-station/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { createSession, validateSession } from '#/auth/sessions.ts'
import { getDeployment, type Service } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { MetricsSampler, type Sample } from '#/metrics/sampler.ts'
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
  /** The newest sample of each running service (the sampler's current()); none for the others. */
  const current = new Map<string, Sample>()
  /** The sampler's last hour of each service. */
  const recent = new Map<string, Sample[]>()
  const metrics = {
    recent: (id: string) => recent.get(id) ?? [],
    current: (id: string) => current.get(id) ?? null,
  }
  /** The live streams (metrics/live.ts): each viewer's push, the points it has made, and how many viewers left. */
  const live = { viewers: [] as ((s: Sample) => void)[], samples: [] as Sample[], left: 0 }
  const liveMetrics = {
    watch: (_serviceId: string, fn: (s: Sample) => void) => {
      live.viewers.push(fn)
      return { samples: live.samples, off: () => live.left++ }
    },
  }
  // the status and active deployment the engine gives a service (metrics.overview); every service reads as online
  const engine = {
    status: (svc: Service) => ({
      status: 'online',
      active: svc.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null,
      container: null,
      drift: null,
    }),
  }
  // no Docker: the server's CPUs and memory are unknown
  const docker = { conn: null }
  const app = {
    log: quiet,
    db,
    box,
    metrics,
    liveMetrics,
    engine,
    docker,
    instanceId: 'metrics-test',
  } as unknown as App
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
  const ctx = {
    app,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  }
  const api = metricsRouter.createCaller(ctx as never)
  /** Subscriptions go over the WebSocket (no reply), which checks its session on every call: a real one. */
  const ws = () => {
    db.run(
      `INSERT INTO users (id, username, password_hash, created_at, updated_at) VALUES ('u1', 'admin', 'x', 0, 0)`,
    )
    const { token } = createSession(db, 'u1', '127.0.0.1', 'test', { bound: false })
    const credentials = { token, plain: false, key: undefined }
    const user = validateSession(db, credentials)
    return metricsRouter.createCaller({ ...ctx, user, token, credentials, reply: null } as never)
  }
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
  return { now, db, box, current, recent, live, api, ws, addService, addDeployment, addMinutes }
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

describe('the limits on the charts', () => {
  it('are the running deployment’s, and none when its settings cannot be read, as on the Resources page', async () => {
    const { db, api, addService, addDeployment, addMinutes } = setup()
    addService('svc_api_000001')
    addMinutes('svc_api_000001', 5, { cpu: 7, mem: 100, rx: 60, tx: 0 })
    addDeployment('svc_api_000001', 1, 'active', 'apply', 10, 10)
    db.run(`UPDATE services SET active_deployment_id = 'dep_api_000001'`)
    const none = { cpus: null, memoryMb: null }
    expect((await api.service({ serviceId: 'svc_api_000001' })).limits).toEqual(none)
    db.run(`UPDATE deployments SET spec = 'not a spec'`)
    const got = await api.service({ serviceId: 'svc_api_000001' })
    expect(got.limits).toEqual(none)
    expect(got.points).toHaveLength(5)
  })
})

describe('the metrics sampling interval', () => {
  it('is 10 s: the last hour reports it, longer ranges their grouping of stored minutes', async () => {
    const { api, addService } = setup()
    addService('svc_api_000001')
    const interval = async (range: '10m' | '1h' | '6h' | '24h' | '7d') =>
      (await api.service({ serviceId: 'svc_api_000001', range })).intervalSeconds
    expect(await interval('10m')).toBe(10)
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

describe('the last 10 minutes', () => {
  const sample = (t: number, cpu = 1): Sample => ({ t, cpu, mem: 2, memLimit: 3, rx: 4, tx: 5 })

  it("are the sampler's samples of the last 10 minutes", async () => {
    const { now, recent, api, addService } = setup()
    addService('svc_api_000001')
    // the sampler's hour: a sample every 10 s
    recent.set(
      'svc_api_000001',
      Array.from({ length: 360 }, (_, i) => sample(now - 3_600_000 + (i + 1) * 10_000)),
    )
    const { points } = await api.service({ serviceId: 'svc_api_000001', range: '10m' })
    expect(points).toHaveLength(61)
    expect(points[0]?.t).toBe(now - 10 * MIN)
    expect(points.at(-1)?.t).toBe(now)
  })

  it('are the stored minutes after a restart, until the sampler has samples again', async () => {
    const { now, recent, api, addService, addMinutes } = setup()
    addService('svc_api_000001')
    addMinutes('svc_api_000001', 30, { cpu: 7, mem: 100, rx: 60, tx: 0 })
    recent.set('svc_api_000001', [sample(now - 2 * MIN), sample(now - 2 * MIN + 10_000)])
    const { points } = await api.service({ serviceId: 'svc_api_000001', range: '10m' })
    // the minutes from 10 minutes ago, up to a minute before the samples (as in the last hour)
    expect(points.map((p) => (p.t - now) / MIN)).toEqual([-10, -9, -8, -7, -6, -5, -4, -2, -2 + 1 / 6])
    expect(points[0]).toMatchObject({ cpu: 7, mem: 100, rx: 1 })
  })

  it('stream live: the points made so far, then each new one, until the viewer leaves', async () => {
    const { now, live, ws, addService } = setup()
    addService('svc_api_000001')
    live.samples.push(sample(now - 4000), sample(now - 2000))
    const stream = (await ws().live({ serviceId: 'svc_api_000001' }))[Symbol.asyncIterator]()
    expect((await stream.next()).value).toEqual({ points: live.samples, reset: true })
    expect(live.viewers).toHaveLength(1)
    live.viewers[0]?.(sample(now, 9))
    expect((await stream.next()).value).toEqual({ points: [sample(now, 9)], reset: false })
    expect(live.left).toBe(0)
    await stream.return?.(undefined)
    expect(live.left).toBe(1)
  })

  it('stream no service that does not exist', async () => {
    const { live, ws } = setup()
    const stream = (await ws().live({ serviceId: 'svc_gone_00001' }))[Symbol.asyncIterator]()
    await expect(stream.next()).rejects.toThrow()
    expect(live.viewers).toEqual([])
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

describe('the overview of every service (the Resources page)', () => {
  const MB = 2 ** 20
  /** A second project, and a service of either project with its settings, state and active deployment. */
  function overviewSetup() {
    const base = setup()
    const { db, box, now } = base
    db.run(
      `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_blog', 'blog', 'Blog', 0, 0)`,
    )
    const specWith = (memoryMb: number | null, cpus: number | null) => {
      const spec = defaultSpec({ type: 'image', image: 'app:1' })
      return storeSpec(box, { ...spec, resources: { ...spec.resources, memoryMb, cpus } })
    }
    const service = (
      id: string,
      opts: {
        project?: string
        position?: number
        desired?: 'running' | 'stopped'
        /** The settings applied last; null for a service never applied. */
        settings?: { memoryMb: number | null; cpus: number | null } | null
        /** The limits of its active deployment; none when it was never deployed. */
        deployed?: { memoryMb: number | null; cpus: number | null }
      } = {},
    ) => {
      const settings = opts.settings === undefined ? { memoryMb: null, cpus: null } : opts.settings
      db.run(
        `INSERT INTO services (id, project_id, slug, name, desired_state, spec, next_seq, position, created_at, updated_at)
         VALUES (:id, :p, :slug, :slug, :desired, :spec, 1, :pos, 0, 0)`,
        {
          id,
          p: opts.project ?? 'prj_shop',
          slug: id.slice(4, 7),
          desired: opts.desired ?? 'running',
          spec: settings ? specWith(settings.memoryMb, settings.cpus) : null,
          pos: opts.position ?? 0,
        },
      )
      if (opts.deployed) {
        const dep = `dep_${id.slice(4, 7)}_active`
        db.run(
          `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, created_at, started_at, finished_at)
           VALUES (:dep, :id, 1, 'active', 'apply', :spec, 0, 0, 1)`,
          { dep, id, spec: specWith(opts.deployed.memoryMb, opts.deployed.cpus) },
        )
        db.run('UPDATE services SET active_deployment_id = :dep WHERE id = :id', { dep, id })
      }
    }
    /** Stored minutes of a service: `count` of them, the first `ago` minutes before the current one. */
    const minutes = (id: string, ago: number, count: number, cpu: number, memMb: number) =>
      db.tx(() => {
        const first = now / MIN - ago
        for (let m = first; m < first + count; m++)
          db.run(
            `INSERT INTO metrics_1m (service_id, minute, cpu_pct, mem_bytes, mem_limit, net_rx, net_tx)
             VALUES (:id, :m, :cpu, :mem, 0, 0, 0)`,
            { id, m, cpu, mem: memMb * MB },
          )
      })
    /** A finished deployment that ran from `from` to `to` minutes ago. */
    const deployWindow = (id: string, seq: number, from: number, to: number) =>
      db.run(
        `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, created_at, started_at, finished_at)
         VALUES (:dep, :id, :seq, 'superseded', 'apply', :spec, :start, :start, :end)`,
        {
          dep: `dep_${id.slice(4, 7)}_${seq}`,
          id,
          seq,
          spec: specWith(null, null),
          start: now - from * MIN,
          end: now - to * MIN,
        },
      )
    return { ...base, service, minutes, deployWindow }
  }

  it('lists every service of every project, by project name and then their order', async () => {
    const { api, service } = overviewSetup()
    service('svc_web_000001', { position: 1, deployed: { memoryMb: null, cpus: null } })
    service('svc_api_000001', { position: 0, deployed: { memoryMb: null, cpus: null } })
    service('svc_cms_000001', { project: 'prj_blog', deployed: { memoryMb: null, cpus: null } })
    const { services, host } = await api.overview()
    expect(services.map((s) => `${s.projectSlug}/${s.serviceSlug}`)).toEqual([
      'blog/cms',
      'shop/api',
      'shop/web',
    ])
    expect(services[0]).toMatchObject({ projectName: 'Blog', serviceName: 'cms', status: 'online' })
    // no Docker connected: the server's size is unknown
    expect(host).toBeNull()
  })

  it('gives the CPU and memory now of a running service and none of one that stopped', async () => {
    const { now, api, current, service } = overviewSetup()
    service('svc_api_000001', { deployed: { memoryMb: null, cpus: null } })
    service('svc_old_000001', { desired: 'stopped', deployed: { memoryMb: null, cpus: null } })
    current.set('svc_api_000001', { t: now, cpu: 12.5, mem: 200 * MB, memLimit: 0, rx: 0, tx: 0 })
    const { services } = await api.overview()
    expect(services.find((s) => s.serviceSlug === 'api')?.now).toEqual({ cpu: 12.5, memBytes: 200 * MB })
    expect(services.find((s) => s.serviceSlug === 'old')).toMatchObject({
      now: null,
      desiredState: 'stopped',
    })
  })

  it('takes the limits from the active deployment, not from newer settings, and none of a service never deployed', async () => {
    const { api, service } = overviewSetup()
    // deployed with 512 MB and 1.5 CPUs; 1 GB was applied since, but its deploy failed
    service('svc_api_000001', {
      settings: { memoryMb: 1024, cpus: 2 },
      deployed: { memoryMb: 512, cpus: 1.5 },
    })
    service('svc_new_000001', { settings: null })
    const { services } = await api.overview()
    expect(services.find((s) => s.serviceSlug === 'api')?.limits).toEqual({ memoryMb: 512, cpus: 1.5 })
    expect(services.find((s) => s.serviceSlug === 'new')).toMatchObject({
      limits: null,
      highest: null,
      hours: 0,
    })
  })

  it('gives the highest stored minute of the last 7 days and the hours stored, older minutes left out', async () => {
    const { api, service, minutes } = overviewSetup()
    service('svc_api_000001', { deployed: { memoryMb: null, cpus: null } })
    // over a week ago, far higher: not counted
    minutes('svc_api_000001', 7 * 1440 + 30, 20, 90, 900)
    // 30 hours of this week, the last minute a busy one
    minutes('svc_api_000001', 30 * 60, 30 * 60 - 1, 5, 100)
    minutes('svc_api_000001', 1, 1, 40, 300)
    const { services } = await api.overview()
    expect(services[0]?.highest).toEqual({ cpu: 40, memBytes: 300 * MB })
    expect(services[0]?.hours).toBe(30)
  })

  it('leaves the minutes of a deploy out of the highest, but counts them in the hours', async () => {
    const { api, service, minutes, deployWindow } = overviewSetup()
    service('svc_api_000001', { deployed: { memoryMb: null, cpus: null } })
    minutes('svc_api_000001', 120, 60, 5, 100)
    // a start-first deploy ran old and new side by side for two minutes: the samples add up
    minutes('svc_api_000001', 60, 2, 10, 200)
    deployWindow('svc_api_000001', 2, 60, 59)
    minutes('svc_api_000001', 58, 58, 6, 120)
    const { services } = await api.overview()
    expect(services[0]?.highest).toEqual({ cpu: 6, memBytes: 120 * MB })
    expect(services[0]?.hours).toBe(2)
  })

  it('asks the database at most once a minute: the stored minutes change only then', async () => {
    const { now, api, service, minutes } = overviewSetup()
    service('svc_api_000001', { deployed: { memoryMb: null, cpus: null } })
    minutes('svc_api_000001', 10, 5, 5, 100)
    expect((await api.overview()).services[0]?.highest?.memBytes).toBe(100 * MB)
    // the sampler stores the minute that just ended
    minutes('svc_api_000001', 1, 1, 5, 150)
    expect((await api.overview()).services[0]?.highest?.memBytes).toBe(100 * MB)
    vi.setSystemTime(now + MIN)
    expect((await api.overview()).services[0]?.highest?.memBytes).toBe(150 * MB)
  })

  it('has no highest minute for a service whose every stored minute was a deploy', async () => {
    const { api, service, minutes, deployWindow } = overviewSetup()
    service('svc_api_000001', { deployed: { memoryMb: null, cpus: null } })
    minutes('svc_api_000001', 10, 2, 10, 200)
    deployWindow('svc_api_000001', 2, 10, 9)
    const { services } = await api.overview()
    expect(services[0]).toMatchObject({ highest: null, hours: 2 / 60 })
  })
})
