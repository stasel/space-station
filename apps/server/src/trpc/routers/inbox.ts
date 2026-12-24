/**
 * The notification center (notify/inbox.ts): the bell's count, and the Notifications page's list with its clean-up.
 * What the page showed is marked as read by itself, so only the removals are audited.
 */
import { z } from 'zod'
import { audit } from '#/db/audit.ts'
import { clearInbox, listInbox, markInboxRead, removeFromInbox, unreadInbox } from '#/notify/inbox.ts'
import { protectedProcedure, router } from '../init.ts'

const id = z.number().int().positive()

export const inboxRouter = router({
  unread: protectedProcedure.query(({ ctx }) => unreadInbox(ctx.app)),

  /** The newest first, a page at a time: `next` is the cursor of the older ones, null at the end. */
  list: protectedProcedure
    .input(z.object({ cursor: id.nullish(), limit: z.number().int().min(1).max(100).default(50) }))
    .query(({ ctx, input }) => {
      // one more than asked for says whether there are older ones
      const items = listInbox(ctx.app, input.cursor ?? null, input.limit + 1)
      const more = items.length > input.limit
      if (more) items.pop()
      return { items, next: more ? (items.at(-1)?.id ?? null) : null }
    }),

  /** `newFrom`: the id of the oldest that was unread, null when none was. */
  markRead: protectedProcedure
    .input(z.object({ upTo: id }))
    .mutation(({ ctx, input }) => ({ newFrom: markInboxRead(ctx.app, input.upTo) })),

  remove: protectedProcedure.input(z.object({ id })).mutation(({ ctx, input }) => {
    const title = removeFromInbox(ctx.app, input.id)
    // removed in another tab already: that is what was asked for
    if (title !== null)
      audit(ctx.app.db, { actor: ctx.user.username, action: 'inbox.remove', target: title, ip: ctx.ip })
    return { ok: true }
  }),

  clear: protectedProcedure.input(z.object({ upTo: id })).mutation(({ ctx, input }) => {
    const removed = clearInbox(ctx.app, input.upTo)
    if (removed > 0)
      audit(ctx.app.db, {
        actor: ctx.user.username,
        action: 'inbox.clear',
        target: 'notifications',
        detail: String(removed),
        ip: ctx.ip,
      })
    return { removed }
  }),
})
