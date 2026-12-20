import { idSchema } from '@space-station/shared'
import { z } from 'zod'
import type { App } from '#/app.ts'
import { channel } from '#/bus.ts'
import {
  type DeploymentRow,
  deploymentSpec,
  getDeployment,
  listAllServices,
  type Service,
} from '#/core/records.ts'
import type { Db } from '#/db/sqlite.ts'
import { hostResources } from '#/docker/host.ts'
import { LIVE_MS } from '#/metrics/live.ts'
import { INTERVAL_MS, type Sample } from '#/metrics/sampler.ts'
import { protectedProcedure, router } from '../init.ts'
import { requireService } from '../views.ts'

const RANGES = { '10m': LIVE_MS / 60_000, '1h': 60, '6h': 360, '24h': 1440, '7d': 10_080 } as const
const RANGE_NAMES = ['10m', '1h', '6h', '24h', '7d'] as const satisfies readonly (keyof typeof RANGES)[]

/** What the stored minutes of the last 7 days say of one service (`weekOfMinutes`). */
interface WeekOfMinutes {
  /** Stored minutes, deploy minutes included. */
  minutes: number
  /** The highest one-minute averages outside deploys; null when every stored minute was one. */
  cpu: number | null
  mem: number | null
}

/**
 * The highest stored minute of each service over the last 7 days, and how many minutes are stored. Minutes when a
 * deployment of the service ran (from its start to its finish, or to now while it still runs) are left out of the
 * highest: a start-first deploy runs the old and the new container side by side, and the sampler adds them up, while
 * a memory limit applies to each container. One grouped query for every service. The deploy minutes are listed
 * once (a recursive CTE over this week's deployments) and joined by service and minute: a correlated EXISTS per
 * stored minute took seconds on a week of 40 services, this takes milliseconds. The CAST gives the listed minutes
 * the stored column's type, without which SQLite's automatic index would cover the service alone.
 */
function queryWeekOfMinutes(db: Db, now: number): Map<string, WeekOfMinutes> {
  const from = Math.floor(now / 60_000) - RANGES['7d']
  const rows = db.all<{ id: string; minutes: number; cpu: number | null; mem: number | null }>(
    `WITH RECURSIVE deploy_windows (service_id, minute, last) AS (
       SELECT service_id, MAX(started_at / 60000, :from), COALESCE(finished_at, :now) / 60000 FROM deployments
       WHERE started_at IS NOT NULL AND COALESCE(finished_at, :now) >= :from * 60000
         AND (finished_at IS NOT NULL OR status IN ('queued', 'building', 'deploying'))
       UNION ALL
       SELECT service_id, minute + 1, last FROM deploy_windows WHERE minute < last
     ),
     deploy_minutes AS MATERIALIZED (
       SELECT DISTINCT service_id, CAST(minute AS INTEGER) AS minute FROM deploy_windows
     )
     SELECT m.service_id AS id, COUNT(*) AS minutes,
            MAX(CASE WHEN d.minute IS NULL THEN m.cpu_pct END) AS cpu,
            MAX(CASE WHEN d.minute IS NULL THEN m.mem_bytes END) AS mem
     FROM metrics_1m m
     LEFT JOIN deploy_minutes d ON d.service_id = m.service_id AND d.minute = m.minute
     WHERE m.minute >= :from
     GROUP BY m.service_id`,
    // integers, not REAL: the minutes are whole numbers to compare and divide
    { from: BigInt(from), now: BigInt(now) },
  )
  return new Map(rows.map((r) => [r.id, { minutes: r.minutes, cpu: r.cpu, mem: r.mem }]))
}

/** Per database: the minute it was asked in, and the answer. */
const weeks = new WeakMap<Db, { minute: number; rows: Map<string, WeekOfMinutes> }>()

/**
 * `queryWeekOfMinutes`, asked at most once a minute: the sampler stores each minute once it is over, while the
 * Resources page asks every 10 s.
 */
function weekOfMinutes(app: App, now: number): Map<string, WeekOfMinutes> {
  const minute = Math.floor(now / 60_000)
  const kept = weeks.get(app.db)
  if (kept?.minute === minute) return kept.rows
  const rows = queryWeekOfMinutes(app.db, now)
  weeks.set(app.db, { minute, rows })
  return rows
}

/** The limits a service runs with: its active deployment's, as `metrics.service` takes them. Null without any. */
function runningLimits(app: App, svc: Service, active: DeploymentRow | null) {
  try {
    const spec = active ? deploymentSpec(app, active) : svc.spec
    return spec ? { cpus: spec.resources.cpus, memoryMb: spec.resources.memoryMb } : null
  } catch {
    // a deployment whose settings cannot be read: its row shows no limits rather than break the page
    return null
  }
}

