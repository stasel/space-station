import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DiskHolds, type NotificationEvent, notificationEvents } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { Bus } from '#/bus.ts'
import { INTERRUPTED_ERROR, SHUTDOWN_ERROR } from '#/core/records.ts'
import { audit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import type { ServerDisk } from '#/metrics/host.ts'
import type { Outgoing, SendResult, Target } from '#/notify/channels.ts'
import { listInbox } from '#/notify/inbox.ts'
import { type Message, testMessage } from '#/notify/messages.ts'
import {
  CUT_SHORT_FOR_MS,
  LIMIT,
  LIMIT_WINDOW_MS,
  Notifier,
  RETRY_DELAYS_MS,
  stationUrl,
  UNKEPT_MAX,
} from '#/notify/notifier.ts'
import { SecretBox } from '#/security/secretbox.ts'

// The notifier (apps/server/src/notify/notifier.ts) with a clock and a sender of the test's own: what is told once,
// what survives a restart, the tries and the limit of a channel, and which deployments, updates, copies, certificates
// and disks are news.

const quiet: Record<string, unknown> = { info() {}, warn() {}, debug() {}, error() {} }

let dir: string
let app: App
let box: SecretBox
/** What was sent, to which server. */
let sent: { url: string; m: Outgoing; at: number }[]
/** What the servers answer. */
let answer: (t: Target) => SendResult | Promise<SendResult>
/** The containers Docker says run, and since when. */
let running: Map<string, string>
/** How often Docker restarted a container lately. */
let restarts: number
let dockerDown: boolean

const ok: SendResult = { ok: true, message: 'taken' }
const refused: SendResult = { ok: false, message: 'refused' }
const START = Date.UTC(2026, 11, 23, 12)

function start(): Notifier {
  return new Notifier(app, async (t, m) => {
    sent.push({ url: t.url, m, at: Date.now() - START })
    return answer(t)
  })
}

beforeEach(() => {
  vi.useFakeTimers({ now: START })
  dir = mkdtempSync(join(tmpdir(), 'space-station-notifier-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  box = new SecretBox(randomBytes(32))
  sent = []
  answer = () => ok
  running = new Map()
  restarts = 0
  dockerDown = false
  app = {
    db,
    box,
    cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443 },
    settings: new Settings(db),
    bus: new Bus(),
    log: quiet,
    instanceId: 'inst1',
    engine: {
      states: {
        details: async (id: string) => {
          if (dockerDown) throw new Error('no answer')
          const StartedAt = running.get(id)
          return StartedAt ? { State: { Running: true, StartedAt } } : null
        },
        get: () => ({ recentRestarts: restarts }),
      },
    },
  } as unknown as App
  app.notify = start()
  db.run(`INSERT INTO projects (id, name, slug, created_at, updated_at) VALUES ('p1', 'Shop', 'shop', 0, 0)`)
})

afterEach(async () => {
  await app.notify.stop()
  vi.useRealTimers()
  app.db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Lets what is queued now be sent, without moving the clock. */
const settle = () => vi.advanceTimersByTimeAsync(0)
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const titles = () => sent.map((s) => s.m.title)

function addChannel(
  id = 'chan0001',
  events: readonly NotificationEvent[] = notificationEvents,
  enabled = true,
) {
  app.db.run(
    `INSERT INTO notification_channels (id, type, name, enabled, config, events)
     VALUES (:id, 'webhook', :id, :enabled, :config, :events)`,
    { id, enabled, config: JSON.stringify({ url: `http://${id}` }), events: JSON.stringify(events) },
  )
}
const channel = (id = 'chan0001') =>
  app.db.get<{ last_sent_at: number | null; last_error: string | null }>(
    'SELECT last_sent_at, last_error FROM notification_channels WHERE id = :id',
    { id },
  )

function addService(id: string, slug = id, desired = 'running') {
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, desired_state, created_at, updated_at)
     VALUES (:id, 'p1', :slug, :slug, :desired, 0, 0)`,
    { id, slug, desired },
  )
}

interface Dep {
  status: string
  trigger?: string
  error?: string | null
  actor?: string
  container?: string
  gitSha?: string
}
let seq = 0
function addDeployment(id: string, serviceId: string, d: Dep) {
  seq++
  app.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, error, container_id, git_sha, created_at, finished_at)
     VALUES (:id, :s, :seq, :status, :trigger, '{}', :error, :container, :sha, :t, :t)`,
    {
      id,
      s: serviceId,
      seq,
      status: d.status,
      trigger: d.trigger ?? 'apply',
      error: d.error ?? null,
      container: d.container ?? null,
      sha: d.gitSha ?? null,
      t: Date.now(),
    },
  )
  audit(app.db, { actor: d.actor ?? 'admin', action: `deploy.${d.trigger ?? 'apply'}`, detail: id })
}
const activate = (serviceId: string, deploymentId: string) =>
  app.db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: deploymentId, s: serviceId })

