import { EventEmitter } from 'node:events'

/** What changed, so subscribed browsers can refetch exactly the affected queries. */
export type Change =
  | { kind: 'projects' }
  | { kind: 'project'; projectId: string }
  | { kind: 'service'; projectId: string; serviceId: string }
  | { kind: 'deployment'; projectId: string; serviceId: string; deploymentId: string }
  | { kind: 'domains' }
  /** The proxy's image pull or build made progress: only its status card refetches. */
  | { kind: 'caddy' }
  | { kind: 'networks' }
  | { kind: 'volumes' }
  | { kind: 'settings' }
  /** The server-wide variables were saved: every project's pending redeploys can change with them. */
  | { kind: 'variables' }
  /** A cleanup ran (the button or the automatic pass): what is left to clean, the disk usage and the audit log. */
  | { kind: 'cleanup' }
  /** An update check stored what it found (engine/updates.ts): the cards' arrows and the services' update sections. */
  | { kind: 'updates' }
  /** The notification center has a new message, or some were read or removed: the bell and the Notifications page. */
  | { kind: 'notifications' }
  /**
   * The files of a volume changed through its Files page: one was saved, made, renamed or deleted
   * (engine/file-saves.ts), or the volume was deleted.
   */
  | { kind: 'files'; volume: string }
  /** Docker connected, stopped answering or answers again: anything a page shows can have changed. */
  | { kind: 'system' }

/** Which log of a deployment a line belongs to: its deploy steps, or the output of its image build. */
export type LogKind = 'deploy' | 'build'

export interface LogLine {
  /**
   * Sequence number within the deployment's log file, one sequence for both kinds, used to merge history with live
   * lines.
   */
  n: number
  t: number
  /** out / err = process output, sys = panel step messages */
  s: 'out' | 'err' | 'sys'
  m: string
  k: LogKind
}

export class Bus {
  readonly #emitter = new EventEmitter({ captureRejections: true })

  constructor() {
    this.#emitter.setMaxListeners(0)
  }

  change(c: Change): void {
    this.#emitter.emit('change', c)
  }

  onChange(fn: (c: Change) => void): () => void {
    this.#emitter.on('change', fn)
    return () => this.#emitter.off('change', fn)
  }

  deploymentLog(deploymentId: string, line: LogLine): void {
    this.#emitter.emit(`log:${deploymentId}`, line)
  }

  onDeploymentLog(deploymentId: string, fn: (l: LogLine) => void): () => void {
    this.#emitter.on(`log:${deploymentId}`, fn)
    return () => this.#emitter.off(`log:${deploymentId}`, fn)
  }

  deploymentDone(deploymentId: string): void {
    this.#emitter.emit(`done:${deploymentId}`)
  }

  onDeploymentDone(deploymentId: string, fn: () => void): () => void {
    this.#emitter.on(`done:${deploymentId}`, fn)
    return () => this.#emitter.off(`done:${deploymentId}`, fn)
  }
}

/**
 * Turns push callbacks into an async iterator for tRPC subscriptions, ending when the signal aborts.
 * Items are queued, never dropped; `close()` ends the stream from the producer side.
 */
export function channel<T>(signal: AbortSignal | undefined): {
  push: (item: T) => void
  close: () => void
  iterator: AsyncGenerator<T>
} {
  const queue: T[] = []
  let wake: (() => void) | null = null
  let closed = false
  const notify = () => {
    const w = wake
    wake = null
    w?.()
  }
  signal?.addEventListener('abort', () => {
    closed = true
    notify()
  })
  async function* iterate(): AsyncGenerator<T> {
    while (true) {
      while (queue.length) yield queue.shift() as T
      if (closed || signal?.aborted) return
      await new Promise<void>((r) => {
        wake = r
      })
    }
  }
  return {
    push: (item) => {
      if (closed) return
      queue.push(item)
      notify()
    },
    close: () => {
      closed = true
      notify()
    },
    iterator: iterate(),
  }
}
