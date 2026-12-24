import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { notificationEvents } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { Bus } from '#/bus.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import type { SendResult, Target } from '#/notify/channels.ts'
import { Notifier } from '#/notify/notifier.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// The notification channels' API (trpc/routers/notifications.ts): secrets are sealed, never sent back and only ever
// used for the server they were entered for; every change is audited by the channel's name.

const quiet: Record<string, unknown> = { info() {}, warn() {}, debug() {}, error() {} }
const SECRET = 'tk_very-secret-token'

let dir: string
let app: App
let changes: string[]
let tested: Target[]
let answer: SendResult

const caller = (signedIn = true) =>
  appRouter.createCaller({
    app,
    user: signedIn ? { userId: 'u1', username: 'admin', tokenHash: 'x' } : null,
    token: signedIn ? 't' : null,
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  }).notifications

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'space-station-notifications-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  changes = []
  tested = []
  answer = { ok: true, message: 'ntfy.lan accepted it (200)' }
  app = {
    db,
    box: new SecretBox(randomBytes(32)),
    cfg: { port: 3000 },
    settings: new Settings(db),
    bus: new Bus(),
    log: quiet,
    instanceId: 'inst1',
  } as unknown as App
  app.bus.onChange((c) => changes.push(c.kind))
  app.notify = new Notifier(app, async (t) => {
    tested.push(t)
    return answer
  })
})

