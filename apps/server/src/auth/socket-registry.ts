import { SESSION_ENDED_CLOSE_CODE } from '@space-station/shared'
import type { App } from '#/app.ts'
import { now } from '#/db/sqlite.ts'

/** Close code for a WebSocket whose session ended (signed out, revoked or expired): the browser signs in again. */
export { SESSION_ENDED_CLOSE_CODE }

/** What the registry needs of a `ws` WebSocket. */
export interface SessionSocket {
  readonly readyState: number
  close(code: number, reason: string): void
  once(event: 'close', listener: () => void): unknown
}

const OPEN = 1
const SWEEP_MS = 60_000

/**
 * The open tRPC WebSockets of each session (by token hash). A WebSocket authenticates once, when it connects, so a
 * session that ends (sign-out, revocation, password change, expiry) has to close its sockets as well.
 */
class SocketRegistry {
  readonly #app: App
  readonly #byHash = new Map<string, Set<SessionSocket>>()
  #sweep: NodeJS.Timeout | undefined

  constructor(app: App) {
    this.#app = app
  }

  add(tokenHash: string, socket: SessionSocket): void {
    if (socket.readyState !== OPEN) return
    let sockets = this.#byHash.get(tokenHash)
    if (!sockets) {
      sockets = new Set()
      this.#byHash.set(tokenHash, sockets)
    }
    sockets.add(socket)
    socket.once('close', () => this.#remove(tokenHash, socket))
    // catches expiry; it runs only while sockets are open, so it never outlives the panel's database
    if (!this.#sweep) {
      this.#sweep = setInterval(() => {
        try {
          this.closeEnded()
        } catch (err) {
          this.#app.log.warn({ err }, 'checking the sessions of open WebSockets failed')
        }
      }, SWEEP_MS)
      this.#sweep.unref()
    }
  }

  /** Closes the sockets of sessions that were deleted or have expired, and returns how many it closed. */
  closeEnded(): number {
    const t = now()
    let closed = 0
    for (const [tokenHash, sockets] of this.#byHash) {
      const row = this.#app.db.get<{ expires_at: number }>(
        'SELECT expires_at FROM sessions WHERE token_hash = :h',
        { h: tokenHash },
      )
      if (row && row.expires_at >= t) continue
      this.#byHash.delete(tokenHash)
      for (const socket of sockets) socket.close(SESSION_ENDED_CLOSE_CODE, 'Session ended')
      closed += sockets.size
    }
    this.#stopIfIdle()
    return closed
  }

  #remove(tokenHash: string, socket: SessionSocket): void {
    const sockets = this.#byHash.get(tokenHash)
    if (!sockets?.delete(socket)) return
    if (sockets.size === 0) this.#byHash.delete(tokenHash)
    this.#stopIfIdle()
  }

  #stopIfIdle(): void {
    if (this.#byHash.size > 0 || !this.#sweep) return
    clearInterval(this.#sweep)
    this.#sweep = undefined
  }
}

const registries = new WeakMap<App, SocketRegistry>()

function registry(app: App): SocketRegistry {
  let r = registries.get(app)
  if (!r) {
    r = new SocketRegistry(app)
    registries.set(app, r)
  }
  return r
}

/** Remembers an authenticated WebSocket until it closes. */
export function trackSessionSocket(app: App, tokenHash: string, socket: SessionSocket): void {
  registry(app).add(tokenHash, socket)
}

/** Call after deleting sessions: closes the WebSockets whose session is gone or expired. Returns how many. */
export function closeEndedSessionSockets(app: App): number {
  return registries.get(app)?.closeEnded() ?? 0
}
