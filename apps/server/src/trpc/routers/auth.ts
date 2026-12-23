import { z } from 'zod'
import { addressKey, RateLimiter, WorkLimiter } from '#/auth/guards.ts'
import { dummyPasswordHash, hashPassword, verifyPassword } from '#/auth/password.ts'
import {
  createSession,
  deleteOtherSessions,
  deleteSession,
  knownAddresses,
  listSessions,
} from '#/auth/sessions.ts'
import { closeEndedSessionSockets } from '#/auth/socket-registry.ts'
import { themeColor } from '#/core/theme.ts'
import { audit } from '#/db/audit.ts'
import { now } from '#/db/sqlite.ts'
import { newId } from '#/ids.ts'
import { clearSessionCookies, setSessionCookie } from '../context.ts'
import { type Context, fail, protectedProcedure, publicProcedure, router } from '../init.ts'

const usernameSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[A-Za-z0-9._@-]+$/, 'Letters, digits and . _ @ -')
const passwordSchema = z.string().min(10, 'Use at least 10 characters').max(512)

// Sign-in limits. Addresses are counted by addressKey (an IPv6 address by its /64). Per address: 10 attempts
// a minute. Per account and address: 20 in 15 minutes. Per account from everywhere: once more than 20
// attempts in 15 minutes came from at least 3 addresses the account doesn't know, it takes sign-ins only from
// the ones it knows (it signed in or used Space station from them in the last 30 days: knownAddresses) until
// the window ends. So guessing a password gets at most 40 tries per 15 minutes in all (two addresses at their
// own 20 each), however many addresses there are, while one address alone, held to its own 20, can never lock
// the others out, and the admin's own devices still get in (their attempts don't count towards that lock).
// Names that are no account count in limiters of their own, so a flood of made-up names can't push a real
// account's counts out of their maps. Only a few password checks run at once (each argon2id takes 64 MiB and
// one of libuv's 4 threads), so a flood of sign-ins can't starve the rest of the panel. The limits are in
// memory: a restart clears them.
const ACCOUNT_WINDOW_MS = 15 * 60_000
const attemptsByIp = new RateLimiter(10, 60_000)
const attemptsByAccountIp = new RateLimiter(20, ACCOUNT_WINDOW_MS)
const attemptsByUnknownAccountIp = new RateLimiter(20, ACCOUNT_WINDOW_MS)
const attemptsByAccount = new RateLimiter(20, ACCOUNT_WINDOW_MS, { minSources: 3 })
const attemptsByUnknownAccount = new RateLimiter(20, ACCOUNT_WINDOW_MS, { minSources: 3 })
const passwordChecks = new WorkLimiter(2, 16)
/** Guesses at the current password, to change it: per session, as only a signed-in admin gets that far. */
const attemptsBySession = new RateLimiter(10, 15 * 60_000)

function refuseIf(wait: number): void {
  if (wait > 0) fail(`Too many attempts. Try again in ${wait}s`, 'TOO_MANY_REQUESTS')
}

/**
 * The address first: an attempt it refuses never reaches the account's limits, so it can't use them up. Returns
 * whether the address is one of the account's known ones: such a sign-in is never refused for the account's sake.
 */
function limitLogin(ctx: Context, account: string, userId: string | undefined): { known: boolean } {
  const address = addressKey(ctx.ip)
  refuseIf(attemptsByIp.hit(address))
  // an address key never contains a space, so the key is unambiguous
  refuseIf((userId ? attemptsByAccountIp : attemptsByUnknownAccountIp).hit(`${address} ${account}`))
  const known =
    userId !== undefined && knownAddresses(ctx.app.db, userId).some((a) => addressKey(a) === address)
  // a known address is never refused for the account's sake, and its attempts don't count towards that refusal
  if (!known) refuseIf((userId ? attemptsByAccount : attemptsByUnknownAccount).hit(account, address))
  return { known }
}

/** A new session for a sign-in, its cookie, and its session key when it was over plain HTTP (else null). */
function signIn(ctx: Context, userId: string): string | null {
  const { token, key } = createSession(ctx.app.db, userId, ctx.ip, ctx.userAgent, { bound: !ctx.secure })
  if (ctx.reply) setSessionCookie(ctx.reply, token, ctx.secure)
  return key
}

function passwordHash(ctx: Context, userId: string): string | undefined {
  return ctx.app.db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = :id', {
    id: userId,
  })?.password_hash
}

function userCount(ctx: Context): number {
  return ctx.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n ?? 0
}

