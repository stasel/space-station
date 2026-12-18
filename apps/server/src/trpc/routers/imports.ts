import { applyImport, ImportError, importInputSchema, previewImport } from '#/import/plan.ts'
import { fail, protectedProcedure, router } from '../init.ts'

/**
 * Importing a Compose file or `docker run` commands as staged services (import/plan.ts). Both are mutations, the
 * preview too though it changes nothing: its input is a whole file with its secrets, which must not travel in a
 * query's URL.
 */
export const importsRouter = router({
  /** What the import would stage, with notes on what is done another way or left out. Secret values are blanked. */
  preview: protectedProcedure.input(importInputSchema).mutation(({ ctx, input }) => {
    try {
      return previewImport(ctx.app, input)
    } catch (err) {
      if (err instanceof ImportError) fail(err.message)
      throw err
    }
  }),

  /** Stages it: a new project or services of an existing one, never deployed. */
  stage: protectedProcedure.input(importInputSchema).mutation(({ ctx, input }) => {
    try {
      return applyImport(ctx.app, input, { actor: ctx.user.username, ip: ctx.ip })
    } catch (err) {
      if (err instanceof ImportError) fail(err.message)
      throw err
    }
  }),
})
