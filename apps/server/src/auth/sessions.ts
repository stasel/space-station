import { createHash, randomBytes } from 'node:crypto'
import { type Db, now } from '#/db/sqlite.ts'

export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000
const TOUCH_EVERY_MS = 60_000

export const COOKIE_PLAIN = 'space_station_session'
/** Over HTTPS: host-only, Secure, Path=/; cannot be set or shadowed by other subdomains. */
export const COOKIE_SECURE = '__Host-space_station_session'

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

export interface SessionUser {
  userId: string
  username: string
  tokenHash: string
}

export interface ValidSession extends SessionUser {
  /** The expiry just slid forward: an HTTP response should re-send the cookie, whose Max-Age is fixed when set. */
  renewed: boolean
}

export function createSession(db: Db, userId: string, ip: string, userAgent: string): string {
  const token = randomBytes(32).toString('base64url')
  const t = now()
  db.run(
    `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at, ip, user_agent)
     VALUES (:h, :u, :t, :t, :e, :ip, :ua)`,
    { h: hashToken(token), u: userId, t, e: t + SESSION_TTL_MS, ip, ua: userAgent.slice(0, 256) },
  )
  return token
}

export function validateSession(db: Db, token: string | undefined): ValidSession | null {
  if (!token || token.length > 128) return null
  const h = hashToken(token)
  const row = db.get<{ user_id: string; username: string; last_seen_at: number; expires_at: number }>(
    `SELECT s.user_id, u.username, s.last_seen_at, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = :h`,
    { h },
  )
  const t = now()
  if (!row) return null
  if (row.expires_at < t) {
    db.run('DELETE FROM sessions WHERE token_hash = :h', { h })
    return null
  }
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
  db.run('DELETE FROM sessions WHERE token_hash = :h', { h: hashToken(token) })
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

/** Run at start and daily: a session that is never used again would otherwise stay forever. */
export function purgeExpiredSessions(db: Db): number {
  return db.run('DELETE FROM sessions WHERE expires_at < :t', { t: now() }).changes
}
