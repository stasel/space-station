/**
 * Notifications (`app.notify`): what happened becomes a message at most once. It is kept in the notification center
 * (inbox.ts, the bell and the Notifications page), and goes to every channel told of its event.
 *
 * What was told last is in the `notified` table, a state per key: a message is made only when the state is another
 * one, so a restart repeats nothing, and what is still broken after it is still known. No row, or a good state, means
 * nothing is wrong. The notification center is always told, so a channel added later hears only of what comes after.
 *
 * Sending never holds up or fails what it tells of: each hook returns at once and never throws, and each channel has
 * a queue of its own in memory (a restart drops it), sent in order, so "back online" never overtakes "crashed". A
 * message a channel does not take is tried again after each of RETRY_DELAYS_MS, then dropped. A channel gets at most
 * LIMIT messages in LIMIT_WINDOW_MS; what comes after is counted, and told as one "N more held back".
 */
import { isIPv6 } from 'node:net'
import {
  type DiskHolds,
  IN_PROGRESS_DEPLOYMENT,
  type NotificationEvent,
  publicUrl,
} from '@space-station/shared'
import type { App } from '#/app.ts'
import { type DomainRow, panelHostname } from '#/core/domains.ts'
import { deploymentMask } from '#/core/env.ts'
import {
  type DeploymentRow,
  getDeployment,
  getService,
  INTERRUPTED_ERROR,
  SHUTDOWN_ERROR,
  serviceLabel,
} from '#/core/records.ts'
import { availableUpdates, installedVersion } from '#/engine/updates.ts'
import type { ServerDisk } from '#/metrics/host.ts'
import { redactUrls } from '#/security/redact.ts'
import {
  type ChannelRow,
  channelEvents,
  channelTarget,
  getChannel,
  listChannels,
  type Outgoing,
  type SendResult,
  send,
  type Target,
} from './channels.ts'
import { addToInbox } from './inbox.ts'
import {
  backupFailed,
  backupRecovered,
  certificateFailed,
  certificateIssued,
  deployFailed,
  diskLow,
  diskRecovered,
  heldBack,
  type Message,
  type PreviousVersion,
  type ServiceRef,
  updateInstalled,
  updatesAvailable,
} from './messages.ts'

/** The waits before a message is tried again. */
export const RETRY_DELAYS_MS = [10_000, 60_000, 5 * 60_000]
/** A try that fails for a message this old is its last: those that wait behind a dead server get one try each. */
const RETRY_FOR_MS = RETRY_DELAYS_MS.reduce((a, b) => a + b, 0)
/** At most this many messages per channel in LIMIT_WINDOW_MS. */
export const LIMIT = 20
export const LIMIT_WINDOW_MS = 10 * 60_000

/** A deployment that a shutdown cut short longer ago than this is no news at the next start. */
export const CUT_SHORT_FOR_MS = 7 * 24 * 3_600_000
/** Messages waiting for the notification center to take them, at most. */
export const UNKEPT_MAX = 100

/** What was told last of a key. */
export interface Told {
  state: string
  at: number
}

/** The state of something that works again. */
export const OK = 'ok'
/** The state of a disk that is nearly full. */
export const DISK_LOW = 'low'

/** The key of a disk. The one that holds everything is told as the data disk: its message says which it is. */
export const diskKey = (holds: DiskHolds): string => (holds === 'docker' ? 'disk-docker' : 'disk-data')

interface Queued {
  message: Message
  /** When it was queued (ms). */
  since: number
  /** Tries that failed. */
  failed: number
}

/** One channel's queue. */
interface Lane {
  queue: Queued[]
  /** When it took each message of the last LIMIT_WINDOW_MS. */
  sent: number[]
  /** Messages not sent since the limit was reached. */
  held: number
  /** Ends the wait for the next try, or for the limit; null while nothing waits. */
  wake: (() => void) | null
  running: Promise<void> | null
}

/** The address of Space station's web app as a phone on the LAN reaches it; null when it is not known. */
export function stationUrl(app: App): string | null {
  const hostname = panelHostname(app)
  if (hostname)
    return publicUrl('https', hostname, {
      httpPort: app.cfg.caddyHttpPort,
      httpsPort: app.cfg.caddyHttpsPort,
    })
  const ip = app.settings.get('serverLanIp')
  return ip ? `http://${isIPv6(ip) ? `[${ip}]` : ip}:${app.cfg.port}` : null
}

/** Whether a shutdown cancelled the deployment while it ran, which no user asked for. */
const cutShort = (d: Pick<DeploymentRow, 'status' | 'error'>): boolean =>
  d.status === 'cancelled' && d.error === SHUTDOWN_ERROR

