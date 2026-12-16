import { idSchema } from '@space-station/shared'
import { z } from 'zod'
import { getProject, type Service } from '#/core/records.ts'
import { audit } from '#/db/audit.ts'
import {
  checkAll,
  checkOne,
  serverTimeZone,
  setAutoUpdate,
  startUpdate,
  UPDATE_CHECK_HOURS,
  updateTimeZone,
  validTimeZone,
} from '#/engine/updates.ts'
import { fail, protectedProcedure, router } from '../init.ts'
import { requireService } from '../views.ts'

/** Image updates (engine/updates.ts): the checks, the Update action, automatic updates and their settings. */

const checkHoursSchema = z
  .number()
  .int()
  .refine((h) => (UPDATE_CHECK_HOURS as readonly number[]).includes(h), 'Not one of the offered intervals')

function target(svc: Service, app: Parameters<typeof getProject>[0]): string {
  const project = getProject(app, svc.projectId)
  return project ? `${project.slug}/${svc.slug}` : svc.slug
}

export const updatesRouter = router({
  /** Settings → Updates: how often the checks run, when automatic updates run, and the last pass of each. */
  settings: protectedProcedure.query(({ ctx }) => {
    const s = ctx.app.settings
    return {
      checkHours: s.get('updateCheckHours'),
      autoHour: s.get('autoUpdateHour'),
      timeZone: updateTimeZone(ctx.app),
      /** Null when automatic updates follow the server's time zone (none was saved). */
      savedTimeZone: s.get('updateTimeZone'),
      serverTimeZone: serverTimeZone(),
      lastCheck: s.get('lastUpdateCheck'),
      lastAuto: s.get('lastAutoUpdate'),
      /** False for a start that checks nothing on its own (test, e2e, smoke): Check now still works. */
      scheduled: ctx.app.updateScheduled,
      autoServices:
        ctx.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM service_updates WHERE auto_update = 1')?.n ??
        0,
    }
  }),

  /**
   * Changes when the checks and the automatic updates run. The schedule reads the settings at every look, so nothing
   * restarts. The time zone is the browser's, sent with the hour, so 04:00 is 04:00 where the admin is.
   */
  setSettings: protectedProcedure
    .input(
      z.object({
        checkHours: checkHoursSchema.optional(),
        autoHour: z.number().int().min(0).max(23).optional(),
        timeZone: z.string().max(64).optional(),
      }),
    )
    .mutation(({ ctx, input }) => {
      const s = ctx.app.settings
      if (input.timeZone !== undefined && !validTimeZone(input.timeZone))
        fail(`Unknown time zone ${input.timeZone}`)
      if (input.checkHours !== undefined) s.set('updateCheckHours', input.checkHours)
      if (input.autoHour !== undefined) s.set('autoUpdateHour', input.autoHour)
      if (input.timeZone !== undefined) s.set('updateTimeZone', input.timeZone)
      audit(ctx.app.db, {
        actor: ctx.user.username,
        action: 'settings.updates',
        detail: Object.entries(input)
          .map(([k, v]) => `${k}=${v}`)
          .join(', '),
        ip: ctx.ip,
      })
      ctx.app.bus.change({ kind: 'settings' })
      return { ok: true }
    }),

  /** Checks every service now (Settings → Check now). Waits for the pass; one already running is the answer. */
  checkAll: protectedProcedure.mutation(async ({ ctx }) => checkAll(ctx.app)),

  /** Checks one service now (its sheet's Check now). */
  check: protectedProcedure.input(z.object({ id: idSchema })).mutation(async ({ ctx, input }) => {
    const svc = requireService(ctx.app, input.id)
    if (!svc.spec) fail('Apply the service first')
    return { outcome: await checkOne(ctx.app, svc.id) }
  }),

  /**
   * Installs the update: deploys the applied settings again, pulling the tag (or building the branch's newest commit),
   * health-checked and rolled back like any deploy. Refused as a redeploy is.
   */
  install: protectedProcedure.input(z.object({ id: idSchema })).mutation(({ ctx, input }) => {
    const svc = requireService(ctx.app, input.id)
    if (!svc.spec) fail('Apply the service first')
    if (svc.pendingDelete) fail('This service is staged for deletion')
    return { deploymentId: startUpdate(ctx.app, svc.id, ctx.user.username) }
  }),

  /** The service's "Update automatically" switch: at once, without staging or a deployment. */
  setAuto: protectedProcedure
    .input(z.object({ id: idSchema, enabled: z.boolean() }))
    .mutation(({ ctx, input }) => {
      const svc = requireService(ctx.app, input.id)
      if (!svc.spec) fail('Apply the service first')
      setAutoUpdate(ctx.app, svc.id, input.enabled)
      audit(ctx.app.db, {
        actor: ctx.user.username,
        action: 'service.auto_update',
        target: target(svc, ctx.app),
        detail: input.enabled ? 'on' : 'off',
        ip: ctx.ip,
      })
      ctx.app.bus.change({ kind: 'service', projectId: svc.projectId, serviceId: svc.id })
      ctx.app.bus.change({ kind: 'updates' })
      return { enabled: input.enabled }
    }),
})
