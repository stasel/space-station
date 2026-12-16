import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec } from '@space-station/shared'
import type { CreateFastifyContextOptions } from '@trpc/server/adapters/fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { hashPassword } from '#/auth/password.ts'
import { COOKIE_PLAIN, COOKIE_SECURE, createSession, SESSION_TTL_MS } from '#/auth/sessions.ts'
import { closeEndedSessionSockets, SESSION_ENDED_CLOSE_CODE } from '#/auth/socket-registry.ts'
import { type Panel, startPanel } from '#/bootstrap.ts'
import { loadConfig } from '#/config.ts'
import { storeSpec } from '#/core/specs.ts'
import { HSTS } from '#/http/server.ts'
import { newId } from '#/ids.ts'
import { createContextFactory } from '#/trpc/context.ts'

const SETUP_TOKEN = 'http-auth-test-setup-token'
const PASSWORD = 'http-auth-password-1'
/** Another service on the same IP: same-site, so the browser sends the panel's cookie along. */
const FOREIGN = 'http://127.0.0.1:8080'

interface TestPanel {
  panel: Panel
  dir: string
  /** host:port, as browsers send it in Host */
  host: string
  origin: string
  userId: string
  /** The cookie of the session that setup signed in. */
  cookie: string
}

/** A real panel on a random port with its own data dir; its Docker endpoint doesn't exist, so Docker is never used. */
async function boot(username: string): Promise<TestPanel> {
  const dir = mkdtempSync(join(tmpdir(), 'panel-http-auth-'))
  const cfg = loadConfig({
    NODE_ENV: 'test',
    SPACE_STATION_DATA_DIR: dir,
    SPACE_STATION_HOST: '127.0.0.1',
    SPACE_STATION_PORT: '0',
    SPACE_STATION_LOG_LEVEL: 'silent',
    SPACE_STATION_DOCKER_HOST: `unix://${join(dir, 'no-docker.sock')}`,
  })
  const panel = await startPanel(cfg, { setupToken: SETUP_TOKEN, retryDocker: false })
  const origin = panel.url
  const host = new URL(origin).host
  const res = await panel.fastify.inject({
    method: 'POST',
    url: '/api/trpc/auth.setup',
    headers: { host, origin, 'content-type': 'application/json' },
    payload: JSON.stringify({ token: SETUP_TOKEN, username, password: PASSWORD }),
  })
  expect(res.statusCode).toBe(200)
  const token = res.cookies.find((c) => c.name === COOKIE_PLAIN)?.value ?? ''
  const userId = panel.app.db.get<{ id: string }>('SELECT id FROM users')?.id ?? ''
  return { panel, dir, host, origin, userId, cookie: `${COOKIE_PLAIN}=${token}` }
}

async function shutdown(p: TestPanel | undefined): Promise<void> {
  if (!p) return
  await p.panel.close()
  rmSync(p.dir, { recursive: true, force: true })
}

/** A second session for the same user, as another browser would have. */
function newSession(p: TestPanel): { token: string; cookie: string; tokenHash: string } {
  const token = createSession(p.panel.app.db, p.userId, '127.0.0.1', 'test')
  return {
    token,
    cookie: `${COOKIE_PLAIN}=${token}`,
    tokenHash: createHash('sha256').update(token).digest('hex'),
  }
}

/** Another account with PASSWORD, straight into the database (setup only ever creates the first). */
async function addUser(p: TestPanel, username: string): Promise<void> {
  p.panel.app.db.run(
    'INSERT INTO users (id, username, password_hash, created_at, updated_at) VALUES (:id, :u, :h, 0, 0)',
    { id: newId(), u: username, h: await hashPassword(PASSWORD) },
  )
}

const port = (p: TestPanel) => Number(new URL(p.origin).port)

function sessionCount(p: TestPanel): number {
  return p.panel.app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions')?.n ?? 0
}

interface PostOptions {
  cookie?: string
  /** null: no Origin header */
  origin?: string | null
  ip?: string
  contentType?: string
  payload?: string | Buffer
  headers?: Record<string, string>
}

function post(p: TestPanel, url: string, o: PostOptions = {}) {
  const headers: Record<string, string> = {
    host: p.host,
    'content-type': o.contentType ?? 'application/json',
    ...o.headers,
  }
  if (o.origin !== null) headers.origin = o.origin ?? p.origin
  if (o.cookie) headers.cookie = o.cookie
  return p.panel.fastify.inject({
    method: 'POST',
    url,
    headers,
    remoteAddress: o.ip,
    payload: o.payload ?? '{}',
  })
}