export class Notifier {
  readonly #app: App
  readonly #send: typeof send
  readonly #lanes = new Map<string, Lane>()
  /** What was told but could not be stored (a full disk): kept here, or every check would tell it again. */
  readonly #unsaved = new Map<string, Told | null>()
  /** Messages the notification center could not take (a full disk), the oldest first (keepWaiting). */
  readonly #unkept: Message[] = []
  /** Work the hooks started and did not wait for. */
  readonly #work = new Set<Promise<void>>()
  readonly #stop = new AbortController()

  /** `sender`: tests pass their own. */
  constructor(app: App, sender: typeof send = send) {
    this.#app = app
    this.#send = sender
  }

  // ── what happened ───────────────────────────────────────────────────────────

  /**
   * A deployment ended (the engine's `deploymentEnded` hook), or failed before it began. Tells of a failed one, and
   * of an automatic update that is live; a deployment someone cancelled is no news.
   */
  deploymentEnded(deploymentId: string): void {
    this.#guard('telling of a deployment', async () => {
      // not within the caller, which can be in a transaction
      await Promise.resolve()
      const d = getDeployment(this.#app, deploymentId)
      // cancelled by a shutdown: this process is on its way out and would lose the message (tellCutShort)
      if (d && !cutShort(d)) await this.#deployment(d)
    })
  }

  /**
   * At the start, once interrupted deployments are recovered: a deployment that the shutdown before it cancelled was
   * cut short like those a crash interrupts, but its message would have died with the queue. Not one from long ago:
   * the first start with notifications finds those of every shutdown before it.
   */
  tellCutShort(): void {
    this.#guard('telling of a deployment the shutdown cut short', async () => {
      const cut = this.#app.db.all<DeploymentRow>(
        `SELECT d.* FROM deployments d
         WHERE d.status = 'cancelled' AND d.error = :shutdown AND COALESCE(d.finished_at, d.created_at) > :since
           AND d.seq = (SELECT MAX(seq) FROM deployments WHERE service_id = d.service_id)`,
        { shutdown: SHUTDOWN_ERROR, since: Date.now() - CUT_SHORT_FOR_MS },
      )
      for (const d of cut) await this.#deployment(d)
    })
  }

  async #deployment(d: DeploymentRow): Promise<void> {
    const app = this.#app
    if (IN_PROGRESS_DEPLOYMENT.has(d.status)) return
    const s = this.serviceRef(d.service_id)
    if (!s) return
    const failed = d.status === 'failed' || cutShort(d)
    const automatic = d.trigger === 'update' && this.#actor(d) === 'auto-update'
    if (!failed && !(d.status === 'active' && automatic)) return
    // the deployment is the state: whoever says it ended, it is told once
    const key = `deploy:${d.service_id}`
    if (this.told(key)?.state === d.id) return
    const at = d.finished_at ?? Date.now()
    this.note(key, d.id)
    if (failed)
      this.#post(
        'deploy-failed',
        deployFailed(s, {
          at,
          id: d.id,
          seq: d.seq,
          trigger: d.trigger,
          automatic,
          // with what is secret by now: a variable can be made secret while a long build runs
          error: d.error === null ? null : redactUrls(deploymentMask(app, d.service_id)(d)(d.error)),
          interrupted: cutShort(d) || d.error === INTERRUPTED_ERROR,
          previous: await this.#previousVersion(d),
        }),
      )
    else
      this.#post(
        'update-installed',
        updateInstalled(s, { at, seq: d.seq, version: installedVersion(app, d) }),
      )
  }

  /** Who started a deployment: only the audit log knows, under the action the engine gives it. */
  #actor(d: DeploymentRow): string | null {
    return (
      this.#app.db.get<{ actor: string }>(
        'SELECT actor FROM audit_log WHERE action = :action AND detail = :id ORDER BY id DESC LIMIT 1',
        { action: `deploy.${d.trigger}`, id: d.id },
      )?.actor ?? null
    )
  }

  /** What runs after the failed deployment `d`, from Docker itself: a message must not promise what is not so. */
  async #previousVersion(d: DeploymentRow): Promise<PreviousVersion> {
    const app = this.#app
    const svc = getService(app, d.service_id)
    const active = svc?.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null
    if (!svc || !active) return 'none'
    try {
      const info = active.container_id
        ? await app.engine.states.details(active.container_id, performance.now())
        : null
      if (info?.State.Running && !info.State.Restarting) {
        // running this moment says little of one started only now, after the failure, or of one that keeps crashing
        const startedNow = Date.parse(info.State.StartedAt) >= (d.started_at ?? d.created_at)
        const crashed = (app.engine.states.get(active.container_id)?.recentRestarts ?? 0) > 0
        return startedNow || crashed ? 'restarted' : 'running'
      }
      return svc.desiredState === 'stopped' ? 'stopped' : 'down'
    } catch {
      return 'unknown'
    }
  }

  /**
   * A check of every service is done (engine/updates.ts checkAll): one message lists those whose update was not told
   * before. A service that updates automatically is left out: its update, or its failure, is told when it happens.
   */
  updatesChecked(): void {
    this.#guard('telling of the updates found', () => {
      const { found, automatic } = availableUpdates(this.#app)
      // switched off later, the switch leaves an update to the user: then it is news
      for (const id of automatic) this.forget(`update:${id}`)
      const fresh = found.filter((u) => this.told(`update:${u.serviceId}`)?.state !== u.remote)
      const listed = fresh.flatMap((u) => {
        const s = this.serviceRef(u.serviceId)
        return s ? [{ ...s, version: u.version }] : []
      })
      if (!listed.length) return
      for (const u of fresh) this.note(`update:${u.serviceId}`, u.remote)
      this.#post('updates-available', updatesAvailable(listed, Date.now()))
    })
  }

  /** A database copy was made or failed: the daily one, or Back up now. */
  backupDone(ok: boolean): void {
    this.#guard('telling of the database copy', () => {
      const at = Date.now()
      if (ok) this.recovered('backup', OK, 'backup', () => backupRecovered(at))
      else this.problem('backup', 'failed', 'backup', () => backupFailed(at))
    })
  }

  /** The proxy's certificates were read (caddy/manager.ts refreshCertificates): called for every domain, each time. */
  certificateChecked(
    domain: Pick<DomainRow, 'id' | 'name'>,
    now: { status: string; expiresAt: number | null; error: string | null },
  ): void {
    this.#guard('telling of a certificate', () => {
      const key = `cert:${domain.id}`
      const at = Date.now()
      if (now.status === 'none') this.forget(key)
      else if (now.status === 'error')
        this.problem(key, 'failed', 'certificate', () =>
          certificateFailed(domain.name, { at, validUntil: null }),
        )
      else if (now.status === 'issued') {
        // the state holds the date: a restart forgets a renewal's error (its log line is gone), and the certificate it
        // left behind is not a new one until its date moves
        if (now.error !== null)
          this.problem(key, `renewal:${now.expiresAt}`, 'certificate', () =>
            certificateFailed(domain.name, { at, validUntil: now.expiresAt }),
          )
        else if (this.told(key)?.state !== `renewal:${now.expiresAt}`)
          this.recovered(key, OK, 'certificate', () => certificateIssued(domain.name, at))
      }
    })
  }

  /** The server's disks were read (metrics/host.ts), every 10 s: the reader has judged which are nearly full. */
  disksChecked(disks: readonly ServerDisk[]): void {
    this.#guard('telling of a disk', () => {
      const at = Date.now()
      for (const d of disks) {
        const key = diskKey(d.holds)
        if (d.nearlyFull) this.problem(key, DISK_LOW, 'disk', () => diskLow(d, at))
        else this.recovered(key, OK, 'disk', () => diskRecovered(d, at))
        // Docker's disk is the data disk now, which tells of it: what was told of the other one is about nothing
        if (d.holds === 'both') this.forget(diskKey('docker'))
      }
    })
  }

  // ── what was told ───────────────────────────────────────────────────────────

  /** What was told last of `key`; null for nothing. */
  told(key: string): Told | null {
    const unsaved = this.#unsaved.get(key)
    if (unsaved !== undefined) return unsaved
    return this.#app.db.get<Told>('SELECT state, at FROM notified WHERE key = :key', { key }) ?? null
  }

  /** Something is wrong: tells it unless that is what was told last. */
  problem(key: string, state: string, event: NotificationEvent, message: () => Message): void {
    if (this.told(key)?.state === state) return
    this.note(key, state)
    this.#post(event, message())
  }

  /** It works, in the state `good`: told only when a problem was. */
  recovered(key: string, good: string, event: NotificationEvent, message: () => Message): void {
    const told = this.told(key)
    if (!told || told.state === good) return
    this.note(key, good)
    this.#post(event, message())
  }

  /** What was told of `key` no longer matters (the user stopped the service, say): nothing is said. */
  forget(key: string): void {
    if (!this.told(key)) return
    this.#store(key, null)
  }

  /** The state of `key` changed to one that is no news: noted, and nothing is said. */
  note(key: string, state: string): void {
    this.#store(key, { state, at: Date.now() })
  }

  #store(key: string, told: Told | null): void {
    try {
      if (told)
        this.#app.db.run(
          `INSERT INTO notified (key, state, at) VALUES (:key, :state, :at)
           ON CONFLICT (key) DO UPDATE SET state = excluded.state, at = excluded.at`,
          { key, state: told.state, at: told.at },
        )
      else this.#app.db.run('DELETE FROM notified WHERE key = :key', { key })
      this.#unsaved.delete(key)
    } catch (err) {
      this.#unsaved.set(key, told)
      this.#app.log.warn({ err, key }, 'cannot store what was notified')
    }
  }

  /** At the start: forgets what was told of services and domains that are gone. */
  prune(): void {
    this.#guard('forgetting deleted services', () => {
      this.#app.db.run(
        `DELETE FROM notified WHERE key LIKE '%:%'
           AND substr(key, instr(key, ':') + 1) NOT IN (SELECT id FROM services UNION SELECT id FROM domains)`,
      )
    })
  }

  /** A service's slugs; null when it is gone. */
  serviceRef(serviceId: string): ServiceRef | null {
    const [project, service] = serviceLabel(this.#app, serviceId, '').split('/')
    return project && service ? { project, service } : null
  }

  // ── channels ────────────────────────────────────────────────────────────────

  #channelsFor(event: NotificationEvent): ChannelRow[] {
    return listChannels(this.#app).filter((c) => c.enabled === 1 && channelEvents(c).includes(event))
  }

  /** Keeps a message in the notification center, and queues it for every channel told of its event. */
  #post(event: NotificationEvent, message: Message): void {
    if (this.#stopping()) return
    this.#unkept.push(message)
    this.#unkept.splice(0, this.#unkept.length - UNKEPT_MAX)
    const err = this.keepWaiting()
    // the channels are told all the same
    if (err) this.#app.log.warn({ err, event: message.event }, 'cannot keep a notification yet')
    for (const c of this.#channelsFor(event)) {
      const lane = this.#lane(c.id)
      // while some are held back, so is this one: it would go out before the message that says so
      if (lane.held > 0) lane.held++
      else lane.queue.push({ message, since: Date.now(), failed: 0 })
      this.#start(c.id, lane)
    }
  }

  /**
   * Stores the messages the notification center has not taken yet, in their order, up to the first that fails: what
   * was told is noted already, so nothing would make them again. With every message, and every minute (bootstrap.ts).
   * Answers why it stopped, null when none are left.
   */
  keepWaiting(): unknown {
    try {
      for (let m = this.#unkept[0]; m; m = this.#unkept[0]) {
        addToInbox(this.#app, m)
        this.#unkept.shift()
      }
      return null
    } catch (err) {
      return err
    }
  }

  /** A channel was saved, switched or deleted: what waits for its next try is tried with the new settings now. */
  channelChanged(id: string): void {
    const lane = this.#lanes.get(id)
    if (!lane) return
    if (lane.queue[0]) lane.queue[0].failed = 0
    if (lane.wake) lane.wake()
    else if (!lane.running && !getChannel(this.#app, id)) this.#lanes.delete(id)
  }

  /** Sends a test message past the queue and the limit, and says what the server answered. */
  test(target: Target, message: Message): Promise<SendResult> {
    return this.#send(target, this.#outgoing(message), this.#stop.signal)
  }

  #outgoing(m: Message): Outgoing {
    const base = stationUrl(this.#app)
    return { ...m, url: base && m.path !== null ? `${base}${m.path}` : null, instance: this.#app.instanceId }
  }

  #lane(id: string): Lane {
    let lane = this.#lanes.get(id)
    if (!lane) {
      lane = { queue: [], sent: [], held: 0, wake: null, running: null }
      this.#lanes.set(id, lane)
    }
    return lane
  }

  #start(id: string, lane: Lane): void {
    lane.running ??= this.#drain(id, lane)
  }

  /**
   * Sends what is queued for a channel, one message at a time, until there is nothing left to send or wait for.
   * `running` is cleared in the same tick it ends in: a message queued right after starts it again.
   */
  async #drain(id: string, lane: Lane): Promise<void> {
    // the hook that queued it returns first
    await Promise.resolve()
    try {
      while (!this.#stopping() && (await this.#next(id, lane))) {
        // one step at a time
      }
    } catch (err) {
      this.#app.log.warn({ err, channel: id }, 'sending notifications failed')
    } finally {
      lane.running = null
    }
  }

  /** One step of a lane: a try, or a wait. False when there is nothing to do until the next message. */
  async #next(id: string, lane: Lane): Promise<boolean> {
    const channel = getChannel(this.#app, id)
    if (!channel?.enabled) {
      // deleted or switched off: what waits is not sent later either
      this.#lanes.delete(id)
      return false
    }
    const now = Date.now()
    // a clock set back must not hold a channel for longer than the window
    lane.sent = lane.sent.filter((t) => t <= now && now - t < LIMIT_WINDOW_MS)
    const oldest = lane.sent[0]
    if (oldest !== undefined && lane.sent.length >= LIMIT) {
      lane.held += lane.queue.length
      lane.queue = []
      if (lane.held === 0) return false
      await this.#wait(lane, oldest + LIMIT_WINDOW_MS - now)
      return true
    }
    if (lane.held > 0) {
      lane.queue.unshift({ message: heldBack(lane.held, now), since: now, failed: 0 })
      lane.held = 0
    }
    const next = lane.queue[0]
    if (!next) return false
    const result = await this.#try(channel, next.message)
    if (this.#stopping()) return false
    this.#record(channel, result)
    if (result.ok) {
      lane.queue.shift()
      lane.sent.push(Date.now())
      return true
    }
    const delay = RETRY_DELAYS_MS[next.failed++]
    if (delay !== undefined && Date.now() - next.since < RETRY_FOR_MS) {
      await this.#wait(lane, delay)
      return true
    }
    lane.queue.shift()
    this.#app.log.warn(
      { channel: channel.name, event: next.message.event, error: result.message },
      'a notification was dropped: the channel did not take it',
    )
    return true
  }

  async #try(channel: ChannelRow, message: Message): Promise<SendResult> {
    let target: Target
    try {
      target = channelTarget(this.#app, channel)
    } catch {
      return { ok: false, message: 'Its stored settings cannot be read: edit the channel and save it again' }
    }
    return this.#send(target, this.#outgoing(message), this.#stop.signal)
  }

  /** Keeps when a channel last took a message and why it last did not, and tells the open Settings pages. */
  #record(channel: ChannelRow, r: SendResult): void {
    try {
      recordResult(this.#app, channel, r)
    } catch (err) {
      this.#app.log.warn({ err, channel: channel.name }, 'cannot store how a notification went')
    }
  }

  /** Waits `ms`, or until the channel changes or Space station stops. */
  #wait(lane: Lane, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        lane.wake = null
        resolve()
      }
      const timer = setTimeout(done, Math.max(0, ms))
      timer.unref()
      lane.wake = done
    })
  }

  // ── life ────────────────────────────────────────────────────────────────────

  #stopping(): boolean {
    return this.#stop.signal.aborted
  }

  /** Runs a hook's work: whatever goes wrong is logged, and never reaches the deploy, check or timer that called. */
  #guard(what: string, fn: () => void | Promise<void>): void {
    const failed = (err: unknown) => {
      if (!this.#stopping()) this.#app.log.warn({ err }, `${what} failed`)
    }
    if (this.#stopping()) return
    try {
      const work = fn()
      if (!work) return
      const settled = work.catch(failed).finally(() => this.#work.delete(settled))
      this.#work.add(settled)
    } catch (err) {
      failed(err)
    }
  }

  /** Before the database closes: ends the sends in flight and drops what is queued. Nothing is sent after it. */
  async stop(): Promise<void> {
    this.#stop.abort()
    for (const lane of this.#lanes.values()) lane.wake?.()
    await Promise.all([...this.#work, ...[...this.#lanes.values()].map((l) => l.running)])
  }
}

/** Stores how a send to a channel went, a test's too: Settings shows it. A success clears the last error. */
export function recordResult(app: App, channel: Pick<ChannelRow, 'id' | 'config'>, r: SendResult): void {
  // only for the settings it was sent with: an answer to the old ones says nothing about those saved meanwhile
  const at = { id: channel.id, config: channel.config }
  const { changes } = r.ok
    ? app.db.run(
        'UPDATE notification_channels SET last_sent_at = :t, last_error = NULL WHERE id = :id AND config = :config',
        { ...at, t: Date.now() },
      )
    : app.db.run('UPDATE notification_channels SET last_error = :error WHERE id = :id AND config = :config', {
        ...at,
        error: r.message,
      })
  if (changes > 0) app.bus.change({ kind: 'settings' })
}
