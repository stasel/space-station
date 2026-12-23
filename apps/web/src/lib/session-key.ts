/**
 * The session key of a session signed in over plain HTTP (packages/shared/src/session.ts): what makes the session
 * cookie count, since the browser also sends that cookie to every other port of the server. It is kept in
 * localStorage, which belongs to this origin alone (its port included), and every request sends it: lib/trpc.ts on
 * HTTP and the tRPC WebSocket, features/service-terminal.tsx on a terminal's socket. Over HTTPS the sign-in gives
 * none, and nothing is sent.
 */
import { SESSION_KEY_HEADER } from '@space-station/shared'

const STORAGE_KEY = 'space-station.session-key'

/** The key this browser signed in with here, or null (over HTTPS, signed out, or storage unavailable). */
export function readSessionKey(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

/** Keeps the key a sign-in answered with; null (over HTTPS) or signing out forgets it. */
export function storeSessionKey(key: string | null): void {
  try {
    if (key) localStorage.setItem(STORAGE_KEY, key)
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // storage is off: a session over plain HTTP then does not count, and the sign-in page says so (pages/auth.tsx)
  }
}

/** The header an HTTP request carries the key in, when there is one. */
export function sessionKeyHeaders(): Record<string, string> {
  const key = readSessionKey()
  return key ? { [SESSION_KEY_HEADER]: key } : {}
}