const msg = (title: string): Message => ({ ...testMessage(Date.now()), title })
const problem = (key: string, state: string, title = `${key} ${state}`) =>
  app.notify.problem(key, state, 'service-status', () => msg(title))
const recovered = (key: string, title = `${key} works`) =>
  app.notify.recovered(key, 'ok', 'service-status', () => msg(title))

describe('what was told', () => {
  it('tells a state once, and again only when it is another', async () => {
    addChannel()
    problem('service:a', 'crashed')
    problem('service:a', 'crashed')
    await settle()
    problem('service:a', 'crashed')
    problem('service:a', 'oom')
    recovered('service:a')
    recovered('service:a')
    await settle()
    expect(titles()).toEqual(['service:a crashed', 'service:a oom', 'service:a works'])
  })

  it('says nothing works again that was never told broken', async () => {
    addChannel()
    recovered('backup')
    await settle()
    expect(sent).toEqual([])
    expect(app.notify.told('backup')).toBeNull()
  })

  it('knows after a restart what it told before', async () => {
    addChannel()
    problem('service:a', 'crashed')
    await settle()
    await app.notify.stop()
    app.notify = start()
    problem('service:a', 'crashed')
    await settle()
    expect(titles()).toEqual(['service:a crashed'])
    recovered('service:a')
    await settle()
    expect(titles()).toEqual(['service:a crashed', 'service:a works'])
  })

  it('keeps every message in the notification center, once, with or without a channel that takes it', async () => {
    addChannel('chan0002', ['backup'])
    addChannel('chan0003', notificationEvents, false)
    const changes: string[] = []
    app.bus.onChange((c) => changes.push(c.kind))
    problem('service:a', 'crashed')
    problem('service:a', 'crashed')
    await settle()
    expect(sent).toEqual([])
    expect(listInbox(app, null, 10).map((i) => i.title)).toEqual(['service:a crashed'])
    expect(changes).toEqual(['notifications'])
    // told already: a channel added now hears only of what comes after
    addChannel()
    problem('service:a', 'crashed')
    await settle()
    expect(sent).toEqual([])
    recovered('service:a')
    await settle()
    expect(sent.map((s) => s.url)).toEqual(['http://chan0001'])
    expect(listInbox(app, null, 10).map((i) => i.title)).toEqual(['service:a works', 'service:a crashed'])
  })

  it('tells the channels at once when the notification center cannot keep it, and keeps it later', async () => {
    addChannel()
    const inbox = () => listInbox(app, null, 200).map((i) => i.title)
    app.db.exec('ALTER TABLE notifications RENAME TO away')
    problem('service:a', 'crashed')
    problem('service:b', 'crashed')
    await settle()
    expect(titles()).toEqual(['service:a crashed', 'service:b crashed'])
    expect(app.notify.keepWaiting()).toBeInstanceOf(Error)
    app.db.exec('ALTER TABLE away RENAME TO notifications')
    // before the next message, so the list is in the order it happened; or by itself, within a minute
    recovered('service:a')
    expect(inbox()).toEqual(['service:a works', 'service:b crashed', 'service:a crashed'])
    expect(app.notify.keepWaiting()).toBeNull()
    expect(inbox()).toHaveLength(3)

    app.db.exec('ALTER TABLE notifications RENAME TO away')
    for (let i = 0; i < UNKEPT_MAX + 5; i++) problem(`service:x${i}`, 'crashed')
    app.db.exec('ALTER TABLE away RENAME TO notifications')
    expect(app.notify.keepWaiting()).toBeNull()
    expect(inbox()).toHaveLength(3 + UNKEPT_MAX)
    expect(inbox()[0]).toBe(`service:x${UNKEPT_MAX + 4} crashed`)
  })

  it('keeps what it told in memory while the database takes no writes', async () => {
    addChannel()
    app.db.exec('ALTER TABLE notified RENAME TO away')
    const get = vi.spyOn(app.db, 'get')
    get.mockImplementation(((sql: string, p: never) =>
      sql.includes('FROM notified') ? undefined : Db.prototype.get.call(app.db, sql, p)) as never)
    problem('service:a', 'crashed')
    problem('service:a', 'crashed')
    await settle()
    expect(titles()).toEqual(['service:a crashed'])
    get.mockRestore()
    app.db.exec('ALTER TABLE away RENAME TO notified')
  })

  it('forgets deleted services and domains at the start, and nothing else', () => {
    addService('svc00001')
    for (const key of ['service:svc00001', 'deploy:gone', 'update:gone', 'cert:gone', 'backup'])
      app.db.run('INSERT INTO notified (key, state, at) VALUES (:key, :s, 0)', { key, s: 'x' })
    app.notify.prune()
    expect(app.db.all<{ key: string }>('SELECT key FROM notified ORDER BY key').map((r) => r.key)).toEqual([
      'backup',
      'service:svc00001',
    ])
  })
})

