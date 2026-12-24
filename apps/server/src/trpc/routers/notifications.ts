/**
 * The notification channels (Settings → Notifications). A token, or a webhook header's value, is sealed when it is
 * saved and never sent back: the list only says that there is one, and a save or a test without it uses the stored
 * one, for the same server only.
 */
import {
  type ChannelConfigInput,
  channelConfigSchema,
  channelEventsSchema,
  channelNameSchema,
  channelOrigin,
  idSchema,
  notificationEvents,
} from '@space-station/shared'
import { z } from 'zod'
import type { App } from '#/app.ts'
import { audit } from '#/db/audit.ts'
import { newId } from '#/ids.ts'
import {
  type ChannelRow,
  channelConfig,
  channelEvents,
  channelTarget,
  getChannel,
  listChannels,
  toStoredConfig,
} from '#/notify/channels.ts'
import { testMessage } from '#/notify/messages.ts'
import { recordResult } from '#/notify/notifier.ts'
import { fail, notFound, protectedProcedure, router } from '../init.ts'

const channel = (app: App, id: string): ChannelRow => getChannel(app, id) ?? notFound('Notification channel')

/** Names tell the channels apart in the list and in the audit log. */
function refuseTakenName(app: App, name: string, exceptId: string | null): void {
  const taken = app.db.get(
    'SELECT 1 AS x FROM notification_channels WHERE name = :name COLLATE NOCASE AND id IS NOT :id',
    { name, id: exceptId },
  )
  if (taken) fail(`There is already a channel named ${name}`, 'CONFLICT')
}

/**
 * The `config` column for what the dialog sent: a new secret sealed, or `saved`'s kept. The stored one only goes to
 * the server it was entered for: with another address it could be sent, by whoever is at an open Settings page, to a
 * server of theirs that reads it.
 */
function configFor(app: App, input: ChannelConfigInput, saved: ChannelRow | null): string {
  if (saved && saved.type !== input.type) fail('The type of a channel cannot change: add another one')
  const word = input.type === 'webhook' ? "the header's value" : 'the token'
  const noHeader = input.type === 'webhook' && input.headerName === null
  let sealed: string | null = null
  if (!noHeader && typeof input.secret === 'string') sealed = app.box.seal(input.secret)
  else if (!noHeader && input.secret === undefined && saved) {
    const before = channelConfig(saved)
    sealed = before.secret ?? null
    if (sealed !== null && channelOrigin(before.url) !== channelOrigin(input.url))
      fail(`This is another server's address: enter ${word} again`)
  }
  if (sealed === null && (input.type === 'gotify' || (input.type === 'webhook' && !noHeader)))
    fail(input.type === 'gotify' ? "Enter the application's token" : "Enter the header's value")
  return JSON.stringify(toStoredConfig(input, sealed))
}