export const metricsRouter = router({
  /**
   * CPU, memory and network of a service. The last 10 minutes and the last hour come from 10-second samples in memory
   * (plus stored minutes from before a restart); longer ranges from one-minute averages, grouped to keep about 360
   * points. The deployments that started in the range mark the charts. The Metrics tab adds the points every 2 s of
   * `metrics.live` to the last 10 minutes.
   */
  service: protectedProcedure
    .input(z.object({ serviceId: idSchema, range: z.enum(RANGE_NAMES).default('1h') }))
    .query(({ ctx, input }) => {
      const svc = requireService(ctx.app, input.serviceId)
      const minutes = RANGES[input.range]
      const now = Date.now()
      const nowMinute = Math.floor(now / 60_000)
      const from = nowMinute - minutes
      const group = Math.max(1, Math.round(minutes / 360))
      const rows = ctx.app.db.all<{
        m: number
        cpu: number
        mem: number
        lim: number
        rx: number
        tx: number
      }>(
        `SELECT (minute / :g) * :g AS m, AVG(cpu_pct) AS cpu, AVG(mem_bytes) AS mem, MAX(mem_limit) AS lim,
                SUM(net_rx) AS rx, SUM(net_tx) AS tx
         FROM metrics_1m WHERE service_id = :s AND minute >= :from GROUP BY m ORDER BY m`,
        // node:sqlite binds a JS number as REAL, and REAL division would group nothing
        { g: BigInt(group), s: svc.id, from },
      )
      const stored: Sample[] = rows.map((r) => {
        // traffic per second of the group; the first and the last group can be cut short by the range and the
        // current minute (not stored yet)
        const secs = Math.max(1, Math.min(r.m + group, nowMinute) - Math.max(r.m, from)) * 60
        return {
          t: r.m * 60_000,
          cpu: Math.round(r.cpu * 100) / 100,
          mem: Math.round(r.mem),
          memLimit: r.lim,
          rx: r.rx / secs,
          tx: r.tx / secs,
        }
      })
      const fromSamples = input.range === '10m' || input.range === '1h'
      // the sampler keeps the last hour
      const recent = ctx.app.metrics.recent(svc.id).filter((s) => s.t >= now - minutes * 60_000)
      let points = stored
      if (fromSamples) {
        const firstRecent = recent[0]?.t ?? Number.POSITIVE_INFINITY
        points = [...stored.filter((p) => p.t < firstRecent - 60_000), ...recent]
      }
      // a queued deployment has not started yet: it marks the time it was created
      const deployments = ctx.app.db.all<
        Pick<DeploymentRow, 'id' | 'seq' | 'status' | 'trigger'> & { at: number }
      >(
        `SELECT id, seq, status, trigger, COALESCE(started_at, created_at) AS at FROM deployments
         WHERE service_id = :s AND COALESCE(started_at, created_at) BETWEEN :from AND :now ORDER BY at, seq`,
        { s: svc.id, from: from * 60_000, now },
      )
      // what runs: the active deployment's limits, not those of a newer spec whose deploy failed
      const active = svc.activeDeploymentId ? getDeployment(ctx.app, svc.activeDeploymentId) : null
      const spec = active ? deploymentSpec(ctx.app, active) : svc.spec
      return {
        points,
        current: ctx.app.metrics.current(svc.id),
        limits: { cpus: spec?.resources.cpus ?? null, memoryMb: spec?.resources.memoryMb ?? null },
        intervalSeconds: fromSamples ? INTERVAL_MS / 1000 : group * 60,
        deployments,
      }
    }),

  /**
   * The Metrics tab's last 10 minutes, live: a point every 2 s of the service's running containers (`LiveMetrics`).
   * First the points already made (`reset`: the streams outlive the last viewer by a minute, and every viewer shares
   * them), then each new one. Nothing comes while no container runs. What came before the first point is
   * metrics.service's.
   */
  live: protectedProcedure.input(z.object({ serviceId: idSchema })).subscription(async function* ({
    ctx,
    input,
    signal,
  }) {
    const svc = requireService(ctx.app, input.serviceId)
    const ch = channel<Sample>(signal)
    const { samples, off } = ctx.app.liveMetrics.watch(svc.id, ch.push)
    try {
      yield { points: samples, reset: true }
      for await (const s of ch.iterator) yield { points: [s], reset: false }
    } finally {
      off()
    }
  }),

  /**
   * Every service of every project, for the Resources page: its CPU and memory now (null while it does not run), the
   * limits it runs with (the active deployment's, not newer settings; null for a service never deployed), the highest
   * stored minute of the last 7 days outside deploys and how many hours of minutes are stored. Plus the server's
   * CPUs and memory (null while Docker cannot say).
   */
  overview: protectedProcedure.query(async ({ ctx }) => {
    const { app } = ctx
    const now = Date.now()
    const projects = new Map(
      app.db
        .all<{ id: string; slug: string; name: string }>('SELECT id, slug, name FROM projects')
        .map((p) => [p.id, p]),
    )
    const week = weekOfMinutes(app, now)
    const services = listAllServices(app)
      .flatMap((svc) => {
        const project = projects.get(svc.projectId)
        return project ? [{ svc, project }] : []
      })
      .sort(
        (a, b) =>
          a.project.name.localeCompare(b.project.name, undefined, { sensitivity: 'base' }) ||
          a.project.id.localeCompare(b.project.id) ||
          a.svc.position - b.svc.position,
      )
      .map(({ svc, project }) => {
        const { status, active } = app.engine.status(svc)
        const current = app.metrics.current(svc.id)
        const stored = week.get(svc.id)
        return {
          serviceId: svc.id,
          serviceSlug: svc.slug,
          serviceName: svc.name,
          icon: svc.icon,
          iconColor: svc.iconColor,
          projectSlug: project.slug,
          projectName: project.name,
          status,
          desiredState: svc.desiredState,
          now: current ? { cpu: current.cpu, memBytes: current.mem } : null,
          limits: runningLimits(app, svc, active),
          highest:
            stored && stored.cpu !== null && stored.mem !== null
              ? { cpu: Math.round(stored.cpu * 100) / 100, memBytes: stored.mem }
              : null,
          hours: stored ? stored.minutes / 60 : 0,
        }
      })
    return { services, host: await hostResources(app) }
  }),
})