describe('delivery', () => {
  it('sends to every channel told of the event, and returns before anything is sent', async () => {
    addChannel()
    addChannel('chan0002', ['service-status'])
    addChannel('chan0003', ['backup'])
    problem('service:a', 'crashed')
    expect(sent).toEqual([])
    await settle()
    expect(sent.map((s) => s.url).sort()).toEqual(['http://chan0001', 'http://chan0002'])
    expect(channel()).toEqual({ last_sent_at: START, last_error: null })
  })

  it('tries again after 10 s, 1 min and 5 min, then drops the message', async () => {
    addChannel()
    answer = () => refused
    problem('service:a', 'crashed')
    await settle()
    expect(channel()).toEqual({ last_sent_at: null, last_error: 'refused' })
    await wait(60 * 60_000)
    const [first, second, third] = RETRY_DELAYS_MS as [number, number, number]
    expect(sent.map((s) => s.at)).toEqual([0, first, first + second, first + second + third])
    // the next message starts afresh, and a success clears the error
    answer = () => ok
    problem('service:a', 'oom')
    await settle()
    expect(titles().at(-1)).toBe('service:a oom')
    expect(channel()?.last_error).toBeNull()
  })

  it('keeps the order: what comes after waits for the one being tried again', async () => {
    addChannel()
    answer = () => refused
    problem('service:a', 'crashed')
    await settle()
    recovered('service:a')
    await settle()
    expect(titles()).toEqual(['service:a crashed'])
    answer = () => ok
    await wait(10_000)
    expect(titles()).toEqual(['service:a crashed', 'service:a crashed', 'service:a works'])
  })

  it('does not hold one channel up for another', async () => {
    addChannel()
    addChannel('chan0002')
    answer = (t) => (t.url === 'http://chan0001' ? refused : ok)
    problem('service:a', 'crashed')
    problem('service:b', 'crashed')
    await settle()
    expect(sent.filter((s) => s.url === 'http://chan0002').map((s) => s.m.title)).toEqual([
      'service:a crashed',
      'service:b crashed',
    ])
  })

  it('gives what piled up behind a dead server one try each, not six minutes each', async () => {
    addChannel()
    answer = () => refused
    for (let i = 0; i < 5; i++) problem(`service:${i}`, 'crashed')
    await wait(7 * 60_000)
    expect(sent).toHaveLength(4 + 4)
  })

  it('tries at once when the channel is saved, with its new settings', async () => {
    addChannel()
    answer = (t) => (t.url === 'http://new' ? ok : refused)
    problem('service:a', 'crashed')
    await wait(11_000)
    expect(sent).toHaveLength(2)
    app.db.run('UPDATE notification_channels SET config = :c', { c: JSON.stringify({ url: 'http://new' }) })
    app.notify.channelChanged('chan0001')
    await settle()
    expect(sent.at(-1)?.url).toBe('http://new')
    await wait(60 * 60_000)
    expect(sent).toHaveLength(3)
  })

  it('drops what waits for a channel that is switched off or deleted', async () => {
    addChannel()
    answer = () => refused
    problem('service:a', 'crashed')
    await settle()
    app.db.run('UPDATE notification_channels SET enabled = 0')
    app.notify.channelChanged('chan0001')
    await wait(60 * 60_000)
    app.db.run('UPDATE notification_channels SET enabled = 1')
    await wait(60 * 60_000)
    expect(sent).toHaveLength(1)
  })

  it('says a channel with unreadable settings has to be saved again', async () => {
    addChannel()
    app.db.run('UPDATE notification_channels SET config = :c', {
      c: JSON.stringify({ url: 'http://x', secret: 'v1.a.b.c' }),
    })
    problem('service:a', 'crashed')
    await settle()
    expect(sent).toEqual([])
    expect(channel()?.last_error).toMatch(/cannot be read/)
  })

  it('sends nothing after it stopped, and does not wait for a server that does not answer', async () => {
    addChannel()
    let abort: AbortSignal | undefined
    const n = new Notifier(app, (_t, m, signal) => {
      sent.push({ url: '', m, at: 0 })
      abort = signal
      return new Promise((r) => signal?.addEventListener('abort', () => r(refused)))
    })
    n.problem('backup', 'failed', 'backup', () => msg('one'))
    await settle()
    expect(sent).toHaveLength(1)
    await n.stop()
    expect(abort?.aborted).toBe(true)
    n.problem('backup', 'other', 'backup', () => msg('two'))
    await wait(60 * 60_000)
    expect(sent).toHaveLength(1)
    // the send the stop cut short is not the channel's error
    expect(channel()?.last_error).toBeNull()
  })
})

