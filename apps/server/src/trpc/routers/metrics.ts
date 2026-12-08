import { idSchema } from '@space-station/shared'
import { z } from 'zod'
import { type DeploymentRow, deploymentSpec, getDeployment } from '#/core/records.ts'
import { INTERVAL_MS, type Sample } from '#/metrics/sampler.ts'
import { protectedProcedure, router } from '../init.ts'
import { requireService } from '../views.ts'

const RANGES = { '1h': 60, '6h': 360, '24h': 1440, '7d': 10_080 } as const

export const metricsRouter = router({
  /**
   * CPU, memory and network of a service. The last hour comes from 10-second samples in memory (plus stored minutes
   * from before a restart); longer ranges from one-minute averages, grouped to keep about 360 points. The deployments
   * that started in the range mark the charts.
   */
  service: protectedProcedure
    .input(z.object({ serviceId: idSchema, range: z.enum(['1h', '6h', '24h', '7d']).default('1h') }))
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
      const recent = ctx.app.metrics.recent(svc.id)
      let points = stored
      if (input.range === '1h') {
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
        intervalSeconds: input.range === '1h' ? INTERVAL_MS / 1000 : group * 60,
        deployments,
      }
    }),
})
