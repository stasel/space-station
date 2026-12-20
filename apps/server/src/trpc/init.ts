import { initTRPC, TRPCError } from '@trpc/server'
import type { FastifyReply } from 'fastify'
import { ZodError } from 'zod'
import { type App, DockerUnavailableError } from '#/app.ts'
import { type SessionCredentials, type SessionUser, validateSession } from '#/auth/sessions.ts'

export interface Context {
  app: App
  user: SessionUser | null
  /** The session token from the cookie (to log out or keep this session). */
  token: string | null
  /**
   * What the request signed in with: the cookie, and the session key of a plain-HTTP session. A WebSocket checks it
   * again on every call; without it (a context made by hand) nobody is signed in there.
   */
  credentials?: SessionCredentials
  ip: string
  userAgent: string
  /** Whether the browser reached the panel over HTTPS (through Caddy). */
  secure: boolean
  /** Only present for HTTP requests: null marks a call over the WebSocket (where cookies can't be set). */
  reply: FastifyReply | null
}

const t = initTRPC.context<Context>().create({
  errorFormatter({ shape, error }) {
    const cause = error.cause
    return {
      ...shape,
      data: {
        ...shape.data,
        stack: undefined,
        issues:
          cause instanceof ZodError
            ? cause.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }))
            : null,
      },
    }
  },
})

export const router = t.router
export const middleware = t.middleware
export const publicProcedure = t.procedure.use(async ({ ctx, type, next }) => {
  // Queries and mutations go over HTTP, where every request is authenticated afresh. Subscriptions go over the
  // WebSocket (no reply), whose sockets are tracked and closed when their session ends.
  const overWebSocket = ctx.reply === null
  if (overWebSocket !== (type === 'subscription'))
    throw new TRPCError({
      code: 'METHOD_NOT_SUPPORTED',
      message: overWebSocket ? 'Queries and mutations go over HTTP' : 'Subscriptions go over the WebSocket',
    })
  const result = await next()
  if (!result.ok && result.error.cause instanceof DockerUnavailableError)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `Docker is unavailable: ${result.error.cause.message}`,
    })
  return result
})

export const protectedProcedure = publicProcedure.use(({ ctx, next }) => {
  const user = ctx.reply === null ? currentSocketSession(ctx) : ctx.user
  if (!user) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Sign in first' })
  return next({ ctx: { ...ctx, user } })
})

/** A WebSocket's session was checked when it connected; on every call, check that it still exists. */
function currentSocketSession(ctx: Context): SessionUser | null {
  if (!ctx.user || !ctx.credentials) return null
  const user = validateSession(ctx.app.db, ctx.credentials)
  return user?.tokenHash === ctx.user.tokenHash ? user : null
}

/** A user-facing validation or state error. */
export function fail(message: string, code: TRPCError['code'] = 'BAD_REQUEST'): never {
  throw new TRPCError({ code, message })
}

export function notFound(what: string): never {
  throw new TRPCError({ code: 'NOT_FOUND', message: `${what} not found` })
}