describe('the limit', () => {
  it('sends 20 messages in 10 minutes, then one that counts the rest', async () => {
    addChannel()
    for (let i = 0; i < LIMIT + 5; i++) problem(`service:${i}`, 'crashed')
    await settle()
    expect(sent).toHaveLength(LIMIT)
    await wait(60_000)
    problem('service:late', 'crashed')
    await wait(LIMIT_WINDOW_MS - 60_000 - 1)
    expect(sent).toHaveLength(LIMIT)
    await wait(1)
    expect(sent).toHaveLength(LIMIT + 1)
    expect(sent.at(-1)?.m).toMatchObject({ event: 'held-back', title: '6 more held back' })
    // the notification center has every one, and not the message about a channel's own limit
    expect(listInbox(app, null, 100)).toHaveLength(LIMIT + 6)
    // and what happens from then on is sent as it happens
    problem('service:next', 'crashed')
    await settle()
    expect(titles().at(-1)).toBe('service:next crashed')
  })

  it('counts per channel, and only what a channel took', async () => {
    addChannel()
    addChannel('chan0002', ['backup'])
    for (let i = 0; i < LIMIT; i++) problem(`service:${i}`, 'crashed')
    await settle()
    app.notify.backupDone(false)
    await settle()
    expect(sent.filter((s) => s.url === 'http://chan0002')).toHaveLength(1)
    expect(sent.filter((s) => s.url === 'http://chan0001')).toHaveLength(LIMIT)
  })
})

