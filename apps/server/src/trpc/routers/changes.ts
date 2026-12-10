import { idSchema } from '@space-station/shared'
import { z } from 'zod'
import { saveSharedDraft } from '#/core/records.ts'
import { audit } from '#/db/audit.ts'
import { ApplyError, applyStaged, discardStaged, stagedSummary } from '#/engine/apply.ts'
import { fail, protectedProcedure, router } from '../init.ts'
import { requireProject } from '../views.ts'

export const changesRouter = router({
  summary: protectedProcedure.input(z.object({ projectId: idSchema })).query(async ({ ctx, input }) => {
    const project = requireProject(ctx.app, input.projectId)
    return stagedSummary(ctx.app, project)
  }),

  deploy: protectedProcedure.input(z.object({ projectId: idSchema })).mutation(async ({ ctx, input }) => {
    requireProject(ctx.app, input.projectId)
    try {
      return await applyStaged(ctx.app, input.projectId, ctx.user.username)
    } catch (err) {
      if (err instanceof ApplyError) fail(err.problems.join('\n'))
      throw err
    }
  }),

  discard: protectedProcedure.input(z.object({ projectId: idSchema })).mutation(({ ctx, input }) => {
    discardStaged(ctx.app, requireProject(ctx.app, input.projectId), ctx.user.username)
    return { ok: true }
  }),

  /**
   * Drops only the staged edits to the project's shared variables. Audited, as a service's Discard next to it in the
   * review is: nothing brings them back. Without the variables' names or values.
   */
  discardShared: protectedProcedure.input(z.object({ projectId: idSchema })).mutation(({ ctx, input }) => {
    const project = requireProject(ctx.app, input.projectId)
    saveSharedDraft(ctx.app, project.id, null)
    audit(ctx.app.db, {
      actor: ctx.user.username,
      action: 'changes.discard_shared',
      target: project.slug,
      ip: ctx.ip,
    })
    ctx.app.bus.change({ kind: 'project', projectId: project.id })
    return { ok: true }
  }),
})
