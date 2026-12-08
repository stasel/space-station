import { type Change, channel } from '#/bus.ts'
import { protectedProcedure, router } from '../init.ts'

export const eventsRouter = router({
  /** One stream per browser tab: tells it which queries to refetch. */
  changes: protectedProcedure.subscription(async function* ({ ctx, signal }) {
    const ch = channel<Change>(signal)
    const off = ctx.app.bus.onChange(ch.push)
    try {
      yield { kind: 'system' } as Change
      yield* ch.iterator
    } finally {
      off()
    }
  }),
})