export const notificationsRouter = router({
  list: protectedProcedure.query(({ ctx }) =>
    listChannels(ctx.app).map((row) => {
      const { url, topic, headerName, secret } = channelConfig(row)
      return {
        id: row.id,
        type: row.type,
        name: row.name,
        enabled: row.enabled === 1,
        events: channelEvents(row),
        url,
        topic: topic ?? null,
        headerName: headerName ?? null,
        /** There is a token, or a header's value; what it is stays on the server. */
        secretSet: secret !== undefined,
        lastSentAt: row.last_sent_at,
        lastError: row.last_error,
      }
    }),
  ),

  create: protectedProcedure
    .input(
      z.object({
        name: channelNameSchema,
        events: channelEventsSchema.default([...notificationEvents]),
        config: channelConfigSchema,
      }),
    )
    .mutation(({ ctx, input }) => {
      const { app } = ctx
      refuseTakenName(app, input.name, null)
      const id = newId()
      app.db.run(
        `INSERT INTO notification_channels (id, type, name, enabled, config, events)
         VALUES (:id, :type, :name, 1, :config, :events)`,
        {
          id,
          type: input.config.type,
          name: input.name,
          config: configFor(app, input.config, null),
          events: JSON.stringify(input.events),
        },
      )
      audit(app.db, {
        actor: ctx.user.username,
        action: 'notifications.create',
        target: input.name,
        detail: input.config.type,
        ip: ctx.ip,
      })
      app.bus.change({ kind: 'settings' })
      return { id }
    }),

  /** What is left out stays as it is: the list's switch sends only `enabled`. */
  update: protectedProcedure
    .input(
      z.object({
        id: idSchema,
        name: channelNameSchema.optional(),
        enabled: z.boolean().optional(),
        events: channelEventsSchema.optional(),
        config: channelConfigSchema.optional(),
      }),
    )
    .mutation(({ ctx, input }) => {
      const { app } = ctx
      const row = channel(app, input.id)
      if (input.name !== undefined) refuseTakenName(app, input.name, row.id)
      const config = input.config ? configFor(app, input.config, row) : row.config
      const name = input.name ?? row.name
      const enabled = input.enabled ?? row.enabled === 1
      app.db.run(
        `UPDATE notification_channels SET name = :name, enabled = :enabled, events = :events, config = :config,
           last_error = CASE WHEN config = :config THEN last_error END WHERE id = :id`,
        {
          id: row.id,
          name,
          enabled,
          events: input.events ? JSON.stringify(input.events) : row.events,
          // an error of the settings before says nothing about these
          config,
        },
      )
      const changed = [
        name !== row.name ? `renamed from ${row.name}` : '',
        enabled !== (row.enabled === 1) ? (enabled ? 'switched on' : 'switched off') : '',
        input.events && JSON.stringify(input.events) !== row.events ? 'events' : '',
        config !== row.config ? 'settings' : '',
      ].filter(Boolean)
      audit(app.db, {
        actor: ctx.user.username,
        action: 'notifications.update',
        target: name,
        detail: changed.join(', '),
        ip: ctx.ip,
      })
      app.notify.channelChanged(row.id)
      app.bus.change({ kind: 'settings' })
      return { ok: true }
    }),

  delete: protectedProcedure.input(z.object({ id: idSchema })).mutation(({ ctx, input }) => {
    const { app } = ctx
    const row = channel(app, input.id)
    app.db.run('DELETE FROM notification_channels WHERE id = :id', { id: row.id })
    audit(app.db, { actor: ctx.user.username, action: 'notifications.delete', target: row.name, ip: ctx.ip })
    app.notify.channelChanged(row.id)
    app.bus.change({ kind: 'settings' })
    return { ok: true }
  }),

  /**
   * Sends a test message and answers what the server said: to a saved channel (`id`), or with the settings in the
   * dialog (`config`), whose missing token is the saved one's. Kept as the channel's last result only when it was sent
   * with the settings that are saved.
   */
  test: protectedProcedure
    .input(
      z
        .object({
          id: idSchema.optional(),
          /** What the dialog calls it, for the audit log. */
          name: z.string().trim().max(200).optional(),
          config: channelConfigSchema.optional(),
        })
        .refine((v) => v.id !== undefined || v.config !== undefined, 'Name a channel or give its settings'),
    )
    .mutation(async ({ ctx, input }) => {
      const { app } = ctx
      const saved = input.id === undefined ? null : channel(app, input.id)
      const row = input.config
        ? { type: input.config.type, config: configFor(app, input.config, saved) }
        : (saved ?? notFound('Notification channel'))
      const result = await app.notify.test(channelTarget(app, row), testMessage(Date.now()))
      if (saved && saved.config === row.config) recordResult(app, saved, result)
      audit(app.db, {
        actor: ctx.user.username,
        action: 'notifications.test',
        target: saved?.name || input.name || 'a new channel',
        detail: result.message,
        ip: ctx.ip,
      })
      if (!saved || saved.config !== row.config) app.bus.change({ kind: 'settings' })
      return result
    }),
})
