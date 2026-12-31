import type { ContainerSnapshot, ContainerState } from '@space-station/shared'
import { healthFromStatusText } from '@space-station/shared'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { CALL_TIMEOUT_MS, dockerErrorMessage, isNotFound, isTimeout, noAnswerReason } from './client.ts'
import { instanceFilter, LABEL } from './labels.ts'

const ts = (s: string | undefined): number | null => {
  if (!s || s.startsWith('0001-')) return null
  const t = Date.parse(s)
  return Number.isNaN(t) ? null : t
}

const destroy = (stream: NodeJS.ReadableStream | null): void =>
  (stream as unknown as { destroy?: () => void } | null)?.destroy?.()

/** How long a restart by the restart policy keeps a running container 'crashing' (or 'oom'). */
export const RESTART_WINDOW_MS = 10 * 60_000
/**
 * Restarts kept per container, bounded after a long gap in the event stream. A page says the number, so all that fit in
 * the window: Docker restarts a run of 10 s or more at once, which makes up to 59, and waits longer after a shorter one.
 */
const MAX_RESTARTS = 60

interface Restart {
  at: number
  oom: boolean
}

/** How a container's last run ended, and when it had started; null when that is not known. */
interface LastRun {
  exitCode: number | null
  startedAt: number | null
}

/** Docker's answer to a start it refused, and the start of the run before that, which tells of a newer one. */
interface Refusal {
  why: string
  startedAt: number | null
  /** The error Docker had on the container then, which is of an earlier start: only one that works clears it. */
  noted: string
}

/** What the UI shows of a container, so refresh() reports exactly the changes that matter. */
const sameSnapshot = (a: ContainerSnapshot | undefined, b: ContainerSnapshot | undefined): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.state === b.state &&
    a.health === b.health &&
    a.exitCode === b.exitCode &&
    a.oomKilled === b.oomKilled &&
    a.restartCount === b.restartCount &&
    a.startedAt === b.startedAt &&
    !!a.startFailed === !!b.startFailed)