export const authRouter = router({
  state: publicProcedure.query(({ ctx }) => ({
    needsSetup: userCount(ctx) === 0,
    user: ctx.user ? { username: ctx.user.username } : null,
    // public like the rest: only a preset's name, so the sign-in page has the same colour
    theme: themeColor(ctx.app),
  })),

  setup: publicProcedure
    .input(z.object({ token: z.string().max(200), username: usernameSchema, password: passwordSchema }))
    .mutation(async ({ ctx, input }) => {
      // before the limiter: once the account exists, setup is refused for nothing, and fills no limiter
      if (userCount(ctx) > 0) fail('The admin account already exists', 'FORBIDDEN')
      refuseIf(attemptsByIp.hit(addressKey(ctx.ip)))
      if (!ctx.app.setupToken.verify(input.token))
        fail("Wrong setup token. Copy it from Space station's log", 'FORBIDDEN')
      const hash = await hashPassword(input.password)
      const id = newId()
      const t = now()
      ctx.app.db.tx(() => {
        if (userCount(ctx) > 0) fail('The admin account already exists', 'FORBIDDEN')
        ctx.app.db.run(
          'INSERT INTO users (id, username, password_hash, created_at, updated_at) VALUES (:id, :u, :h, :t, :t)',
          {
            id,
            u: input.username,
            h: hash,
            t,
          },
        )
      })
      ctx.app.setupToken.consume()
      const sessionKey = signIn(ctx, id)
      audit(ctx.app.db, { actor: input.username, action: 'auth.setup', ip: ctx.ip })
      return { username: input.username, sessionKey }
    }),

  login: publicProcedure
    // trimmed here, so the per-account limit and the lookup (COLLATE NOCASE) see the same name
    .input(z.object({ username: z.string().trim().max(64), password: z.string().max(512) }))
    .mutation(async ({ ctx, input }) => {
      const account = input.username.toLowerCase()
      const user = ctx.app.db.get<{ id: string; username: string; password_hash: string }>(
        'SELECT id, username, password_hash FROM users WHERE username = :u',
        { u: input.username },
      )
      const { known } = limitLogin(ctx, account, user?.id)
      const ok = await passwordChecks.run(
        async () => verifyPassword(input.password, user?.password_hash ?? (await dummyPasswordHash())),
        { priority: known },
      )
      if (ok === null) fail('Too many sign-ins at once. Try again in a few seconds', 'TOO_MANY_REQUESTS')
      // The check takes a while and may have waited in line: a password changed meanwhile signed every other session
      // out, so the old one must not start a new session now. Nothing is awaited from here to signIn.
      if (!user || !ok || passwordHash(ctx, user.id) !== user.password_hash) {
        audit(ctx.app.db, { actor: input.username.slice(0, 64), action: 'auth.login_failed', ip: ctx.ip })
        fail('Wrong username or password', 'UNAUTHORIZED')
      }
      // the address's own limits start over; the account's doesn't, or each success would give an attacker 20 more
      const address = addressKey(ctx.ip)
      attemptsByIp.reset(address)
      attemptsByAccountIp.reset(`${address} ${account}`)
      const sessionKey = signIn(ctx, user.id)
      audit(ctx.app.db, { actor: user.username, action: 'auth.login', ip: ctx.ip })
      return { username: user.username, sessionKey }
    }),

  logout: protectedProcedure.mutation(({ ctx }) => {
    if (ctx.token) deleteSession(ctx.app.db, ctx.token)
    closeEndedSessionSockets(ctx.app)
    if (ctx.reply) clearSessionCookies(ctx.reply, ctx.secure)
    return { ok: true }
  }),

  changePassword: protectedProcedure
    .input(z.object({ current: z.string().max(512), next: passwordSchema }))
    .mutation(async ({ ctx, input }) => {
      refuseIf(attemptsBySession.hit(ctx.user.tokenHash))
      const checked = passwordHash(ctx, ctx.user.userId)
      if (!checked || !(await verifyPassword(input.current, checked)))
        fail('The current password is wrong', 'FORBIDDEN')
      // Checking and hashing take a while: another change may have landed meanwhile, and `current` was not checked
      // against what it set. Only the password that was checked is replaced.
      const { changes } = ctx.app.db.run(
        'UPDATE users SET password_hash = :h, updated_at = :t WHERE id = :id AND password_hash = :checked',
        { h: await hashPassword(input.next), t: now(), id: ctx.user.userId, checked },
      )
      if (changes === 0) fail('The password was changed meanwhile, so this change was not made', 'CONFLICT')
      const revoked = deleteOtherSessions(ctx.app.db, ctx.user.userId, ctx.user.tokenHash)
      closeEndedSessionSockets(ctx.app)
      audit(ctx.app.db, {
        actor: ctx.user.username,
        action: 'auth.password_changed',
        detail: `${revoked} other sessions signed out`,
        ip: ctx.ip,
      })
      return { revoked }
    }),

  sessions: protectedProcedure.query(({ ctx }) =>
    listSessions(ctx.app.db, ctx.user.userId).map((s) => ({
      current: s.token_hash === ctx.user.tokenHash,
      createdAt: s.created_at,
      lastSeenAt: s.last_seen_at,
      ip: s.ip,
      userAgent: s.user_agent,
    })),
  ),

  revokeOtherSessions: protectedProcedure.mutation(({ ctx }) => {
    const revoked = deleteOtherSessions(ctx.app.db, ctx.user.userId, ctx.user.tokenHash)
    closeEndedSessionSockets(ctx.app)
    audit(ctx.app.db, {
      actor: ctx.user.username,
      action: 'auth.sessions_revoked',
      detail: String(revoked),
      ip: ctx.ip,
    })
    return { revoked }
  }),
})