describe('deployments', () => {
  beforeEach(() => {
    addChannel()
    addService('svc00001', 'api')
  })

  it('tells of a failed one once, with its error and that the previous version keeps running', async () => {
    addDeployment('dep1', 'svc00001', { status: 'active', container: 'c1' })
    activate('svc00001', 'dep1')
    running.set('c1', new Date(START - 60_000).toISOString())
    addDeployment('dep2', 'svc00001', { status: 'failed', error: 'Pull failed: http://r/x?sig=abc' })
    app.notify.deploymentEnded('dep2')
    app.notify.deploymentEnded('dep2')
    await settle()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.m).toMatchObject({ event: 'deploy.failed', project: 'shop', service: 'api' })
    expect(sent[0]?.m.message).toContain('Pull failed: http://r/x?')
    expect(sent[0]?.m.message).not.toContain('sig=abc')
    expect(sent[0]?.m.message).toMatch(/The previous version keeps running\.$/)
  })

  it('does not claim that a previous version runs when it does not', async () => {
    const last = async (id: string) => {
      addDeployment(id, 'svc00001', { status: 'failed', error: 'x' })
      app.notify.deploymentEnded(id)
      await settle()
      return sent.at(-1)?.m.message.split('\n').at(-1)
    }
    expect(await last('dep1')).toBe('No earlier version is running.')
    addDeployment('dep2', 'svc00001', { status: 'active', container: 'c2' })
    activate('svc00001', 'dep2')
    expect(await last('dep3')).toBe('The previous version is not running.')
    // started again by the deploy that failed: it may have been down before, and go down again
    running.set('c2', new Date(START + 1000).toISOString())
    expect(await last('dep4')).toBe('The previous version was started again.')
    // in a crash loop a container runs between two crashes
    running.set('c2', new Date(START - 60_000).toISOString())
    restarts = 2
    expect(await last('dep5')).toBe('The previous version was started again.')
    restarts = 0
    expect(await last('dep6')).toBe('The previous version keeps running.')
    dockerDown = true
    expect(await last('dep7')).toBe('x')
  })

  it('says nothing of one that worked, was cancelled or still runs', async () => {
    addDeployment('dep1', 'svc00001', { status: 'active' })
    addDeployment('dep2', 'svc00001', { status: 'cancelled', error: 'Cancelled' })
    addDeployment('dep3', 'svc00001', { status: 'cancelled' })
    addDeployment('dep4', 'svc00001', { status: 'deploying' })
    // the Update button
    addDeployment('dep5', 'svc00001', { status: 'active', trigger: 'update' })
    for (const id of ['dep1', 'dep2', 'dep3', 'dep4', 'dep5', 'gone']) app.notify.deploymentEnded(id)
    await settle()
    expect(sent).toEqual([])
  })

  it('says a restart cut one short', async () => {
    addDeployment('dep1', 'svc00001', { status: 'failed', error: INTERRUPTED_ERROR })
    app.notify.deploymentEnded('dep1')
    await settle()
    expect(sent[0]?.m.message).toContain('was cut short by a restart of Space station')
  })

  it('leaves one that a shutdown cancelled to the next start, which tells it once', async () => {
    addDeployment('dep1', 'svc00001', { status: 'cancelled', error: SHUTDOWN_ERROR })
    app.notify.deploymentEnded('dep1')
    await settle()
    expect(sent).toEqual([])
    await app.notify.stop()
    app.notify = start()
    app.notify.tellCutShort()
    await settle()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.m.message).toContain('was cut short by a restart of Space station')
    app.notify.tellCutShort()
    await settle()
    expect(sent).toHaveLength(1)
  })

  it('tells one without a channel in the notification center only, also when a channel comes later', async () => {
    app.db.run('DELETE FROM notification_channels')
    addDeployment('dep1', 'svc00001', { status: 'cancelled', error: SHUTDOWN_ERROR })
    app.notify.tellCutShort()
    await settle()
    addChannel()
    app.notify.tellCutShort()
    await settle()
    expect(sent).toEqual([])
    expect(listInbox(app, null, 10).map((i) => i.title)).toEqual(['Deploy failed: shop/api'])
  })

  it('says nothing of one from long ago, which the first start with notifications finds', async () => {
    addDeployment('dep1', 'svc00001', { status: 'cancelled', error: SHUTDOWN_ERROR })
    app.db.run('UPDATE deployments SET finished_at = :at', { at: Date.now() - CUT_SHORT_FOR_MS })
    app.notify.tellCutShort()
    await settle()
    expect(sent).toEqual([])
    expect(listInbox(app, null, 10)).toEqual([])
    // a server that was off over the weekend is not long ago
    app.db.run('UPDATE deployments SET finished_at = :at', { at: Date.now() - 3 * 24 * 3_600_000 })
    app.notify.tellCutShort()
    await settle()
    expect(sent).toHaveLength(1)
  })

  it('tells of an automatic update that is live, with the commit it built', async () => {
    addDeployment('dep1', 'svc00001', {
      status: 'active',
      trigger: 'update',
      actor: 'auto-update',
      gitSha: '0123456789abcdef',
    })
    app.notify.deploymentEnded('dep1')
    await settle()
    expect(sent[0]?.m).toMatchObject({ event: 'update.installed', title: 'Updated: shop/api to 0123456' })
  })

  it('names the version of an image only when the last check looked at that very image', async () => {
    const deployed = async (id: string, digest: string) => {
      addDeployment(id, 'svc00001', { status: 'active', trigger: 'update', actor: 'auto-update' })
      app.db.run('UPDATE deployments SET repo_digest = :d WHERE id = :id', { id, d: `nginx@${digest}` })
      app.notify.deploymentEnded(id)
      await settle()
      return sent.at(-1)?.m.title
    }
    app.db.run(
      `INSERT INTO service_updates (service_id, source, detail) VALUES ('svc00001', 'nginx:1', :detail)`,
      { detail: JSON.stringify({ version: '1.29.4', versionOf: 'sha256:aa' }) },
    )
    expect(await deployed('dep1', 'sha256:aa')).toBe('Updated: shop/api to 1.29.4')
    expect(await deployed('dep2', 'sha256:bb')).toBe('Updated: shop/api')
  })
})

