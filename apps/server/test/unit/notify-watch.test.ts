import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServiceStatus } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { Bus } from '#/bus.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { listInbox } from '#/notify/inbox.ts'
import { Notifier } from '#/notify/notifier.ts'
import { CHANGE_EVERY_MS, DOWN_FOR_MS, ONLINE_FOR_MS, ServiceWatch } from '#/notify/watch.ts'

// When a service that went down, or is back, is told (apps/server/src/notify/watch.ts), with a clock of the test's own
// and an engine that says what the test wants.

const quiet: Record<string, unknown> = { info() {}, warn() {}, debug() {}, error() {} }

let dir: string
let app: App
let watch: ServiceWatch
let titles: string[]
/** When what the last message tells of happened. */
let lastAt: number
let status: ServiceStatus
let busy: boolean
let engine: { busy(id: string): boolean; status(): unknown; states: { refreshed: boolean } }

function boot(): void {
  app.notify = new Notifier(app, async (_t, m) => {
    titles.push(m.title)
    lastAt = m.at
    return { ok: true, message: '' }
  })
  watch = new ServiceWatch(app)
  watch.start()
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 23, 12) })
  dir = mkdtempSync(join(tmpdir(), 'space-station-watch-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  titles = []
  status = 'online'
  busy = false
  engine = {
    busy: () => busy,
    status: () => ({ status, container: null }),
    states: { refreshed: true },
  }
  app = {
    db,
    settings: new Settings(db),
    bus: new Bus(),
    log: quiet,
    docker: { conn: {}, unreachable: null },
    instanceId: 'inst1',
    engine,
  } as unknown as App
  db.run(`INSERT INTO projects (id, name, slug, created_at, updated_at) VALUES ('p1', 'Shop', 'shop', 0, 0)`)
  db.run(
    `INSERT INTO services (id, project_id, slug, name, created_at, updated_at) VALUES ('s1', 'p1', 'api', 'API', 0, 0)`,
  )
  db.run(
    `INSERT INTO notification_channels (id, type, name, config, events)
     VALUES ('c1', 'webhook', 'c1', '{"url":"http://x"}', '["service-status"]')`,
  )
  boot()
})