function get(p: TestPanel, url: string, o: Pick<PostOptions, 'cookie' | 'ip' | 'headers'> = {}) {
  const headers: Record<string, string> = { host: p.host, ...o.headers }
  if (o.cookie) headers.cookie = o.cookie
  return p.panel.fastify.inject({ method: 'GET', url, headers, remoteAddress: o.ip })
}

/** Writes a raw HTTP/1.1 request and returns the response status. */
function rawStatus(p: TestPanel, head: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port(p), '127.0.0.1', () => socket.write(`${head}\r\n\r\n`))
    let data = ''
    socket.on('data', (chunk) => {
      data += chunk.toString('latin1')
      if (!data.includes('\r\n')) return
      socket.destroy()
      resolve(Number(data.split(' ')[1]))
    })
    socket.on('error', reject)
  })
}

/** Sends a WebSocket upgrade request and returns the status it got (101 when it was accepted). */
function upgradeStatus(p: TestPanel, path: string, headers: string): Promise<number> {
  const key = randomBytes(16).toString('base64')
  return rawStatus(
    p,
    `GET ${path} HTTP/1.1\r\nHost: ${p.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
      `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}${headers}`,
  )
}

/** Streams a chunked multipart body of `mib` MiB; returns the status and how many MiB were sent before it came. */
function upload(p: TestPanel, path: string, mib: number): Promise<{ status: number; sentMib: number }> {
  return new Promise((resolve, reject) => {
    let sentMib = 0
    let answered = false
    const headers = { host: p.host, origin: p.origin, 'content-type': 'multipart/form-data; boundary=x' }
    const req = request({ host: '127.0.0.1', port: port(p), method: 'POST', path, headers }, (res) => {
      answered = true
      res.resume()
      resolve({ status: res.statusCode ?? 0, sentMib })
      req.destroy()
    })
    req.on('error', (err) => {
      if (!answered) reject(err)
    })
    const chunk = Buffer.alloc(1024 * 1024, 'a')
    const pump = (): void => {
      while (!answered && sentMib < mib) {
        sentMib++
        if (!req.write(chunk)) {
          req.once('drain', pump)
          return
        }
      }
      if (!answered) req.end()
    }
    req.write('--x\r\nContent-Disposition: form-data; name="username"\r\n\r\n')
    pump()
  })
}

interface TrpcMessage {
  id: number
  result?: { type: string; data?: unknown }
  error?: { message: string; data?: { code?: string } }
}

interface TestSocket {
  call(id: number, method: 'query' | 'mutation' | 'subscription', path: string): Promise<TrpcMessage>
  /** Resolves with the close code once the server or the test closed the socket. */
  closed: Promise<number>
  close(): void
}

const openSockets = new Set<TestSocket>()

async function openSocket(p: TestPanel, cookie: string): Promise<TestSocket> {
  const ws = new WebSocket(`ws://${p.host}/api/trpc`, { headers: { cookie, origin: p.origin } })
  const answers = new Map<number, TrpcMessage>()
  const waiting = new Map<number, (m: TrpcMessage) => void>()
  ws.addEventListener('message', (e) => {
    const text = String(e.data)
    if (text === 'PING') ws.send('PONG')
    if (text === 'PING' || text === 'PONG') return
    const m = JSON.parse(text) as TrpcMessage
    if (m.result?.type === 'started') return
    const wake = waiting.get(m.id)
    if (wake) {
      waiting.delete(m.id)
      wake(m)
    } else answers.set(m.id, m)
  })
  const closed = new Promise<number>((resolve) => ws.addEventListener('close', (e) => resolve(e.code)))
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve())
    ws.addEventListener('error', () => reject(new Error('the WebSocket was refused')))
  })
  const socket: TestSocket = {
    call(id, method, path) {
      ws.send(JSON.stringify({ id, method, params: { path } }))
      return new Promise((resolve) => {
        const early = answers.get(id)
        if (early) resolve(early)
        else waiting.set(id, resolve)
      })
    },
    closed,
    close: () => ws.close(),
  }
  openSockets.add(socket)
  return socket
}

/** The first answer of events.changes: the socket is signed in and subscribed. */
const SUBSCRIBED = { kind: 'system' }