afterEach(async () => {
  await app.notify.stop()
  app.db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

const ntfy = { type: 'ntfy', url: 'https://ntfy.lan', topic: 'alerts' } as const
const webhook = { type: 'webhook', url: 'https://hook.lan/a/KEY', headerName: 'X-Secret' } as const
const stored = () =>
  app.db.get<{ config: string; events: string; enabled: number; last_error: string | null }>(
    'SELECT * FROM notification_channels',
  )
const audits = () => listAudit(app.db, 20).map((a) => [a.action, a.target, a.detail])

describe('list', () => {
  it('says that there is a token, never what it is, and stores it sealed', async () => {
    const { id } = await caller().create({ name: 'Phone', config: { ...ntfy, secret: SECRET } })
    const list = await caller().list()
    expect(list).toEqual([
      {
        id,
        type: 'ntfy',
        name: 'Phone',
        enabled: true,
        events: [...notificationEvents],
        url: 'https://ntfy.lan',
        topic: 'alerts',
        headerName: null,
        secretSet: true,
        lastSentAt: null,
        lastError: null,
      },
    ])
    expect(JSON.stringify(list)).not.toContain('secret-token')
    const config = JSON.parse(stored()?.config ?? '{}')
    expect(JSON.stringify(stored())).not.toContain(SECRET)
    expect(app.box.open(config.secret)).toBe(SECRET)
    expect(JSON.stringify(audits())).not.toContain(SECRET)
  })

  it('needs a session', async () => {
    await expect(caller(false).list()).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(caller(false).test({ config: ntfy })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('is in order of name', async () => {
    for (const name of ['phone', 'Desk', 'attic']) await caller().create({ name, config: ntfy })
    expect((await caller().list()).map((c) => c.name)).toEqual(['attic', 'Desk', 'phone'])
  })
})

describe('create and update', () => {
  it('refuses what cannot work', async () => {
    const create = (config: never) => caller().create({ name: 'x', config })
    await expect(create({ type: 'gotify', url: 'http://g' } as never)).rejects.toThrow(/application's token/)
    await expect(create(webhook as never)).rejects.toThrow(/Enter the header's value/)
    await expect(create({ ...ntfy, url: 'ftp://x' } as never)).rejects.toThrow(/http:\/\/ or https:\/\//)
    await expect(create({ ...ntfy, topic: 'a b' } as never)).rejects.toThrow(/letters, digits/)
    await expect(create({ ...webhook, secret: 'a\r\nb: c' } as never)).rejects.toThrow(/ordinary punctuation/)
    expect(stored()).toBeUndefined()
  })

  it('refuses a name another channel has', async () => {
    await caller().create({ name: 'Phone', config: ntfy })
    await expect(caller().create({ name: 'phone', config: ntfy })).rejects.toMatchObject({ code: 'CONFLICT' })
    const { id } = await caller().create({ name: 'Desk', config: ntfy })
    await expect(caller().update({ id, name: 'PHONE' })).rejects.toMatchObject({ code: 'CONFLICT' })
    await caller().update({ id, name: 'desk' })
  })

  it('switches a channel without touching the rest', async () => {
    const { id } = await caller().create({
      name: 'Phone',
      events: ['backup', 'deploy-failed'],
      config: { ...ntfy, secret: SECRET },
    })
    const before = stored()
    app.db.run(`UPDATE notification_channels SET last_error = 'refused'`)
    await caller().update({ id, enabled: false })
    expect(stored()).toEqual({ ...before, enabled: 0, last_error: 'refused' })
    expect((await caller().list())[0]?.events).toEqual(['deploy-failed', 'backup'])
  })

  it('keeps the stored token when none is sent, replaces it with a new one and removes it for null', async () => {
    const { id } = await caller().create({ name: 'Phone', config: { ...ntfy, secret: SECRET } })
    const opened = () => {
      const { secret } = JSON.parse(stored()?.config ?? '{}')
      return secret === undefined ? null : app.box.open(secret)
    }
    await caller().update({ id, config: { ...ntfy, topic: 'other' } })
    expect(opened()).toBe(SECRET)
    await caller().update({ id, config: { ...ntfy, secret: 'tk_new-token' } })
    expect(opened()).toBe('tk_new-token')
    await caller().update({ id, config: { ...ntfy, secret: null } })
    expect(opened()).toBeNull()
  })

  it('never sends the stored token to another server', async () => {
    const { id } = await caller().create({ name: 'Phone', config: { ...ntfy, secret: SECRET } })
    const elsewhere = { ...ntfy, url: 'https://evil.lan' }
    await expect(caller().update({ id, config: elsewhere })).rejects.toThrow(/enter the token again/)
    await expect(caller().test({ id, config: elsewhere })).rejects.toThrow(/enter the token again/)
    // plain HTTP to the same host shows it to the LAN
    await expect(caller().test({ id, config: { ...ntfy, url: 'http://ntfy.lan' } })).rejects.toThrow(
      /enter the token again/,
    )
    expect(tested).toEqual([])
    await caller().update({ id, config: { ...elsewhere, secret: 'tk_theirs' } })
    expect((await caller().list())[0]?.url).toBe('https://evil.lan')
  })

  it('drops the value of a header that is taken out', async () => {
    const { id } = await caller().create({ name: 'Hook', config: { ...webhook, secret: 'abcdef' } })
    await caller().update({ id, config: { ...webhook, headerName: null } })
    expect((await caller().list())[0]).toMatchObject({ headerName: null, secretSet: false })
  })

  it('does not change the type of a channel', async () => {
    const { id } = await caller().create({ name: 'Hook', config: { ...webhook, secret: 'abcdef' } })
    await expect(caller().update({ id, config: ntfy })).rejects.toThrow(/type of a channel cannot change/)
  })

  it('forgets the last error once the settings are others', async () => {
    const { id } = await caller().create({ name: 'Phone', config: { ...ntfy, secret: SECRET } })
    app.db.run(`UPDATE notification_channels SET last_error = 'refused'`)
    await caller().update({ id, name: 'Phone 2', config: ntfy })
    expect(stored()?.last_error).toBe('refused')
    await caller().update({ id, config: { ...ntfy, topic: 'other' } })
    expect(stored()?.last_error).toBeNull()
  })

  it('audits every change by the name, and tells the open pages', async () => {
    const { id } = await caller().create({ name: 'Phone', config: ntfy })
    await caller().update({ id, name: 'Desk', enabled: false, events: ['backup'] })
    await caller().delete({ id })
    expect(audits()).toEqual([
      ['notifications.delete', 'Desk', ''],
      ['notifications.update', 'Desk', 'renamed from Phone, switched off, events'],
      ['notifications.create', 'Phone', 'ntfy'],
    ])
    expect(changes).toEqual(['settings', 'settings', 'settings'])
    expect(await caller().list()).toEqual([])
    await expect(caller().delete({ id })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('test', () => {
  it('sends with the settings in the dialog, and answers what the server said', async () => {
    const r = await caller().test({ name: 'New one', config: { ...ntfy, secret: SECRET } })
    expect(r).toEqual(answer)
    expect(tested).toEqual([
      { type: 'ntfy', url: 'https://ntfy.lan', topic: 'alerts', headerName: null, secret: SECRET },
    ])
    expect(audits()).toEqual([['notifications.test', 'New one', 'ntfy.lan accepted it (200)']])
    expect(changes).toEqual(['settings'])
  })

  it('uses the stored token of a saved channel, and keeps the result only for the saved settings', async () => {
    const { id } = await caller().create({ name: 'Phone', config: { ...ntfy, secret: SECRET } })
    answer = { ok: false, message: 'ntfy.lan answered 403: forbidden' }
    expect(await caller().test({ id, config: { ...ntfy, topic: 'draft' } })).toEqual(answer)
    expect(tested.at(-1)).toMatchObject({ topic: 'draft', secret: SECRET })
    expect((await caller().list())[0]?.lastError).toBeNull()
    await caller().test({ id, config: ntfy })
    expect((await caller().list())[0]?.lastError).toBe('ntfy.lan answered 403: forbidden')
    answer = { ok: true, message: 'ok' }
    await caller().test({ id })
    expect((await caller().list())[0]).toMatchObject({ lastError: null, lastSentAt: expect.any(Number) })
  })

  it('needs a channel or settings', async () => {
    await expect(caller().test({})).rejects.toThrow()
    await expect(caller().test({ id: 'unknown-id' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})