afterEach(async () => {
  watch.stop()
  await app.notify.stop()
  vi.useRealTimers()
  app.db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
/** The service has this status from now on, and says so as the engine and the containers do. */
const becomes = async (s: ServiceStatus) => {
  status = s
  app.bus.change({ kind: 'service', projectId: 'p1', serviceId: 's1' })
  await wait(1)
}
const desired = (d: 'running' | 'stopped') => app.db.run('UPDATE services SET desired_state = :d', { d })
const told = () => app.db.get<{ state: string }>(`SELECT state FROM notified WHERE key = 'service:s1'`)?.state

describe('a service that goes down', () => {
  beforeEach(() => watch.recovered())

  it('is told after 30 s, once, with when it went down', async () => {
    const crashed = Date.now()
    await becomes('crashed')
    await wait(DOWN_FOR_MS - 10)
    expect(titles).toEqual([])
    await wait(20)
    expect(titles).toEqual(['Crashed: shop/api'])
    expect(lastAt).toBe(crashed)
    for (let i = 0; i < 20; i++) {
      watch.sweep()
      await wait(60_000)
    }
    expect(titles).toHaveLength(1)
  })

  it('is not told when it is back within 30 s', async () => {
    await becomes('crashed')
    await wait(20_000)
    await becomes('online')
    await wait(20_000)
    await becomes('unhealthy')
    await wait(20_000)
    await becomes('online')
    await wait(5 * 60_000)
    expect(titles).toEqual([])
  })

  it('counts the 30 s across problems: a crash loop goes from one to the other', async () => {
    await becomes('crashed')
    await wait(20_000)
    await becomes('crashing')
    await wait(11_000)
    expect(titles).toEqual(['Crashing: shop/api'])
  })

  it('is told back online after 60 s, and only when it was told down', async () => {
    await becomes('crashed')
    await wait(DOWN_FOR_MS)
    await becomes('online')
    await wait(ONLINE_FOR_MS - 10)
    expect(titles).toHaveLength(1)
    await wait(20)
    expect(titles).toEqual(['Crashed: shop/api', 'Back online: shop/api'])
    // and again, the next time
    await becomes('oom')
    await wait(DOWN_FOR_MS)
    expect(titles.at(-1)).toBe('Out of memory: shop/api')
  })

  it('starts the 60 s again when it goes down in them', async () => {
    await becomes('crashed')
    await wait(DOWN_FOR_MS)
    await becomes('online')
    await wait(50_000)
    await becomes('crashed')
    await wait(5000)
    await becomes('online')
    await wait(50_000)
    expect(titles).toHaveLength(1)
    await wait(11_000)
    expect(titles).toHaveLength(2)
  })

  it('tells another problem 10 minutes after the last at the earliest', async () => {
    await becomes('unhealthy')
    await wait(DOWN_FOR_MS)
    expect(titles).toEqual(['Unhealthy: shop/api'])
    await becomes('crashed')
    await wait(60_000)
    await becomes('oom')
    await wait(CHANGE_EVERY_MS - 60_000 - 1000)
    expect(titles).toHaveLength(1)
    await wait(2000)
    expect(titles).toEqual(['Unhealthy: shop/api', 'Out of memory: shop/api'])
  })

  it('says nothing of a job that ended, or of a service that was never deployed', async () => {
    await becomes('stopped')
    await wait(10 * 60_000)
    await becomes('failed')
    await wait(10 * 60_000)
    await becomes('new')
    await wait(10 * 60_000)
    expect(titles).toEqual([])
  })

  it('tells of a job that fails again after a run that ended well', async () => {
    await becomes('crashed')
    await wait(DOWN_FOR_MS)
    await becomes('online')
    await wait(20_000)
    // it ended by itself: not "back online", but what was told of it is over
    await becomes('stopped')
    await wait(ONLINE_FOR_MS - 10)
    expect(told()).toBe('crashed')
    await wait(20)
    expect(told()).toBe('ended')
    await becomes('crashed')
    await wait(DOWN_FOR_MS)
    expect(titles).toEqual(['Crashed: shop/api', 'Crashed: shop/api'])
  })

  it('tells that it is back online also after a while in which it had ended', async () => {
    await becomes('unhealthy')
    await wait(DOWN_FOR_MS)
    // stopped and started from outside Space station
    await becomes('stopped')
    await wait(5 * 60_000)
    await becomes('online')
    await wait(ONLINE_FOR_MS)
    expect(titles).toEqual(['Unhealthy: shop/api', 'Back online: shop/api'])
  })
})

describe('a service that is left alone', () => {
  beforeEach(() => watch.recovered())

  it('is one the user stopped, whatever its container says', async () => {
    desired('stopped')
    await becomes('missing')
    await wait(10 * 60_000)
    expect(titles).toEqual([])
  })

  it('has nothing told of it any more once the user stops it', async () => {
    await becomes('crashed')
    await wait(DOWN_FOR_MS)
    desired('stopped')
    await becomes('stopped')
    expect(told()).toBeUndefined()
    desired('running')
    await becomes('online')
    await wait(10 * 60_000)
    expect(titles).toEqual(['Crashed: shop/api'])
  })

  it('is one that deploys or is busy: the 30 s start when that is over', async () => {
    await becomes('crashed')
    await wait(20_000)
    busy = true
    await becomes('deploying')
    await wait(60_000)
    busy = false
    await becomes('crashed')
    await wait(20_000)
    expect(titles).toEqual([])
    await wait(11_000)
    expect(titles).toEqual(['Crashed: shop/api'])
  })

  it('keeps what was told while a deploy puts it right', async () => {
    await becomes('crashed')
    await wait(DOWN_FOR_MS)
    busy = true
    await becomes('deploying')
    await wait(60_000)
    busy = false
    await becomes('online')
    await wait(ONLINE_FOR_MS)
    expect(titles).toEqual(['Crashed: shop/api', 'Back online: shop/api'])
  })

  it('has its row removed when it is deleted', async () => {
    await becomes('crashed')
    await wait(DOWN_FOR_MS)
    expect(told()).toBe('crashed')
    app.db.run('DELETE FROM services')
    await becomes('missing')
    expect(told()).toBeUndefined()
  })
})

describe('a start', () => {
  it('looks at nothing before the recovery is done, the containers were read and Docker answers', async () => {
    await becomes('missing')
    await wait(10 * 60_000)
    expect(titles).toEqual([])
    engine.states.refreshed = false
    watch.recovered()
    await wait(10 * 60_000)
    expect(titles).toEqual([])
    engine.states.refreshed = true
    app.docker.unreachable = 'gone'
    watch.sweep()
    await wait(10 * 60_000)
    expect(titles).toEqual([])
    app.docker.unreachable = null
    // Docker answers again: told on the bus
    app.bus.change({ kind: 'system' })
    await wait(DOWN_FOR_MS + 10)
    expect(titles).toEqual(['Container missing: shop/api'])
  })

  it('starts the clock again after Docker was away', async () => {
    watch.recovered()
    await becomes('crashed')
    await wait(20_000)
    app.docker.unreachable = 'gone'
    app.bus.change({ kind: 'system' })
    await wait(60_000)
    app.docker.unreachable = null
    app.bus.change({ kind: 'system' })
    await wait(20_000)
    expect(titles).toEqual([])
    await wait(11_000)
    expect(titles).toHaveLength(1)
  })

  it('tells of a service that did not come back, and repeats nothing told before', async () => {
    const restart = async () => {
      watch.stop()
      await app.notify.stop()
      boot()
      watch.recovered()
      await wait(5 * 60_000)
    }
    status = 'crashed'
    await restart()
    expect(titles).toEqual(['Crashed: shop/api'])
    await restart()
    expect(titles).toHaveLength(1)
    status = 'online'
    await restart()
    expect(titles).toEqual(['Crashed: shop/api', 'Back online: shop/api'])
    await restart()
    expect(titles).toHaveLength(2)
  })

  it('keeps what is down in the notification center without a channel', async () => {
    app.db.run('DELETE FROM notification_channels')
    watch.recovered()
    await becomes('crashed')
    await wait(10 * 60_000)
    expect(titles).toEqual([])
    expect(listInbox(app, null, 10)).toMatchObject([
      { title: 'Crashed: shop/api', severity: 'error', path: '/projects/shop?service=api', read: false },
    ])
  })

  it('does not stay quiet for as long as the clock was set back', async () => {
    watch.recovered()
    await becomes('unhealthy')
    await wait(DOWN_FOR_MS)
    vi.setSystemTime(Date.now() - 24 * 3_600_000)
    await becomes('crashed')
    await wait(CHANGE_EVERY_MS + 1000)
    expect(titles).toEqual(['Unhealthy: shop/api', 'Crashed: shop/api'])
  })
})
