import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { Bus } from '#/bus.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { addToInbox, KEEP_DAYS, KEEP_NEWEST, listInbox, pruneInbox } from '#/notify/inbox.ts'
import { type Message, type Severity, testMessage } from '#/notify/messages.ts'
import { appRouter } from '#/trpc/router.ts'
import { pathParts, unreadBadge } from '../../../web/src/lib/inbox.ts'

// The notification center: what is kept (notify/inbox.ts), its API (trpc/routers/inbox.ts), and what the bell shows
// (apps/web/src/lib/inbox.ts).

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} }

let dir: string
let app: App
let changes: string[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'space-station-inbox-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  app = { db: new Db(file), bus: new Bus(), log: quiet } as unknown as App
  changes = []
  app.bus.onChange((c) => changes.push(c.kind))
})

afterEach(() => {
  app.db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

const caller = (signedIn = true) =>
  appRouter.createCaller({
    app,
    user: signedIn ? { userId: 'u1', username: 'admin', tokenHash: 'x' } : null,
    token: signedIn ? 't' : null,
    ip: '10.0.0.9',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  }).inbox

const add = (title: string, severity: Severity = 'error', over: Partial<Message> = {}) =>
  addToInbox(app, { ...testMessage(Date.now()), title, severity, ...over })
const titles = async () => (await caller().list({})).items.map((i) => i.title)

describe('the list', () => {
  it('has the newest first, a page at a time, and says when there are no older ones', async () => {
    for (const t of ['a', 'b', 'c', 'd', 'e']) add(t)
    const first = await caller().list({ limit: 2 })
    expect(first.items.map((i) => i.title)).toEqual(['e', 'd'])
    const second = await caller().list({ limit: 2, cursor: first.next })
    expect(second.items.map((i) => i.title)).toEqual(['c', 'b'])
    const last = await caller().list({ limit: 2, cursor: second.next })
    expect(last).toMatchObject({ items: [{ title: 'a' }], next: null })
    // a last page that is full has no older ones either
    expect((await caller().list({ limit: 5 })).next).toBeNull()
  })

  it('links to the page a message is about, but not to a service that is gone', async () => {
    app.db.run(
      `INSERT INTO projects (id, name, slug, created_at, updated_at) VALUES ('p1', 'Shop', 'shop', 0, 0)`,
    )
    app.db.run(
      `INSERT INTO services (id, project_id, slug, name, created_at, updated_at) VALUES ('s1', 'p1', 'api', 'API', 0, 0)`,
    )
    const about = (service: string) => ({
      project: 'shop',
      service,
      path: `/projects/shop?service=${service}`,
    })
    add('here', 'error', about('api'))
    add('gone', 'error', about('web'))
    add('copy', 'error', { path: '/system' })
    expect((await caller().list({})).items.map((i) => i.path)).toEqual([
      '/system',
      null,
      '/projects/shop?service=api',
    ])
  })

  it('keeps the newest, and none older than 90 days', () => {
    const day = 86_400_000
    add('old', 'info', { at: Date.now() - (KEEP_DAYS + 1) * day })
    const at = Date.now() - (KEEP_DAYS - 1) * day
    add('recent', 'info', { at })
    changes = []
    expect(pruneInbox(app)).toBe(1)
    expect(pruneInbox(app)).toBe(0)
    expect(changes).toEqual(['notifications'])
    expect(listInbox(app, null, 10)).toMatchObject([{ title: 'recent', at }])
    app.db.tx(() => {
      for (let i = 0; i < KEEP_NEWEST; i++) add(`n${i}`)
    })
    const kept = listInbox(app, null, KEEP_NEWEST + 10)
    expect(kept).toHaveLength(KEEP_NEWEST)
    expect(kept.at(-1)?.title).toBe('n0')
  })
})

describe('what was seen', () => {
  it('counts the unread, and the problems among them, until the page showed them', async () => {
    expect(await caller().unread()).toEqual({ total: 0, problems: 0 })
    add('crashed', 'error')
    add('unhealthy', 'warning')
    add('updated', 'success')
    add('update', 'info')
    expect(await caller().unread()).toEqual({ total: 4, problems: 2 })

    const { items } = await caller().list({})
    // one that comes in after the page asked stays unread
    add('later', 'info')
    changes = []
    // the oldest that was unread: also of those the page has not loaded yet
    expect(await caller().markRead({ upTo: items[0]?.id ?? 0 })).toEqual({ newFrom: items.at(-1)?.id })
    expect(await caller().unread()).toEqual({ total: 1, problems: 0 })
    expect((await caller().list({})).items.map((i) => i.read)).toEqual([false, true, true, true, true])
    expect(changes).toEqual(['notifications'])
    // nothing left to mark: no page is told to ask again, or it would ask for ever
    expect(await caller().markRead({ upTo: items[0]?.id ?? 0 })).toEqual({ newFrom: null })
    expect(changes).toEqual(['notifications'])
    // those read before are not new again
    const [later] = (await caller().list({})).items
    expect(await caller().markRead({ upTo: later?.id ?? 0 })).toEqual({ newFrom: later?.id })
  })
})

describe('the clean-up', () => {
  it('removes one, and is audited by its title', async () => {
    add('a')
    add('b')
    const [b] = listInbox(app, null, 1)
    changes = []
    await caller().remove({ id: b?.id ?? 0 })
    expect(await titles()).toEqual(['a'])
    // removed in another tab already
    await caller().remove({ id: b?.id ?? 0 })
    // the other open pages hear of it, once
    expect(changes).toEqual(['notifications'])
    expect(listAudit(app.db, 10).map((a) => [a.actor, a.action, a.target])).toEqual([
      ['admin', 'inbox.remove', 'b'],
    ])
  })

  it('clears what the page showed, and leaves what came in since', async () => {
    add('a')
    add('b')
    const upTo = listInbox(app, null, 1)[0]?.id ?? 0
    add('c')
    changes = []
    expect(await caller().clear({ upTo })).toEqual({ removed: 2 })
    expect(await titles()).toEqual(['c'])
    expect(await caller().clear({ upTo })).toEqual({ removed: 0 })
    expect(changes).toEqual(['notifications'])
    expect(listAudit(app.db, 10)).toMatchObject([{ action: 'inbox.clear', detail: '2' }])
  })

  it('never uses an id again, so an open page cannot remove or mark a message it did not show', async () => {
    add('a')
    const upTo = listInbox(app, null, 1)[0]?.id ?? 0
    await caller().clear({ upTo })
    add('b')
    await caller().clear({ upTo })
    expect(await titles()).toEqual(['b'])
  })
})

it('needs a session for everything', async () => {
  add('a')
  const anyone = caller(false)
  await expect(anyone.unread()).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  await expect(anyone.list({})).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  await expect(anyone.markRead({ upTo: 1 })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  await expect(anyone.remove({ id: 1 })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  await expect(anyone.clear({ upTo: 1 })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  expect(listInbox(app, null, 10)).toHaveLength(1)
})

describe('the bell', () => {
  it('has a red badge while a problem is unread, a blue one for news only, and none otherwise', () => {
    expect(unreadBadge(undefined)).toBeNull()
    expect(unreadBadge({ total: 0, problems: 0 })).toBeNull()
    expect(unreadBadge({ total: 3, problems: 0 })).toEqual({ tone: 'news', text: '3', words: '3 unread' })
    expect(unreadBadge({ total: 3, problems: 1 })).toEqual({
      tone: 'problem',
      text: '3',
      words: '3 unread, 1 problem',
    })
    expect(unreadBadge({ total: 120, problems: 2 })).toEqual({
      tone: 'problem',
      text: '99+',
      words: '120 unread, 2 problems',
    })
  })

  it('opens the page a message links to', () => {
    expect(pathParts('/projects/shop?service=api&deployment=d1')).toEqual({
      to: '/projects/shop',
      search: { service: 'api', deployment: 'd1' },
    })
    expect(pathParts('/system')).toEqual({ to: '/system', search: {} })
    expect(pathParts('/settings#notifications')).toEqual({
      to: '/settings',
      search: {},
      hash: 'notifications',
    })
  })
})