describe('request guard', () => {
  let p: TestPanel
  beforeAll(async () => {
    p = await boot('operator')
  })
  afterAll(async () => {
    for (const s of openSockets) s.close()
    await shutdown(p)
  })

  it('blocks cross-origin changes however the path is spelled', async () => {
    newSession(p)
    // the router decodes all of these to /api/trpc/auth.revokeOtherSessions
    for (const url of [
      '/api/trpc/auth.revokeOtherSessions',
      '/%61pi/trpc/auth.revokeOtherSessions',
      '/ap%69/trpc/auth.revokeOtherSessions',
      '/a%70i/trpc/auth.revokeOtherSessions',
      '/%61%70%69/%74rpc/auth.revokeOtherSessions',
    ]) {
      expect((await post(p, url, { cookie: p.cookie, origin: FOREIGN })).statusCode, url).toBe(403)
      expect((await post(p, url, { cookie: p.cookie, origin: null })).statusCode, url).toBe(403)
    }
    // a form post needs no CORS preflight
    const form = await post(p, '/%61pi/trpc/auth.revokeOtherSessions', {
      cookie: p.cookie,
      origin: FOREIGN,
      contentType: 'multipart/form-data; boundary=x',
      payload: '--x--\r\n',
    })
    expect(form.statusCode).toBe(403)
    expect(sessionCount(p)).toBe(2)

    const own = await post(p, '/api/trpc/auth.revokeOtherSessions', { cookie: p.cookie })
    expect(own.statusCode).toBe(200)
    expect(own.json()).toEqual({ result: { data: { revoked: 1 } } })
    expect(sessionCount(p)).toBe(1)
  })

  it('refuses WebSocket upgrades from other origins on every path', async () => {
    const cookie = `\r\nCookie: ${p.cookie}`
    for (const path of [
      '/api/trpc',
      '/%61pi/trpc',
      '/ap%69/trpc',
      '/elsewhere',
      '/api/services/svc_0000000001/terminal?cols=80&rows=24',
    ]) {
      expect(await upgradeStatus(p, path, `${cookie}\r\nOrigin: ${FOREIGN}`), path).toBe(403)
      expect(await upgradeStatus(p, path, cookie), path).toBe(403)
    }
    expect(await upgradeStatus(p, '/api/trpc', `${cookie}\r\nOrigin: ${p.origin}`)).toBe(101)
  })

  it('rejects request targets that are not a plain path', async () => {
    const common = `Host: ${p.host}\r\nOrigin: ${FOREIGN}\r\nCookie: ${p.cookie}`
    const target = `http://${p.host}/api/trpc`
    const key = randomBytes(16).toString('base64')
    const change = `POST ${target}/auth.revokeOtherSessions HTTP/1.1\r\n${common}\r\nConnection: close`
    expect(await rawStatus(p, `${change}\r\nContent-Type: application/json\r\nContent-Length: 0`)).toBe(400)
    const upgrade = `GET ${target} HTTP/1.1\r\n${common}\r\nConnection: Upgrade\r\nUpgrade: websocket`
    expect(await rawStatus(p, `${upgrade}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}`)).toBe(
      400,
    )
    expect(await rawStatus(p, `GET /api/health HTTP/1.1\r\nHost: ${p.host}\r\nConnection: close`)).toBe(200)
  })

  it('caps multipart bodies at 2 MiB before reading them all', async () => {
    const multipart = await upload(p, '/api/trpc/auth.login', 64)
    expect(multipart.status).toBe(413)
    expect(multipart.sentMib).toBeLessThan(64)
    const big = 'a'.repeat(3 * 1024 * 1024)
    const json = await post(p, '/api/trpc/auth.login', { payload: JSON.stringify({ username: big }) })
    expect(json.statusCode).toBe(413)
  })

  it('gives a WebSocket from another origin no session', () => {
    const createContext = createContextFactory(p.panel.app)
    const contextFor = (origin: string) =>
      createContext({
        req: { headers: { host: p.host, origin, cookie: p.cookie }, socket: { remoteAddress: '127.0.0.1' } },
        // closed already, so it isn't tracked
        res: { readyState: 3, close() {}, once() {} },
      } as unknown as CreateFastifyContextOptions)
    expect(contextFor(FOREIGN).user).toBeNull()
    expect(contextFor(p.origin).user?.userId).toBe(p.userId)
  })
})