export function snapshotFromInspect(i: Docker.ContainerInspectInfo): ContainerSnapshot {
  const st = i.State as Docker.ContainerInspectInfo['State'] & { Health?: { Status?: string } }
  return {
    id: i.Id,
    name: i.Name.replace(/^\//, ''),
    state: st.Status as ContainerState,
    health: (st.Health?.Status as ContainerSnapshot['health'] | undefined) ?? 'none',
    exitCode: st.Running ? null : st.ExitCode,
    oomKilled: st.OOMKilled,
    restartCount: i.RestartCount,
    startedAt: ts(st.StartedAt),
    finishedAt: ts(st.FinishedAt),
    // Docker clears its error with the next start that works
    startFailed: !!st.Error,
  }
}

/**
 * How the container's last run ended, while Docker still says it: down, or waiting for its next try (then it says
 * Running and Restarting at once). Null while it runs, as the code is 0 then, before its first run, and after a start
 * that Docker refused, which leaves the code of the run before, or 128 in place of a 0.
 */
function exitCodeOf(st: Docker.ContainerInspectInfo['State']): number | null {
  if (st.Restarting) return st.ExitCode
  return st.Running || st.Error || st.Status === 'created' ? null : st.ExitCode
}

/**
 * The panel's view of its containers, kept current by Docker events. Docker replays only the last 256 events,
 * so after every reconnect the whole list is re-read instead of trusting the event stream.
 */
export class ContainerStates {
  readonly #app: App
  readonly #byId = new Map<string, ContainerSnapshot>()
  #stream: NodeJS.ReadableStream | null = null
  #stopped = false
  #retry: NodeJS.Timeout | undefined
  readonly #pending = new Map<string, NodeJS.Timeout>()
  /** The service of every container seen, so a container that is gone can still be reported. */
  readonly #serviceOf = new Map<string, string>()
  /** Restarts by the restart policy within RESTART_WINDOW_MS, from RestartCount going up between inspects. */
  readonly #restarts = new Map<string, Restart[]>()
  /** Reports a container whose last restart left the window, so its status goes back to Online by itself. */
  readonly #lapse = new Map<string, NodeJS.Timeout>()
  /**
   * Containers whose current run saw an OOM kill. Docker marks the run OOMKilled at the 'oom' event (seconds before
   * the 'die' when the kernel killed a child) and clears it when the restart policy starts the next run, often
   * before an inspect sees it, so the mark is kept here until a restart or a new run uses it up.
   */
  readonly #oomRun = new Set<string>()
  /**
   * Each container's last run. In a crash loop the next one starts so soon that an inspect finds it running, with exit
   * code 0 and its own start: only the 'die' event has the code, and only the snapshot from before it that start. Kept
   * until a start or restart that is not the restart policy's; the code only until events may have been missed.
   */
  readonly #lastRun = new Map<string, LastRun>()
  /**
   * The starts Docker refused without a word on the container (startRefused). Not stored: after a restart of Space
   * station the container reads as the run before left it, until the next start.
   */
  readonly #refused = new Map<string, Refusal>()
  /** The last full inspect of each container and when it was taken (performance.now()), for details(). */
  readonly #details = new Map<string, { at: number; info: Docker.ContainerInspectInfo }>()
  /** The containers were read at least once: until then get() knows none, and every service would read as missing. */
  refreshed = false
  /** Called with the service id when one of its containers changes. */
  onServiceChange: (serviceId: string) => void = () => {}
  /** Called when Docker stops answering and when it answers again (DockerHolder.unreachable). */
  onReachableChange: () => void = () => {}

  constructor(app: App) {
    this.#app = app
  }

  get(id: string | null | undefined): ContainerSnapshot | null {
    const snap = id ? this.#byId.get(id) : undefined
    return snap ? this.#withRestarts(snap) : null
  }

  /** Re-reads the list (after a reconnect, and periodically) and reports every service whose container changed. */
  async refresh(): Promise<void> {
    const { docker } = this.#app.docker.get()
    // a container added after this (by a deploy or an event, while the inspects below run) can be missing from the list
    // because it is newer: only these are forgotten for not being in it
    const known = [...this.#byId.keys()]
    const list = await docker
      .listContainers({
        all: true,
        filters: instanceFilter(this.#app.instanceId),
        abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      })
      .catch((err: unknown) => {
        // looked at again in a moment, not at the next periodic refresh: until then an apply would be refused. The
        // stream goes with it, as one over a broken network does not end by itself
        if (this.#noAnswer(err) && this.#stream) {
          this.#closeStream()
          this.#retrySubscribe(2000)
        }
        throw err
      })
    this.#setUnreachable(null)
    const seen = new Set<string>()
    const changed = new Set<string>()
    await Promise.all(
      list.map(async (c) => {
        seen.add(c.Id)
        if (c.Labels?.[LABEL.role] !== 'service') return
        const serviceId = c.Labels[LABEL.serviceId]
        if (serviceId) this.#serviceOf.set(c.Id, serviceId)
        const prev = this.#byId.get(c.Id)
        // inspect when the cheap list cannot tell exit codes / OOM / restarts apart
        if (!prev || prev.state !== c.State)
          await this.inspect(c.Id).catch((err) => {
            // Docker holds a container's lock while its start hangs (a dead network mount, say), and its inspect waits
            // for it; for one whose files are damaged (after a power cut, say) it answers with an error. That one stays
            // as last seen (unknown at first) until an event or a later refresh reads it; the others, the event stream
            // and the panel's start go on. A connection that failed, without a status code, still fails the refresh
            if (isTimeout(err))
              this.#app.log.warn(
                { containerId: c.Id, serviceId },
                'Docker did not answer the inspect of a container',
              )
            else if (typeof (err as { statusCode?: unknown } | null)?.statusCode === 'number')
              this.#app.log.warn({ err, containerId: c.Id, serviceId }, 'Docker cannot inspect a container')
            else throw err
          })
        else this.#byId.set(c.Id, { ...prev, health: healthFromStatusText(c.Status) })
        if (serviceId && !sameSnapshot(prev, this.#byId.get(c.Id))) changed.add(serviceId)
      }),
    )
    for (const id of known)
      if (!seen.has(id)) {
        const serviceId = this.#serviceOf.get(id)
        if (serviceId) changed.add(serviceId)
        this.#forget(id)
      }
    this.refreshed = true
    for (const serviceId of changed) this.#notify(serviceId)
  }

  async inspect(id: string): Promise<ContainerSnapshot | null> {
    try {
      const { docker } = this.#app.docker.get()
      const info = await docker
        .getContainer(id)
        .inspect({ abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) })
      this.#details.set(info.Id, { at: performance.now(), info })
      const snap = snapshotFromInspect(info)
      const serviceId = info.Config?.Labels?.[LABEL.serviceId]
      if (serviceId) this.#serviceOf.set(snap.id, serviceId)
      this.#trackRestarts(this.#byId.get(snap.id), snap)
      const exitCode = exitCodeOf(info.State)
      if (exitCode !== null) this.#lastRun.set(snap.id, { exitCode, startedAt: snap.startedAt })
      const refused = this.#refused.get(snap.id)
      // it was started since, or Docker noted another error
      if (refused && (info.State.Error !== refused.noted || snap.startedAt !== refused.startedAt))
        this.#refused.delete(snap.id)
      this.#byId.set(snap.id, snap)
      return this.#withRestarts(snap)
    } catch (err) {
      if (isNotFound(err)) {
        this.#forget(id)
        return null
      }
      throw err
    }
  }

  /**
   * A container's full inspect, reusing one taken at `since` (performance.now()) or later, by a refresh, an event or a
   * deploy step. A fresh one also updates the container's state, and reports its service when that changed, as
   * refresh() does. Null when the container is gone.
   */
  async details(id: string, since: number): Promise<Docker.ContainerInspectInfo | null> {
    const hit = this.#details.get(id)
    if (hit && hit.at >= since) return hit.info
    const prev = this.#byId.get(id)
    const known = this.#serviceOf.get(id)
    const snap = await this.inspect(id)
    const serviceId = this.#serviceOf.get(id) ?? known
    if (serviceId && !sameSnapshot(prev, this.#byId.get(id))) this.#notify(serviceId)
    return snap ? (this.#details.get(id)?.info ?? null) : null
  }

  /**
   * For whoever asked Docker to start or restart an active container and got `err`: reads the container again and
   * reports its service, as Docker sends no event for a start it refuses, and refresh() passes by a container whose
   * state is the same. Mostly Docker leaves its reason on the container. But it looks up the host folders before it
   * tries, and what it answers then (a 400: a network mount that is dead, say) it notes nowhere: that is kept here.
   * Never throws.
   */
  async startRefused(id: string, err: unknown): Promise<void> {
    const known = this.#serviceOf.get(id)
    const snap = await this.inspect(id).catch(() => null)
    const st = snap && this.#details.get(id)?.info.State
    // only an answer has a status code: a Docker that could not be asked refused nothing
    const answered = typeof (err as { statusCode?: unknown } | null)?.statusCode === 'number'
    const why = dockerErrorMessage(err)
    // what Docker notes is the end of its answer: any other error there is of an earlier start
    if (st?.Error && why.endsWith(st.Error)) this.#refused.delete(id)
    else if (st && !st.Running && answered)
      this.#refused.set(id, { why, startedAt: snap.startedAt, noted: st.Error })
    const serviceId = this.#serviceOf.get(id) ?? known
    if (serviceId) this.#notify(serviceId)
  }

  /** Docker's answer to the container's last start, when it refused that and left no error on the container. */
  refusedWith(id: string): string | null {
    return this.#refused.get(id)?.why ?? null
  }

  /** When the container's last run had started, also once the next one runs; null when that is not known. */
  lastRunStart(id: string): number | null {
    return this.#lastRun.get(id)?.startedAt ?? null
  }

  /** A clean record, as after a start: for a container whose memory limit is another one than its last runs had. */
  forgetRestarts(id: string): void {
    this.#clearRestarts(id)
  }

  /**
   * RestartCount only grows with the restart policy's restarts (the panel's start or restart resets it to 0), so a
   * rise between two inspects is a crash. Without an earlier snapshot (the panel just started) nothing is recorded: an
   * old RestartCount with a fresh StartedAt is also what a host reboot looks like.
   */
  #trackRestarts(prev: ContainerSnapshot | undefined, snap: ContainerSnapshot): void {
    const id = snap.id
    // while it waits for its next try, Docker's mark is still of the run whose restart is counted, not of the next one
    const marked = snap.oomKilled && snap.state !== 'restarting'
    if (prev && snap.restartCount > prev.restartCount) {
      const oom = snap.oomKilled || this.#oomRun.has(id)
      this.#oomRun.delete(id)
      const now = Date.now()
      const list = this.#recentRestarts(id)
      for (let n = Math.min(snap.restartCount - prev.restartCount, MAX_RESTARTS); n > 0; n--)
        list.push({ at: now, oom })
      this.#restarts.set(id, list.slice(-MAX_RESTARTS))
      this.#scheduleLapse(id, now + RESTART_WINDOW_MS)
    } else if (marked) this.#oomRun.add(id)
    // a new run that no restart policy started (the panel's start or restart, which reset RestartCount): the crashes
    // before it are not this run's, so it starts with a clean record. A run that follows a 'restarting' snapshot with
    // the same RestartCount is the policy's restart of a crash already recorded: Docker raised the count before the
    // 'die', and its restart backoff (up to a minute) put the 'start' in an inspect of its own
    else if (
      prev &&
      (snap.restartCount < prev.restartCount ||
        (snap.startedAt !== prev.startedAt && prev.state !== 'restarting'))
    )
      this.#clearRestarts(id)
  }

  #recentRestarts(id: string): Restart[] {
    const now = Date.now()
    return (this.#restarts.get(id) ?? []).filter((r) => now - r.at < RESTART_WINDOW_MS)
  }

  #withRestarts(snap: ContainerSnapshot): ContainerSnapshot {
    const recent = this.#recentRestarts(snap.id)
    return {
      ...snap,
      startFailed: snap.startFailed || this.#refused.has(snap.id),
      recentRestarts: recent.length,
      lastRestartOom: recent.at(-1)?.oom ?? false,
      lastExitCode: this.#lastRun.get(snap.id)?.exitCode ?? null,
    }
  }

  #scheduleLapse(id: string, at: number): void {
    clearTimeout(this.#lapse.get(id))
    if (this.#stopped) return
    const timer = setTimeout(
      () => {
        this.#lapse.delete(id)
        this.#restarts.delete(id)
        const serviceId = this.#serviceOf.get(id)
        if (serviceId && this.#byId.has(id)) this.#notify(serviceId)
      },
      Math.max(0, at - Date.now()) + 50,
    )
    timer.unref()
    this.#lapse.set(id, timer)
  }

  #clearRestarts(id: string): void {
    this.#restarts.delete(id)
    this.#oomRun.delete(id)
    this.#lastRun.delete(id)
    clearTimeout(this.#lapse.get(id))
    this.#lapse.delete(id)
  }

  #forget(id: string): void {
    this.#byId.delete(id)
    this.#details.delete(id)
    this.#refused.delete(id)
    this.#serviceOf.delete(id)
    this.#clearRestarts(id)
  }

  /** A failing listener must not break the event stream, a refresh or a timer. */
  #notify(serviceId: string): void {
    if (this.#stopped) return
    try {
      this.onServiceChange(serviceId)
    } catch (err) {
      this.#app.log.warn({ err, serviceId }, 'reporting a container change failed')
    }
  }

  /** Notes that Docker is gone when that is what `err` says, and returns whether it was. */
  #noAnswer(err: unknown): boolean {
    const why = noAnswerReason(err)
    if (why === null || this.#stopped) return false
    this.#setUnreachable(why)
    return true
  }

  #setUnreachable(why: string | null): void {
    if (this.#stopped) return
    const holder = this.#app.docker
    const changed = (holder.unreachable === null) !== (why === null)
    holder.unreachable = why
    if (changed) this.onReachableChange()
  }

  /** (Re)subscribes; a previous stream or pending retry is dropped first, so only one stream ever feeds events. */
  async start(): Promise<void> {
    this.#stopped = false
    clearTimeout(this.#retry)
    this.#closeStream()
    await this.#subscribe()
  }

  /** After this, nothing calls onServiceChange any more: the panel closes its database next. */
  stop(): void {
    this.#stopped = true
    clearTimeout(this.#retry)
    for (const t of this.#pending.values()) clearTimeout(t)
    this.#pending.clear()
    for (const t of this.#lapse.values()) clearTimeout(t)
    this.#lapse.clear()
    this.#closeStream()
  }

  /** Cleared before the destroy, so the old stream's end/error handler does not schedule a reconnect. */
  #closeStream(): void {
    const stream = this.#stream
    this.#stream = null
    destroy(stream)
  }

  async #subscribe(): Promise<void> {
    if (this.#stopped) return
    clearTimeout(this.#retry)
    let stream: NodeJS.ReadableStream | null = null
    try {
      const { docker } = this.#app.docker.get()
      // a deadline for Docker's answer only: the stream itself runs for as long as Docker sends events
      const answer = new AbortController()
      const deadline = setTimeout(
        () => answer.abort(new DOMException('Docker did not answer', 'TimeoutError')),
        CALL_TIMEOUT_MS,
      )
      try {
        stream = await docker.getEvents({
          filters: { type: ['container'], ...instanceFilter(this.#app.instanceId) },
          abortSignal: answer.signal,
        } as Docker.GetEventsOptions)
      } finally {
        clearTimeout(deadline)
      }
      // stopped meanwhile, or another subscribe (start() racing a retry) already has a live stream
      if (this.#stopped || this.#stream) {
        destroy(stream)
        return
      }
      this.#stream = stream
      // a container can have crashed while there was none: how the run before that one ended is not its reason. An
      // inspect or the next 'die' gives it again. When that run began still holds for its lines: the last one began
      // then, or later
      for (const run of this.#lastRun.values()) run.exitCode = null
      const live = stream
      let buf = ''
      live.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        let nl = buf.indexOf('\n')
        while (nl !== -1) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          nl = buf.indexOf('\n')
          if (line.trim()) this.#onEvent(line)
        }
      })
      const reconnect = () => {
        if (this.#stream !== live || this.#stopped) return
        this.#stream = null
        this.#app.log.warn('Docker event stream ended; reconnecting')
        this.#retrySubscribe(2000)
      }
      live.on('end', reconnect)
      live.on('error', reconnect)
      await this.refresh()
    } catch (err) {
      // the stream this attempt opened goes too; the retry opens a fresh one
      if (stream && this.#stream === stream) this.#stream = null
      destroy(stream)
      if (this.#stopped) return
      this.#noAnswer(err)
      this.#app.log.warn({ err }, 'cannot subscribe to Docker events; retrying')
      this.#retrySubscribe(5000)
    }
  }

  #retrySubscribe(ms: number): void {
    clearTimeout(this.#retry)
    this.#retry = setTimeout(() => void this.#subscribe(), ms)
  }

  #onEvent(line: string): void {
    if (this.#stopped) return
    let e: { Action?: string; Actor?: { ID?: string; Attributes?: Record<string, string> } }
    try {
      e = JSON.parse(line)
    } catch {
      return
    }
    const id = e.Actor?.ID
    const attrs = e.Actor?.Attributes ?? {}
    if (!id || attrs[LABEL.role] !== 'service') return
    const action = (e.Action ?? '').split(':')[0]
    if (action === 'exec_create' || action === 'exec_start' || action === 'exec_die') return
    const serviceId = attrs[LABEL.serviceId]
    if (serviceId) this.#serviceOf.set(id, serviceId)
    // noted at once: oom, die and start can all arrive before the inspect below, which then sees OOMKilled cleared
    if (action === 'oom') this.#oomRun.add(id)
    // and the run's exit code and start, for which that inspect gives 0 and the start of the next one
    const exitCode = Number(attrs.exitCode)
    if (action === 'die' && Number.isInteger(exitCode))
      this.#lastRun.set(id, { exitCode, startedAt: this.#byId.get(id)?.startedAt ?? null })
    // coalesce bursts (die → restart → start) into one inspect
    clearTimeout(this.#pending.get(id))
    this.#pending.set(
      id,
      setTimeout(async () => {
        this.#pending.delete(id)
        if (action === 'destroy') this.#forget(id)
        else await this.inspect(id).catch(() => {})
        // #notify skips it when stopped while inspecting
        if (serviceId) this.#notify(serviceId)
      }, 150),
    )
  }
}
