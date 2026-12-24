/**
 * Watches the services' statuses for the notifications: tells when one went down, and when it is back online.
 *
 * The status is the one the cards show (`Engine.status`, packages/shared/src/status.ts), so a message never disagrees
 * with the page. It must hold for a while first: a restart takes a moment, and a crash loop reads as online between
 * two crashes. What was told is in the `notified` table (notifier.ts), so a service that did not come back after a
 * reboot of the server is told, and one told before is not told again.
 *
 * Nothing is looked at before Docker is connected, its containers were read once and the recovery of interrupted
 * deployments is done; nor while Docker does not answer: every status is out of date then. A service that is
 * deploying, recovering or busy is left alone, and its clock starts again when that is over. One the user stopped is
 * not down, whatever its container says.
 */
import type { ServiceStatus } from '@space-station/shared'
import type { App } from '#/app.ts'
import { getService, listAllServices } from '#/core/records.ts'
import { isDown, serviceDown, serviceRecovered } from './messages.ts'
import { OK, type Told } from './notifier.ts'

/** How long a service must be down before it is told. */
export const DOWN_FOR_MS = 30_000
/** How long it must be online before "back online". */
export const ONLINE_FOR_MS = 60_000
/** After one problem was told, another one of the same service waits this long. */
export const CHANGE_EVERY_MS = 10 * 60_000

/** What is noted of a service that was told down and then ended by itself: no longer down, not back online either. */
const ENDED = 'ended'

/** What is known of a service's status since it was last looked at. */
interface Seen {
  status: ServiceStatus
  /** Since when it has had this status (ms). */
  since: number
  /** Since when it has been down, whatever the problem; null while it is not. */
  downSince: number | null
  /** Looks again when a status has held for long enough. */
  timer: NodeJS.Timeout | undefined
}

/**
 * When a service's status is to be told, given what was told last: null when there is nothing to tell. One that stopped
 * by itself (a job that ended) is not back online, but after as long the problem is over: the next time it goes down is
 * news again, and so is that it is online for good.
 */
function dueAt(seen: Seen, told: Told | null, now: number): number | null {
  const wasDown = told !== null && isDown(told.state)
  if (seen.downSince !== null) {
    if (told?.state === seen.status) return null
    if (!wasDown) return seen.downSince + DOWN_FOR_MS
    // from one problem to another: it has to hold as well, and not every turn of a troubled service is news. What was
    // told "later" than now says the clock was set back: how long ago it was is not known, so it does not count
    const quietUntil = told.at > now ? 0 : told.at + CHANGE_EVERY_MS
    return Math.max(seen.since + DOWN_FOR_MS, quietUntil)
  }
  const settled = seen.since + ONLINE_FOR_MS
  if (seen.status === 'online') return wasDown || told?.state === ENDED ? settled : null
  return seen.status === 'stopped' && wasDown ? settled : null
}

export class ServiceWatch {
  readonly #app: App
  readonly #seen = new Map<string, Seen>()
  /** Services that changed since the last turn of the event loop: a burst of changes is one look. */
  readonly #changed = new Set<string>()
  #look: NodeJS.Immediate | undefined
  #recovered = false
  #stopped = false
  #unsubscribe: () => void = () => {}

  constructor(app: App) {
    this.#app = app
  }

  /**
   * Follows the services from now on: what the containers do and what the engine does with them both end up on the
   * bus. Bootstrap also calls `sweep` every minute, for what no event tells (a container that went unnoticed).
   */
  start(): void {
    this.#unsubscribe = this.#app.bus.onChange((c) => {
      if (c.kind === 'service') this.changed(c.serviceId)
      // Docker answers again, or stopped answering
      else if (c.kind === 'system') this.sweep()
    })
  }

  /** The recovery of interrupted deployments is done: from here on what a service reads is what it is. */
  recovered(): void {
    this.#recovered = true
    this.sweep()
  }

  /** A service may have another status now. Looked at on the next turn of the event loop, never within the caller. */
  changed(serviceId: string): void {
    if (this.#stopped) return
    this.#changed.add(serviceId)
    this.#look ??= setImmediate(() => {
      this.#look = undefined
      const ids = [...this.#changed]
      this.#changed.clear()
      for (const id of ids) this.#check(id)
    })
  }

  /** Looks at every service. */
  sweep(): void {
    if (this.#stopped) return
    try {
      if (!this.#ready()) {
        // what was seen before Docker went away says nothing about now
        for (const id of [...this.#seen.keys()]) this.#forget(id)
        return
      }
      for (const svc of listAllServices(this.#app)) this.changed(svc.id)
    } catch (err) {
      this.#app.log.warn({ err }, 'looking at the services for notifications failed')
    }
  }

  stop(): void {
    this.#stopped = true
    this.#unsubscribe()
    clearImmediate(this.#look)
    for (const id of [...this.#seen.keys()]) this.#forget(id)
  }

  #ready(): boolean {
    const { docker, engine } = this.#app
    return this.#recovered && docker.conn !== null && docker.unreachable === null && engine.states.refreshed
  }

  #forget(serviceId: string): void {
    clearTimeout(this.#seen.get(serviceId)?.timer)
    this.#seen.delete(serviceId)
  }

  /** A failure here must not end up in the bus, a timer or the event loop. */
  #check(serviceId: string): void {
    if (this.#stopped) return
    try {
      this.#evaluate(serviceId)
    } catch (err) {
      this.#app.log.warn({ err, serviceId }, "looking at a service's status for notifications failed")
    }
  }

  #evaluate(serviceId: string): void {
    const app = this.#app
    const key = `service:${serviceId}`
    const svc = getService(app, serviceId)
    // what was told of a service that is gone, or that the user stopped, is over without a word
    if (!svc || (svc.desiredState === 'stopped' && !app.engine.busy(serviceId))) app.notify.forget(key)
    // busy: its container is being replaced, stopped or started, so it is neither down nor back
    if (!this.#ready() || svc?.desiredState !== 'running' || app.engine.busy(serviceId)) {
      this.#forget(serviceId)
      return
    }
    const { status, container } = app.engine.status(svc)
    const now = Date.now()
    const seen = this.#see(serviceId, status, now)
    const told = app.notify.told(key)
    const due = dueAt(seen, told, now)
    if (due === null) return
    if (now < due) {
      seen.timer = setTimeout(() => this.#check(serviceId), due - now)
      seen.timer.unref()
      return
    }
    const ref = app.notify.serviceRef(serviceId)
    if (!ref) return
    if (isDown(status))
      app.notify.problem(key, status, 'service-status', () =>
        serviceDown(ref, { at: seen.since, status, container }),
      )
    else if (status === 'stopped') app.notify.note(key, ENDED)
    else app.notify.recovered(key, OK, 'service-status', () => serviceRecovered(ref, seen.since))
  }

  /** Notes the status, and since when: the clock goes on while it stays the same. */
  #see(serviceId: string, status: ServiceStatus, now: number): Seen {
    const before = this.#seen.get(serviceId)
    clearTimeout(before?.timer)
    const seen: Seen = {
      status,
      // never later than now, or a clock set back would stretch the wait
      since: before?.status === status ? Math.min(before.since, now) : now,
      downSince: isDown(status) ? Math.min(before?.downSince ?? now, now) : null,
      timer: undefined,
    }
    this.#seen.set(serviceId, seen)
    return seen
  }
}
