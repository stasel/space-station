import type { IncomingMessage } from 'node:http'
import type {} from '@fastify/cookie'
import type { CreateFastifyContextOptions } from '@trpc/server/adapters/fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { App } from '#/app.ts'
import { checkSameOrigin } from '#/auth/guards.ts'
import { COOKIE_PLAIN, COOKIE_SECURE, SESSION_TTL_MS, validateSession } from '#/auth/sessions.ts'
import { type SessionSocket, trackSessionSocket } from '#/auth/socket-registry.ts'
import type { Context } from './init.ts'

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const k = part.slice(0, eq).trim()
    const v = part.slice(eq + 1).trim()
    if (!(k in out)) {
      try {
        out[k] = decodeURIComponent(v)
      } catch {
        out[k] = v
      }
    }
  }
  return out
}

/**
 * Second line of defence behind the onRequest guard: a WebSocket gets no session unless its Origin is the panel
 * itself. Only the raw request is at hand here, which doesn't tell http from https, so either scheme passes.
 */
function sameOriginSocket(raw: IncomingMessage): boolean {
  return checkSameOrigin(raw.headers, 'http') === null || checkSameOrigin(raw.headers, 'https') === null
}

export function createContextFactory(app: App) {
  return ({ req, res }: CreateFastifyContextOptions): Context => {
    // HTTP requests arrive as FastifyRequest; WebSocket connections as the raw IncomingMessage.
    const isHttp = typeof (req as FastifyRequest).routeOptions === 'object'
    const raw: IncomingMessage = isHttp ? (req as FastifyRequest).raw : (req as unknown as IncomingMessage)
    const cookies = parseCookieHeader(raw.headers.cookie)
    const token = cookies[COOKIE_SECURE] ?? cookies[COOKIE_PLAIN] ?? null
    const user = isHttp || sameOriginSocket(raw) ? validateSession(app.db, token ?? undefined) : null
    // a WebSocket keeps this session until it closes: track it, so ending the session closes it too
    if (user && !isHttp) trackSessionSocket(app, user.tokenHash, res as unknown as SessionSocket)
    const secure = isHttp ? (req as FastifyRequest).protocol === 'https' : false
    const reply = isHttp ? (res as FastifyReply) : null
    // The server slid the session's expiry; the cookie's Max-Age was fixed when it was set, so send it again.
    // A later setSessionCookie or clearSessionCookies in this request (login, logout) replaces this one.
    if (user?.renewed && reply && token) setSessionCookie(reply, token, secure)
    return {
      app,
      user,
      token: user ? token : null,
      ip: isHttp ? (req as FastifyRequest).ip : (raw.socket.remoteAddress ?? ''),
      userAgent: String(raw.headers['user-agent'] ?? ''),
      secure,
      reply,
    }
  }
}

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
