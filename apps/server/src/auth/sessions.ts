import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { SESSION_KEY_MAX_LENGTH } from '@space-station/shared'
import { parseCookieHeader } from '#/auth/cookies.ts'
import { addressKey } from '#/auth/guards.ts'
import { type Db, now } from '#/db/sqlite.ts'

export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000
const TOUCH_EVERY_MS = 60_000
/** How long an address stays known after an account last signed in or used Space station from it. */
export const KNOWN_ADDRESS_TTL_MS = 30 * 24 * 3600 * 1000

/** Over plain HTTP (the direct port): sent to every port of the host, so it signs in only with the session key. */
export const COOKIE_PLAIN = 'space_station_session'
/** Over HTTPS: host-only, Secure, Path=/; cannot be set or shadowed by other subdomains, and never sent over HTTP. */
export const COOKIE_SECURE = '__Host-space_station_session'

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

export interface SessionUser {
  userId: string
  username: string
  tokenHash: string
}

export interface ValidSession extends SessionUser {
  /** The expiry just slid forward: an HTTP response should re-send the cookie, whose Max-Age is fixed when set. */
  renewed: boolean
}

/**
 * What a request signs in with. `plain`: the token came in the plain cookie, so the session must have a key and
 * `key` must be it (packages/shared/src/session.ts says why). The `__Host-` cookie wins when both are sent: the plain
 * one can come from any port of the host, or from a sibling subdomain.
 */
export interface SessionCredentials {
  token: string | undefined
  plain: boolean
  key: string | undefined
}

export const NO_CREDENTIALS: SessionCredentials = { token: undefined, plain: false, key: undefined }

/** The session cookie of a Cookie header, and the session key that came with the request some other way. */
export function sessionCredentials(
  cookieHeader: string | undefined,
  key: string | undefined,
): SessionCredentials {
  const cookies = parseCookieHeader(cookieHeader)
  const secure = cookies[COOKIE_SECURE]
  if (secure !== undefined) return { token: secure, plain: false, key: undefined }
  const plain = cookies[COOKIE_PLAIN]
  return plain === undefined ? NO_CREDENTIALS : { token: plain, plain: true, key }
}

/**
 * A new session. `bound`: signed in over plain HTTP, so it gets a key, which only the browser that signed in holds
 * (stored here as its SHA-256, like the token).
 */
export function createSession(
  db: Db,
  userId: string,
  ip: string,
  userAgent: string,
  { bound }: { bound: boolean },
): { token: string; key: string | null } {
  const token = randomBytes(32).toString('base64url')
  const key = bound ? randomBytes(32).toString('base64url') : null
  const t = now()
  db.run(
    `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at, ip, user_agent, key_hash)
     VALUES (:h, :u, :t, :t, :e, :ip, :ua, :k)`,
    {
      h: sha256(token),
      u: userId,
      t,
      e: t + SESSION_TTL_MS,
      ip,
      ua: userAgent.slice(0, 256),
      k: key === null ? null : sha256(key),
    },
  )
  rememberAddress(db, userId, ip)
  return { token, key }
}

function keyMatches(key: string | undefined, keyHash: string): boolean {
  if (!key || key.length > SESSION_KEY_MAX_LENGTH) return false
  const a = Buffer.from(sha256(key), 'hex')
  const b = Buffer.from(keyHash, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * The signed-in user, or null. A session signed in over plain HTTP counts only from the plain cookie and with its
 * key; one signed in over HTTPS only from the `__Host-` cookie. `keyProven`: the caller has another proof that the
 * request comes from the panel's own pages (a single-use download token that only they were given), so the key may
 * be missing; it must still be right when it is sent.
 */
export function validateSession(
  db: Db,
  creds: SessionCredentials,
  { keyProven = false }: { keyProven?: boolean } = {},
): ValidSession | null {
  const { token } = creds
  if (!token || token.length > 128) return null
  const h = sha256(token)
  const row = db.get<{
    user_id: string
    username: string
    last_seen_at: number
    expires_at: number
    key_hash: string | null
  }>(
    `SELECT s.user_id, u.username, s.last_seen_at, s.expires_at, s.key_hash
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = :h`,
    { h },
  )
  const t = now()
  if (!row) return null
  if (row.expires_at < t) {
    db.run('DELETE FROM sessions WHERE token_hash = :h', { h })
    return null
  }
  if (creds.plain !== (row.key_hash !== null)) return null
  if (
    row.key_hash !== null &&
    !(keyProven && creds.key === undefined) &&
    !keyMatches(creds.key, row.key_hash)
  )
    return null
  const renewed = t - row.last_seen_at > TOUCH_EVERY_MS
  if (renewed)
    db.run('UPDATE sessions SET last_seen_at = :t, expires_at = :e WHERE token_hash = :h', {
      t,
      e: t + SESSION_TTL_MS,
      h,
    })
  return { userId: row.user_id, username: row.username, tokenHash: h, renewed }
}

export function deleteSession(db: Db, token: string): void {
  db.run('DELETE FROM sessions WHERE token_hash = :h', { h: sha256(token) })
}

export function deleteOtherSessions(db: Db, userId: string, keepTokenHash: string): number {
  return db.run('DELETE FROM sessions WHERE user_id = :u AND token_hash != :h', {
    u: userId,
    h: keepTokenHash,
  }).changes
}

/** The user's live sessions; expired ones can no longer sign in, so they are left out even before they are purged. */
export function listSessions(db: Db, userId: string) {
  return db.all<{
    token_hash: string
    created_at: number
    last_seen_at: number
    ip: string
    user_agent: string
  }>(
    `SELECT token_hash, created_at, last_seen_at, ip, user_agent FROM sessions
     WHERE user_id = :u AND expires_at >= :t ORDER BY last_seen_at DESC`,
    { u: userId, t: now() },
  )
}

/**
 * Notes that the user signed in, or uses Space station, from this address (as the sign-in limits count it), for
 * `knownAddresses`. Called on each sign-in and when an HTTP request renews a session (once a minute at most), so a
 * device in daily use stays known however long ago it signed in.
 */
export function rememberAddress(db: Db, userId: string, ip: string): void {
  if (!ip) return
  db.run(
    `INSERT INTO known_addresses (user_id, address, last_seen_at) VALUES (:u, :a, :t)
     ON CONFLICT (user_id, address) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
    { u: userId, a: addressKey(ip), t: now() },
  )
}

/**
 * The addresses the user signed in from, or used Space station from, in the last 30 days: those the sign-in limits
 * never refuse for the account's sake. Kept apart from sessions, so signing out, or a session that ended, doesn't make
 * the admin's own device a stranger. Rows from migration 007 hold plain addresses: compare through `addressKey`.
 */
export function knownAddresses(db: Db, userId: string): string[] {
  return db
    .all<{ address: string }>(
      'SELECT address FROM known_addresses WHERE user_id = :u AND last_seen_at >= :since',
      { u: userId, since: now() - KNOWN_ADDRESS_TTL_MS },
    )
    .map((r) => r.address)
}

/** Run at start and daily: a session that is never used again would otherwise stay forever, as would an address. */
export function purgeExpiredSessions(db: Db): number {
  db.run('DELETE FROM known_addresses WHERE last_seen_at < :since', { since: now() - KNOWN_ADDRESS_TTL_MS })
  return db.run('DELETE FROM sessions WHERE expires_at < :t', { t: now() }).changes
}
