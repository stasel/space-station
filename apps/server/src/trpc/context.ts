import type { IncomingMessage } from 'node:http'
import type {} from '@fastify/cookie'
import { SESSION_KEY_HEADER, SESSION_KEY_PARAM } from '@space-station/shared'
import type { CreateFastifyContextOptions } from '@trpc/server/adapters/fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { App } from '#/app.ts'
import { checkSameOrigin } from '#/auth/guards.ts'
import {
  COOKIE_PLAIN,
  COOKIE_SECURE,
  NO_CREDENTIALS,
  rememberAddress,
  SESSION_TTL_MS,
  sessionCredentials,
  validateSession,
} from '#/auth/sessions.ts'
import { type SessionSocket, trackSessionSocket } from '#/auth/socket-registry.ts'
import type { Context } from './init.ts'

/**
 * Second line of defence behind the onRequest guard: a WebSocket gets no session unless its Origin is the panel
 * itself. Only the raw request is at hand here, which doesn't tell http from https, so either scheme passes.
 */
function sameOriginSocket(raw: IncomingMessage): boolean {
  return checkSameOrigin(raw.headers, 'http') === null || checkSameOrigin(raw.headers, 'https') === null
}

/** A header's one value: a repeated header is no value at all. */
function headerValue(v: string | string[] | undefined): string | undefined {
  return typeof v === 'string' ? v : undefined
}

export function createContextFactory(app: App) {
  return ({ req, res, info }: CreateFastifyContextOptions): Context => {
    // HTTP requests arrive as FastifyRequest; WebSocket connections as the raw IncomingMessage.
    const isHttp = typeof (req as FastifyRequest).routeOptions === 'object'
    const raw: IncomingMessage = isHttp ? (req as FastifyRequest).raw : (req as unknown as IncomingMessage)
    // The session key (packages/shared/src/session.ts): a header over HTTP, a connection parameter on the WebSocket
    // (sent in its first message, never in the URL). tRPC also reads connection parameters from an HTTP request's
    // query string; a key there is ignored, so it never ends up in a URL.
    const key = isHttp
      ? headerValue(raw.headers[SESSION_KEY_HEADER])
      : (info?.connectionParams?.[SESSION_KEY_PARAM] ?? undefined)
    const found = sessionCredentials(raw.headers.cookie, key)
    const user = isHttp || sameOriginSocket(raw) ? validateSession(app.db, found) : null
    const credentials = user ? found : NO_CREDENTIALS
    // a WebSocket keeps this session until it closes: track it, so ending the session closes it too
    if (user && !isHttp) trackSessionSocket(app, user.tokenHash, res as unknown as SessionSocket)
    const secure = isHttp ? (req as FastifyRequest).protocol === 'https' : false
    const reply = isHttp ? (res as FastifyReply) : null
    // The server slid the session's expiry; the cookie's Max-Age was fixed when it was set, so send it again, as the
    // cookie it came in. A later setSessionCookie or clearSessionCookies in this request (login, logout) replaces it.
    if (user?.renewed && reply && credentials.token)
      setSessionCookie(reply, credentials.token, !credentials.plain)
    const ip = isHttp ? (req as FastifyRequest).ip : (raw.socket.remoteAddress ?? '')
    // the address a session is in use from stays known to the sign-in limits (auth/sessions.ts knownAddresses). Over
    // HTTP only: there the address is the client's through the trusted proxy too, a WebSocket's is the proxy's own
    if (user?.renewed && isHttp) rememberAddress(app.db, user.userId, ip)
    return {
      app,
      user,
      token: credentials.token ?? null,
      credentials,
      ip,
      userAgent: String(raw.headers['user-agent'] ?? ''),
      secure,
      reply,
    }
  }
}

/** Sets the session cookie: `__Host-` and Secure for a session signed in over HTTPS, the plain one otherwise. */
export function setSessionCookie(reply: FastifyReply, token: string, secure: boolean): void {
  const opts = { path: '/', httpOnly: true, sameSite: 'strict' as const, maxAge: SESSION_TTL_MS / 1000 }
  if (secure) {
    reply.setCookie(COOKIE_SECURE, token, { ...opts, secure: true })
    reply.clearCookie(COOKIE_PLAIN, { path: '/' })
  } else {
    reply.setCookie(COOKIE_PLAIN, token, opts)
  }
}

export function clearSessionCookies(reply: FastifyReply, secure: boolean): void {
  reply.clearCookie(COOKIE_PLAIN, { path: '/' })
  if (secure) reply.clearCookie(COOKIE_SECURE, { path: '/', secure: true })
}