describe('WebSocket sessions', () => {
  let p: TestPanel
  beforeAll(async () => {
    p = await boot('operator')
  })
  afterAll(async () => {
    for (const s of openSockets) s.close()
    await shutdown(p)
  })

  it('carries subscriptions only; queries and mutations go over HTTP', async () => {
    const ws = await openSocket(p, p.cookie)
    expect((await ws.call(1, 'subscription', 'events.changes')).result?.data).toEqual(SUBSCRIBED)
    for (const [id, method, path] of [
      [2, 'query', 'auth.sessions'],
      [3, 'mutation', 'auth.revokeOtherSessions'],
      [4, 'query', 'auth.state'],
    ] as const)
      expect((await ws.call(id, method, path)).error?.data?.code, path).toBe('METHOD_NOT_SUPPORTED')
    const sse = await p.panel.fastify.inject({
      method: 'GET',
      url: '/api/trpc/events.changes',
      headers: { host: p.host, cookie: p.cookie, accept: 'text/event-stream' },
    })
    expect(sse.body).toContain('METHOD_NOT_SUPPORTED')
    expect(sse.body).not.toContain('"system"')
    ws.close()
  })

  it('closes the sockets of sessions signed out elsewhere, and only those', async () => {
    const own = await openSocket(p, p.cookie)
    const other = newSession(p)
    const ws = await openSocket(p, other.cookie)
    expect((await ws.call(1, 'subscription', 'events.changes')).result?.data).toEqual(SUBSCRIBED)
    expect((await post(p, '/api/trpc/auth.revokeOtherSessions', { cookie: p.cookie })).statusCode).toBe(200)
    expect(await ws.closed).toBe(SESSION_ENDED_CLOSE_CODE)
    expect((await own.call(1, 'subscription', 'events.changes')).result?.data).toEqual(SUBSCRIBED)
    own.close()
  })

  it('closes the sockets of other sessions when the password changes', async () => {
    const other = newSession(p)
    const ws = await openSocket(p, other.cookie)
    const res = await post(p, '/api/trpc/auth.changePassword', {
      cookie: p.cookie,
      payload: JSON.stringify({ current: PASSWORD, next: 'http-auth-password-2' }),
    })
    expect(res.statusCode).toBe(200)
    expect(await ws.closed).toBe(SESSION_ENDED_CLOSE_CODE)
  })

  it("closes a session's own sockets when it signs out", async () => {
    const session = newSession(p)
    const ws = await openSocket(p, session.cookie)
    expect((await ws.call(1, 'subscription', 'events.changes')).result?.data).toEqual(SUBSCRIBED)
    expect((await post(p, '/api/trpc/auth.logout', { cookie: session.cookie })).statusCode).toBe(200)
    expect(await ws.closed).toBe(SESSION_ENDED_CLOSE_CODE)
  })

  it('re-checks the session on every call and sweeps sockets whose session expired', async () => {
    const session = newSession(p)
    const ws = await openSocket(p, session.cookie)
    expect((await ws.call(1, 'subscription', 'events.changes')).result?.data).toEqual(SUBSCRIBED)
    p.panel.app.db.run('UPDATE sessions SET expires_at = 0 WHERE token_hash = :h', { h: session.tokenHash })
    expect((await ws.call(2, 'subscription', 'events.changes')).error?.data?.code).toBe('UNAUTHORIZED')
    expect(closeEndedSessionSockets(p.panel.app)).toBe(1)
    expect(await ws.closed).toBe(SESSION_ENDED_CLOSE_CODE)
  })
})

/** Opens a service's terminal and waits for the server to close it: the messages it sent first, and the close code. */
async function terminalAnswer(
  p: TestPanel,
  path: string,
  cookie: string,
): Promise<{ messages: unknown[]; code: number }> {
  const ws = new WebSocket(`ws://${p.host}${path}`, { headers: { cookie, origin: p.origin } })
  const messages: unknown[] = []
  ws.addEventListener('message', (e) => messages.push(JSON.parse(String(e.data))))
  const code = await new Promise<number>((resolve) => ws.addEventListener('close', (e) => resolve(e.code)))
  return { messages, code }
}