describe('copies and certificates', () => {
  beforeEach(() => addChannel())
  const domain = { id: 'dom00001', name: 'example.com' }
  const checked = (status: string, expiresAt: number | null = null, error: string | null = null) =>
    app.notify.certificateChecked(domain, { status, expiresAt, error })

  it('tells of the first failed copy, and of the next one that works', async () => {
    app.notify.backupDone(true)
    app.notify.backupDone(false)
    app.notify.backupDone(false)
    app.notify.backupDone(true)
    app.notify.backupDone(true)
    await settle()
    expect(sent.map((s) => s.m.event)).toEqual(['backup.failed', 'backup.recovered'])
  })

  it('tells of a certificate that failed and of the one issued after it, never quoting the error', async () => {
    checked('pending')
    checked('error', null, 'acme: secret line of a log')
    checked('error', null, 'another')
    checked('pending')
    checked('issued', 5000)
    checked('issued', 5000)
    await settle()
    expect(sent.map((s) => s.m.event)).toEqual(['certificate.failed', 'certificate.issued'])
    expect(JSON.stringify(sent)).not.toContain('secret line')
  })

  it('calls a certificate renewed only once its date moved: a restart forgets the error', async () => {
    checked('issued', 5000, 'renewal failed')
    checked('issued', 5000, null)
    checked('issued', 5000, 'renewal failed')
    await settle()
    expect(sent.map((s) => s.m.title)).toEqual(['Certificate renewal failed: example.com'])
    checked('issued', 9000, null)
    await settle()
    expect(sent.at(-1)?.m.event).toBe('certificate.issued')
  })

  it('forgets a domain that needs no certificate any more', async () => {
    checked('error', null, 'x')
    checked('none')
    checked('issued', 5000)
    await settle()
    expect(sent.map((s) => s.m.event)).toEqual(['certificate.failed'])
  })
})