describe('terminal socket', () => {
  // The checks before any Docker call (http/terminal.ts): this panel has no Docker, so a terminal never opens. The
  // shell itself is test/docker/terminal.test.ts.
  let p: TestPanel
  let deployed: string
  let undeployed: string
  beforeAll(async () => {
    p = await boot('operator')
    const { db, box } = p.panel.app
    db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :s, :s, 0, 0)', {
      id: 'prj_0000000001',
      s: 'shop',
    })
    const service = (id: string, slug: string) =>
      db.run(
        `INSERT INTO services (id, project_id, slug, name, created_at, updated_at)
         VALUES (:id, 'prj_0000000001', :slug, :slug, 0, 0)`,
        { id, slug },
      )
    deployed = 'svc_0000000001'
    undeployed = 'svc_0000000002'
    service(deployed, 'web')
    service(undeployed, 'worker')
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, container_id, created_at)
       VALUES ('dep_0000000001', :s, 1, 'active', 'apply', :spec, :env, 'c0ffee', 0)`,
      {
        s: deployed,
        spec: storeSpec(box, defaultSpec({ type: 'image', image: 'nginx:alpine' })),
        env: box.seal('{}'),
      },
    )
    db.run(`UPDATE services SET active_deployment_id = 'dep_0000000001' WHERE id = :s`, { s: deployed })
  })
  afterAll(() => shutdown(p))

  const path = (id: string, query = 'cols=80&rows=24') => `/api/services/${id}/terminal?${query}`
  const refused = (message: string) => ({ messages: [{ type: 'error', message }], code: 1000 })

  it('signs a socket without a session out at once', async () => {
    expect(await terminalAnswer(p, path(deployed), '')).toEqual({
      messages: [],
      code: SESSION_ENDED_CLOSE_CODE,
    })
    const gone = newSession(p)
    p.panel.app.db.run('DELETE FROM sessions WHERE token_hash = :h', { h: gone.tokenHash })
    expect(await terminalAnswer(p, path(deployed), gone.cookie)).toEqual({
      messages: [],
      code: SESSION_ENDED_CLOSE_CODE,
    })
  })

  it('says why it cannot open: an unknown service, one never deployed, Docker down, a size out of range', async () => {
    expect(await terminalAnswer(p, path('svc_9999999999'), p.cookie)).toEqual(refused('Service not found'))
    expect(await terminalAnswer(p, path(undeployed), p.cookie)).toEqual(refused('The service is not running'))
    const docker = await terminalAnswer(p, path(deployed), p.cookie)
    expect(docker.code).toBe(1000)
    expect(docker.messages).toEqual([
      { type: 'error', message: expect.stringMatching(/^Docker is unavailable: /) },
    ])
    for (const query of ['cols=1&rows=24', 'cols=80&rows=201', 'cols=80', 'cols=eighty&rows=24', ''])
      expect(await terminalAnswer(p, path(deployed, query), p.cookie), query).toEqual(
        refused('The terminal’s size is out of range'),
      )
    // nothing opened, so nothing was audited
    expect(
      p.panel.app.db.get('SELECT * FROM audit_log WHERE action = :a', { a: 'service.terminal' }),
    ).toBeFalsy()
  })

  it('answers a plain GET with 404', async () => {
    expect((await get(p, path(deployed), { cookie: p.cookie })).statusCode).toBe(404)
  })
})

const DAY = 24 * 3600 * 1000

describe('session cookie', () => {
  let p: TestPanel
  /** The managed Caddy's address on the internal network: the only proxy the panel trusts. */
  const CADDY = '10.89.0.2'
  const CLIENT = '203.0.113.9'
  const viaCaddy = { 'x-forwarded-proto': 'https', 'x-forwarded-for': CLIENT }
  beforeAll(async () => {
    p = await boot('owner')
    p.panel.app.trustedProxies.add(CADDY)
  })
  afterAll(async () => {
    await shutdown(p)
  })

  const https = () => `https://${p.host}`
  const login = (o: PostOptions) =>
    post(p, '/api/trpc/auth.login', {
      ...o,
      payload: JSON.stringify({ username: 'owner', password: PASSWORD }),
    })
  const lastAudit = () =>
    p.panel.app.db.get<{ action: string; ip: string }>(
      'SELECT action, ip FROM audit_log ORDER BY id DESC LIMIT 1',
    )
  const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')
  const expiresAt = (token: string) =>
    p.panel.app.db.get<{ e: number }>('SELECT expires_at AS e FROM sessions WHERE token_hash = :h', {
      h: tokenHash(token),
    })?.e
  /** As if the session was last used `days` ago. */
  const age = (token: string, days: number) =>
    p.panel.app.db.run(
      'UPDATE sessions SET last_seen_at = last_seen_at - :d, expires_at = expires_at - :d WHERE token_hash = :h',
      { d: days * DAY, h: tokenHash(token) },
    )
  const signedInAs = async (cookie: string, o: Pick<PostOptions, 'ip' | 'headers'> = {}) => {
    const res = await get(p, '/api/trpc/auth.state', { ...o, cookie })
    expect(res.statusCode).toBe(200)
    return (res.json() as { result: { data: { user: { username: string } | null } } }).result.data.user
      ?.username
  }

  it('is a __Host- cookie, Secure and host-only, over HTTPS through the trusted proxy', async () => {
    const res = await login({ ip: CADDY, origin: https(), headers: viaCaddy })
    expect(res.statusCode).toBe(200)
    const cookie = res.cookies.find((c) => c.name === COOKIE_SECURE)
    expect(cookie).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Strict', path: '/' })
    expect(cookie?.domain).toBeUndefined()
    expect(cookie?.maxAge).toBe(SESSION_TTL_MS / 1000)
    // a plain cookie from an earlier sign-in over HTTP goes
    expect(res.cookies.find((c) => c.name === COOKIE_PLAIN)?.maxAge).toBe(0)
    // a header of its own, not just whatever the module exports: this host only, no includeSubDomains
    expect(res.headers['strict-transport-security']).toMatch(/^max-age=[1-9]\d*$/)
    expect(res.headers['strict-transport-security']).toBe(HSTS)
    // the client's address is the one Caddy forwarded
    expect(lastAudit()).toEqual({ action: 'auth.login', ip: CLIENT })
  })

  it('ignores X-Forwarded-* from any other address', async () => {
    const other = '10.89.0.3'
    // still plain HTTP as far as the panel can tell, so an https Origin is another origin
    expect((await login({ ip: other, origin: https(), headers: viaCaddy })).statusCode).toBe(403)
    const res = await login({ ip: other, headers: viaCaddy })
    expect(res.statusCode).toBe(200)
    expect(res.cookies.map((c) => c.name)).toEqual([COOKIE_PLAIN])
    expect(res.cookies[0]?.secure).toBeFalsy()
    expect(res.headers['strict-transport-security']).toBeUndefined()
    expect(lastAudit()).toEqual({ action: 'auth.login', ip: other })
    expect((await get(p, '/api/health')).headers['strict-transport-security']).toBeUndefined()
    expect(
      (await get(p, '/api/health', { ip: CADDY, headers: viaCaddy })).headers['strict-transport-security'],
    ).toBe(HSTS)
  })

  it('reads the __Host- cookie first when both are sent', async () => {
    const valid = newSession(p).token
    expect(await signedInAs(`${COOKIE_PLAIN}=garbage; ${COOKIE_SECURE}=${valid}`)).toBe('owner')
    // the plain cookie is not a fallback: another service on this host could have set it
    expect(await signedInAs(`${COOKIE_PLAIN}=${valid}; ${COOKIE_SECURE}=garbage`)).toBeUndefined()
  })

  it('clears both cookies on sign-out over HTTPS', async () => {
    const res = await login({ ip: CADDY, origin: https(), headers: viaCaddy })
    const token = res.cookies.find((c) => c.name === COOKIE_SECURE)?.value ?? ''
    const out = await post(p, '/api/trpc/auth.logout', {
      ip: CADDY,
      origin: https(),
      headers: viaCaddy,
      cookie: `${COOKIE_SECURE}=${token}`,
    })
    expect(out.statusCode).toBe(200)
    expect(Object.fromEntries(out.cookies.map((c) => [c.name, c.maxAge]))).toEqual({
      [COOKIE_PLAIN]: 0,
      [COOKIE_SECURE]: 0,
    })
    expect(out.cookies.find((c) => c.name === COOKIE_SECURE)?.secure).toBe(true)
    expect(expiresAt(token)).toBeUndefined()
  })

  it('sends the cookie again, with a fresh Max-Age, when the session slides', async () => {
    const { token, cookie } = newSession(p)
    age(token, 20)
    const res = await get(p, '/api/trpc/auth.state', { cookie })
    expect(res.cookies).toEqual([
      expect.objectContaining({ name: COOKIE_PLAIN, value: token, maxAge: SESSION_TTL_MS / 1000 }),
    ])
    expect(expiresAt(token)).toBeGreaterThan(Date.now() + SESSION_TTL_MS - 60_000)
    // touched only once a minute: the next request sends nothing
    expect((await get(p, '/api/trpc/auth.state', { cookie })).cookies).toEqual([])

    // over HTTPS it moves to the __Host- cookie, as a sign-in there would
    age(token, 1)
    const secure = await get(p, '/api/trpc/auth.state', { cookie, ip: CADDY, headers: viaCaddy })
    expect(secure.cookies.find((c) => c.name === COOKIE_SECURE)).toMatchObject({
      value: token,
      secure: true,
      maxAge: SESSION_TTL_MS / 1000,
    })
    expect(secure.cookies.find((c) => c.name === COOKIE_PLAIN)?.maxAge).toBe(0)
  })

  it('clears the cookie on sign-out even when the session slid on that request', async () => {
    const { token, cookie } = newSession(p)
    age(token, 20)
    const out = await post(p, '/api/trpc/auth.logout', { cookie })
    expect(out.statusCode).toBe(200)
    expect(out.cookies).toEqual([expect.objectContaining({ name: COOKIE_PLAIN, value: '', maxAge: 0 })])
    expect(expiresAt(token)).toBeUndefined()
  })
})

describe('login limiter', () => {
  let p: TestPanel
  beforeAll(async () => {
    p = await boot('admin')
    await addUser(p, 'helper')
    await addUser(p, 'victim')
  })
  afterAll(async () => {
    await shutdown(p)
  })

  const login = (ip: string, username: string, password: string) =>
    post(p, '/api/trpc/auth.login', { ip, payload: JSON.stringify({ username, password }) })

  it('counts spelling variants against one account and address, and never locks another address out', async () => {
    const ip = '10.1.0.1'
    const variants = ['admin', ' admin ', 'admin\t', '\u3000admin', 'ADMIN']
    for (let i = 0; i < 20; i++) {
      // the address's own limit (10 a minute) would stop this first: signing in as someone else clears it
      if (i % 9 === 8) expect((await login(ip, 'helper', PASSWORD)).statusCode).toBe(200)
      expect((await login(ip, variants[i % variants.length] ?? '', 'wrong-password')).statusCode).toBe(401)
    }
    for (const username of variants)
      expect((await login(ip, username, PASSWORD)).statusCode, JSON.stringify(username)).toBe(429)
    expect((await login(ip, 'someone-else', 'wrong-password')).statusCode).toBe(401)

    // 20 failures against the account: another address still gets in with the password, only more slowly
    const started = performance.now()
    expect((await login('10.1.0.2', 'ADMIN', PASSWORD)).statusCode).toBe(200)
    expect(performance.now() - started).toBeGreaterThanOrEqual(1_900)
  }, 30_000)

  it('counts no attempt the address limit refused against the account', async () => {
    const ip = '10.1.0.3'
    const codes: number[] = []
    for (let i = 0; i < 30; i++) codes.push((await login(ip, 'victim', 'wrong-password')).statusCode)
    expect(codes).toEqual([...Array<number>(10).fill(401), ...Array<number>(20).fill(429)])
    // the burst shut out its own address only
    expect((await login('10.1.0.4', 'victim', PASSWORD)).statusCode).toBe(200)
    // a minute on, the address's own limit has passed; the account counted 10 failures from it, not 30
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 61_000)
      for (let i = 0; i < 10; i++) expect((await login(ip, 'victim', 'wrong-password')).statusCode).toBe(401)
    } finally {
      vi.useRealTimers()
    }
  }, 30_000)

  it('limits guesses at the current password per session, apart from failed sign-ins', async () => {
    // the account has more than 20 failed sign-ins behind it (above): a signed-in admin can still change it
    const change = (cookie: string, current: string) =>
      post(p, '/api/trpc/auth.changePassword', {
        cookie,
        payload: JSON.stringify({ current, next: 'http-auth-password-3' }),
      })
    const guesser = newSession(p)
    for (let i = 0; i < 10; i++) expect((await change(guesser.cookie, 'wrong-password')).statusCode).toBe(403)
    expect((await change(guesser.cookie, PASSWORD)).statusCode).toBe(429)
    expect((await change(p.cookie, PASSWORD)).statusCode).toBe(200)
  }, 30_000)
})