describe('disks', () => {
  const disk = (holds: DiskHolds, nearlyFull: boolean): ServerDisk => ({
    holds,
    size: 100,
    free: nearlyFull ? 1 : 50,
    nearlyFull,
  })
  const events = () => sent.map((s) => `${s.m.event} ${s.m.title}`)

  it('tells of each once, and of its end, to the channels told of disks', async () => {
    addChannel('chan0001', ['disk'])
    addChannel('chan0002', ['backup'])
    app.notify.disksChecked([disk('data', false), disk('docker', false)])
    app.notify.disksChecked([disk('data', false), disk('docker', true)])
    app.notify.disksChecked([disk('data', true), disk('docker', true)])
    app.notify.disksChecked([disk('data', true), disk('docker', false)])
    app.notify.disksChecked([disk('data', true), disk('docker', false)])
    await settle()
    expect(events()).toEqual([
      'disk.low Docker disk nearly full',
      'disk.low Data disk nearly full',
      'disk.recovered Docker disk has room again',
    ])
    expect(new Set(sent.map((s) => s.url))).toEqual(new Set(['http://chan0001']))
  })

  it('keeps what it told of them at a start: their keys name no service that could be gone', async () => {
    addChannel()
    app.notify.disksChecked([disk('data', true), disk('docker', true)])
    app.notify.prune()
    expect(['disk-data', 'disk-docker'].map((k) => app.notify.told(k)?.state)).toEqual(['low', 'low'])
    app.notify.disksChecked([disk('data', true), disk('docker', true)])
    await settle()
    expect(events()).toHaveLength(2)
  })

  it('tells of one disk that holds both as one, and forgets the other', async () => {
    addChannel()
    app.notify.disksChecked([disk('docker', true)])
    app.notify.disksChecked([disk('both', true)])
    app.notify.disksChecked([disk('both', false)])
    await settle()
    expect(events()).toEqual([
      'disk.low Docker disk nearly full',
      'disk.low Server disk nearly full',
      'disk.recovered Server disk has room again',
    ])
    expect(app.notify.told('disk-docker')).toBeNull()
  })
})

describe('stationUrl', () => {
  it("is Space station's own hostname, else the server's LAN address, else nothing", async () => {
    expect(stationUrl(app)).toBeNull()
    addChannel()
    problem('service:a', 'crashed')
    await settle()
    expect(sent[0]?.m).toMatchObject({ url: null, instance: 'inst1' })
    app.settings.set('serverLanIp', '10.0.1.5')
    expect(stationUrl(app)).toBe('http://10.0.1.5:3000')
    app.settings.set('serverLanIp', 'fd00::5')
    expect(stationUrl(app)).toBe('http://[fd00::5]:3000')
    app.db.run(
      `INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES ('dom00001', 'example.com', 'internal', 0, 0)`,
    )
    app.settings.set('panelRoute', { domainId: 'dom00001', subdomain: 'station' })
    expect(stationUrl(app)).toBe('https://station.example.com')
    await app.notify.test({ url: 'http://x' } as Target, testMessage(0))
    expect(sent.at(-1)?.m.url).toBe('https://station.example.com/settings#notifications')
  })
})
