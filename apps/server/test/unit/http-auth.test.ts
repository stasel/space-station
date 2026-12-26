import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, SESSION_KEY_HEADER } from '@space-station/shared'
import type { CreateFastifyContextOptions } from '@trpc/server/adapters/fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { hashPassword } from '#/auth/password.ts'
import {
  COOKIE_PLAIN,
  COOKIE_SECURE,
  createSession,
  knownAddresses,
  SESSION_TTL_MS,
} from '#/auth/sessions.ts'
import { closeEndedSessionSockets, SESSION_ENDED_CLOSE_CODE } from '#/auth/socket-registry.ts'
import { type Panel, startPanel } from '#/bootstrap.ts'
import { loadConfig } from '#/config.ts'
import { storeSpec } from '#/core/specs.ts'
import { createBackupToken } from '#/http/backup-download.ts'
import { HSTS } from '#/http/server.ts'
import { newId } from '#/ids.ts'
import { fixedHostReader } from '#/metrics/host.ts'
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
  /** The session that setup signed in: over plain HTTP, so a cookie and its session key. */
  session: Creds
}

/** What a browser signed in over plain HTTP sends: the session cookie, and the session key in a header. */
interface Creds {
  cookie: string
  key?: string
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
  const panel = await startPanel(cfg, {
    setupToken: SETUP_TOKEN,
    retryDocker: false,
    hostReader: fixedHostReader(),
  })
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
  const key = (res.json() as { result: { data: { sessionKey: string } } }).result.data.sessionKey
  const userId = panel.app.db.get<{ id: string }>('SELECT id FROM users')?.id ?? ''
  return { panel, dir, host, origin, userId, session: { cookie: `${COOKIE_PLAIN}=${token}`, key } }
}

async function shutdown(p: TestPanel | undefined): Promise<void> {
  if (!p) return
  await p.panel.close()
  rmSync(p.dir, { recursive: true, force: true })
}

/** A second session for the same user, as another browser signed in over plain HTTP would have. */
function newSession(p: TestPanel): Creds & { token: string; key: string; tokenHash: string } {
  const { token, key } = createSession(p.panel.app.db, p.userId, '127.0.0.1', 'test', { bound: true })
  return {
    token,
    key: key ?? '',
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
  /** The session key header */
  key?: string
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
  if (o.key) headers[SESSION_KEY_HEADER] = o.key
  return p.panel.fastify.inject({
    method: 'POST',
    url,
    headers,
    remoteAddress: o.ip,
    payload: o.payload ?? '{}',
  })
}

function get(p: TestPanel, url: string, o: Pick<PostOptions, 'cookie' | 'key' | 'ip' | 'headers'> = {}) {
  const headers: Record<string, string> = { host: p.host, ...o.headers }
  if (o.cookie) headers.cookie = o.cookie
  if (o.key) headers[SESSION_KEY_HEADER] = o.key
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

/** A tRPC WebSocket as the web app opens it: the session key, if any, as its connection parameter (first message). */
async function openSocket(p: TestPanel, { cookie, key }: Creds): Promise<TestSocket> {
  const ws = new WebSocket(`ws://${p.host}/api/trpc?connectionParams=1`, {
    headers: { cookie, origin: p.origin },
  })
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
  ws.send(JSON.stringify({ method: 'connectionParams', data: key ? { key } : null }))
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
      expect((await post(p, url, { ...p.session, origin: FOREIGN })).statusCode, url).toBe(403)
      expect((await post(p, url, { ...p.session, origin: null })).statusCode, url).toBe(403)
    }
    // a form post needs no CORS preflight
    const form = await post(p, '/%61pi/trpc/auth.revokeOtherSessions', {
      ...p.session,
      origin: FOREIGN,
      contentType: 'multipart/form-data; boundary=x',
      payload: '--x--\r\n',
    })
    expect(form.statusCode).toBe(403)
    expect(sessionCount(p)).toBe(2)

    const own = await post(p, '/api/trpc/auth.revokeOtherSessions', p.session)
    expect(own.statusCode).toBe(200)
    expect(own.json()).toEqual({ result: { data: { revoked: 1 } } })
    expect(sessionCount(p)).toBe(1)
  })

  it('refuses WebSocket upgrades from other origins on every path', async () => {
    const cookie = `\r\nCookie: ${p.session.cookie}`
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
    const common = `Host: ${p.host}\r\nOrigin: ${FOREIGN}\r\nCookie: ${p.session.cookie}`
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

  it('takes a query as a POST, for an input too long for a URL, and a change never as a GET', async () => {
    // the most references variables.resolve takes; as the web app sends them (methodOverride in lib/trpc.ts)
    const texts = Array.from({ length: 200 }, (_, i) => `\${{global.A_RATHER_LONG_VARIABLE_NAME_${i}}}`)
    const payload = JSON.stringify({ target: { kind: 'global' }, texts })
    const long = await post(p, '/api/trpc/variables.resolve', { ...p.session, payload })
    expect(long.statusCode).toBe(200)
    expect((long.json() as { result: { data: unknown[] } }).result.data).toHaveLength(200)
    // under the same guard as a change
    const foreign = await post(p, '/api/trpc/variables.resolve', { ...p.session, payload, origin: FOREIGN })
    expect(foreign.statusCode).toBe(403)

    const before = sessionCount(p)
    newSession(p)
    expect((await get(p, '/api/trpc/auth.revokeOtherSessions', p.session)).statusCode).toBe(405)
    expect(sessionCount(p)).toBe(before + 1)
  })

  it('gives a WebSocket from another origin no session', () => {
    const createContext = createContextFactory(p.panel.app)
    const contextFor = (origin: string) =>
      createContext({
        req: {
          headers: { host: p.host, origin, cookie: p.session.cookie },
          socket: { remoteAddress: '127.0.0.1' },
        },
        // closed already, so it isn't tracked
        res: { readyState: 3, close() {}, once() {} },
        info: { connectionParams: { key: p.session.key } },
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
    const ws = await openSocket(p, p.session)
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
      headers: {
        host: p.host,
        cookie: p.session.cookie,
        [SESSION_KEY_HEADER]: p.session.key ?? '',
        accept: 'text/event-stream',
      },
    })
    expect(sse.body).toContain('METHOD_NOT_SUPPORTED')
    expect(sse.body).not.toContain('"system"')
    ws.close()
  })

  it('closes the sockets of sessions signed out elsewhere, and only those', async () => {
    const own = await openSocket(p, p.session)
    const other = newSession(p)
    const ws = await openSocket(p, other)
    expect((await ws.call(1, 'subscription', 'events.changes')).result?.data).toEqual(SUBSCRIBED)
    expect((await post(p, '/api/trpc/auth.revokeOtherSessions', p.session)).statusCode).toBe(200)
    expect(await ws.closed).toBe(SESSION_ENDED_CLOSE_CODE)
    expect((await own.call(1, 'subscription', 'events.changes')).result?.data).toEqual(SUBSCRIBED)
    own.close()
  })

  it('closes the sockets of other sessions when the password changes', async () => {
    const other = newSession(p)
    const ws = await openSocket(p, other)
    // signed in, and so tracked, only once its connection parameters (the first message) are read
    expect((await ws.call(1, 'subscription', 'events.changes')).result?.data).toEqual(SUBSCRIBED)
    const res = await post(p, '/api/trpc/auth.changePassword', {
      ...p.session,
      payload: JSON.stringify({ current: PASSWORD, next: 'http-auth-password-2' }),
    })
    expect(res.statusCode).toBe(200)
    expect(await ws.closed).toBe(SESSION_ENDED_CLOSE_CODE)
  })

  it("closes a session's own sockets when it signs out", async () => {
    const session = newSession(p)
    const ws = await openSocket(p, session)
    expect((await ws.call(1, 'subscription', 'events.changes')).result?.data).toEqual(SUBSCRIBED)
    expect((await post(p, '/api/trpc/auth.logout', session)).statusCode).toBe(200)
    expect(await ws.closed).toBe(SESSION_ENDED_CLOSE_CODE)
  })

  it('re-checks the session on every call and sweeps sockets whose session expired', async () => {
    const session = newSession(p)
    const ws = await openSocket(p, session)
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
  { cookie, key }: Creds,
  first?: string,
): Promise<{ messages: unknown[]; code: number }> {
  const ws = new WebSocket(`ws://${p.host}${path}`, { headers: { cookie, origin: p.origin } })
  // the session key is the first message, as the web app sends it; `first` sends something else first instead
  ws.addEventListener('open', () => {
    if (first !== undefined) ws.send(first)
    else if (key) ws.send(JSON.stringify({ type: 'auth', key }))
  })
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
    expect(await terminalAnswer(p, path(deployed), { cookie: '' })).toEqual({
      messages: [],
      code: SESSION_ENDED_CLOSE_CODE,
    })
    const gone = newSession(p)
    p.panel.app.db.run('DELETE FROM sessions WHERE token_hash = :h', { h: gone.tokenHash })
    expect(await terminalAnswer(p, path(deployed), gone)).toEqual({
      messages: [],
      code: SESSION_ENDED_CLOSE_CODE,
    })
  })

  it('says why it cannot open: an unknown service, one never deployed, Docker down, a size out of range', async () => {
    expect(await terminalAnswer(p, path('svc_9999999999'), p.session)).toEqual(refused('Service not found'))
    expect(await terminalAnswer(p, path(undeployed), p.session)).toEqual(
      refused('The service is not running'),
    )
    const docker = await terminalAnswer(p, path(deployed), p.session)
    expect(docker.code).toBe(1000)
    expect(docker.messages).toEqual([
      { type: 'error', message: expect.stringMatching(/^Docker is unavailable: /) },
    ])
    for (const query of ['cols=1&rows=24', 'cols=80&rows=201', 'cols=80', 'cols=eighty&rows=24', ''])
      expect(await terminalAnswer(p, path(deployed, query), p.session), query).toEqual(
        refused('The terminal’s size is out of range'),
      )
    // nothing opened, so nothing was audited
    expect(
      p.panel.app.db.get('SELECT * FROM audit_log WHERE action = :a', { a: 'service.terminal' }),
    ).toBeFalsy()
  })

  it('answers a plain GET with 404', async () => {
    expect((await get(p, path(deployed), p.session)).statusCode).toBe(404)
  })
})

const DAY = 24 * 3600 * 1000

describe('session cookie and key', () => {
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
    for (const s of openSockets) s.close()
    await shutdown(p)
  })

  const https = () => `https://${p.host}`
  const login = (o: PostOptions) =>
    post(p, '/api/trpc/auth.login', {
      ...o,
      payload: JSON.stringify({ username: 'owner', password: PASSWORD }),
    })
  const sessionKeyOf = (res: { json(): unknown }) =>
    (res.json() as { result: { data: { sessionKey: string | null } } }).result.data.sessionKey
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
  const signedInAs = async (creds: Creds, o: Pick<PostOptions, 'ip' | 'headers'> = {}) => {
    const res = await get(p, '/api/trpc/auth.state', { ...o, ...creds })
    expect(res.statusCode).toBe(200)
    return (res.json() as { result: { data: { user: { username: string } | null } } }).result.data.user
      ?.username
  }
  /** A sign-in over HTTPS through Caddy: its __Host- cookie's token. */
  const httpsToken = async () => {
    const res = await login({ ip: CADDY, origin: https(), headers: viaCaddy })
    expect(res.statusCode).toBe(200)
    return res.cookies.find((c) => c.name === COOKIE_SECURE)?.value ?? ''
  }

  it('is a __Host- cookie, Secure and host-only, over HTTPS through the trusted proxy, with no session key', async () => {
    const res = await login({ ip: CADDY, origin: https(), headers: viaCaddy })
    expect(res.statusCode).toBe(200)
    const cookie = res.cookies.find((c) => c.name === COOKIE_SECURE)
    expect(cookie).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Strict', path: '/' })
    expect(cookie?.domain).toBeUndefined()
    expect(cookie?.maxAge).toBe(SESSION_TTL_MS / 1000)
    expect(sessionKeyOf(res)).toBeNull()
    // a plain cookie from an earlier sign-in over HTTP goes
    expect(res.cookies.find((c) => c.name === COOKIE_PLAIN)?.maxAge).toBe(0)
    // a header of its own, not just whatever the module exports: this host only, no includeSubDomains
    expect(res.headers['strict-transport-security']).toMatch(/^max-age=[1-9]\d*$/)
    expect(res.headers['strict-transport-security']).toBe(HSTS)
    // the client's address is the one Caddy forwarded
    expect(lastAudit()).toEqual({ action: 'auth.login', ip: CLIENT })
    // the cookie alone signs in, over HTTPS
    expect(
      await signedInAs({ cookie: `${COOKIE_SECURE}=${cookie?.value}` }, { ip: CADDY, headers: viaCaddy }),
    ).toBe('owner')
  })

  it('ignores X-Forwarded-* from any other address', async () => {
    const other = '10.89.0.3'
    // still plain HTTP as far as the panel can tell, so an https Origin is another origin
    expect((await login({ ip: other, origin: https(), headers: viaCaddy })).statusCode).toBe(403)
    const res = await login({ ip: other, headers: viaCaddy })
    expect(res.statusCode).toBe(200)
    expect(res.cookies.map((c) => c.name)).toEqual([COOKIE_PLAIN])
    expect(res.cookies[0]?.secure).toBeFalsy()
    expect(sessionKeyOf(res)).toEqual(expect.any(String))
    expect(res.headers['strict-transport-security']).toBeUndefined()
    expect(lastAudit()).toEqual({ action: 'auth.login', ip: other })
    expect((await get(p, '/api/health')).headers['strict-transport-security']).toBeUndefined()
    expect(
      (await get(p, '/api/health', { ip: CADDY, headers: viaCaddy })).headers['strict-transport-security'],
    ).toBe(HSTS)
  })

  it('signs in a plain-HTTP session only with its session key, which another port never gets', async () => {
    const res = await login({})
    const token = res.cookies.find((c) => c.name === COOKIE_PLAIN)?.value ?? ''
    const key = sessionKeyOf(res) ?? ''
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/)
    // the key is stored only as its hash, like the token
    expect(
      p.panel.app.db.get<{ k: string }>('SELECT key_hash AS k FROM sessions WHERE token_hash = :h', {
        h: tokenHash(token),
      })?.k,
    ).toBe(createHash('sha256').update(key).digest('hex'))
    const cookie = `${COOKIE_PLAIN}=${token}`
    expect(await signedInAs({ cookie, key })).toBe('owner')
    // what a service on another port of this host receives: the cookie, without the key
    expect(await signedInAs({ cookie })).toBeUndefined()
    expect(
      await signedInAs({ cookie, key: `${key.slice(0, -1)}${key.endsWith('A') ? 'B' : 'A'}` }),
    ).toBeUndefined()
    expect(await signedInAs({ cookie, key: 'x'.repeat(200) })).toBeUndefined()
    // nor does anything else of its own count: a key of another session, or the key in tRPC's connectionParams
    expect(await signedInAs({ cookie, key: newSession(p).key })).toBeUndefined()
    const inQuery = await get(
      p,
      `/api/trpc/auth.state?connectionParams=${encodeURIComponent(JSON.stringify({ key }))}`,
      { cookie },
    )
    expect(inQuery.json()).toMatchObject({ result: { data: { user: null } } })
    // a cookie without its key is not signed in for changes either
    expect((await post(p, '/api/trpc/auth.revokeOtherSessions', { cookie })).statusCode).toBe(401)
  })

  it('takes no token in the other cookie than the one it was signed in with', async () => {
    // a token of a plain-HTTP session, taken from another port, replayed over HTTPS as a __Host- cookie
    const plain = newSession(p)
    const viaHttps = { ip: CADDY, headers: viaCaddy }
    expect(
      await signedInAs({ cookie: `${COOKIE_SECURE}=${plain.token}`, key: plain.key }, viaHttps),
    ).toBeUndefined()
    expect(await signedInAs({ cookie: `${COOKIE_SECURE}=${plain.token}`, key: plain.key })).toBeUndefined()
    // an HTTPS session's token in the plain cookie (a sibling subdomain can set one): it has no key, so it never counts
    const secure = await httpsToken()
    expect(await signedInAs({ cookie: `${COOKIE_PLAIN}=${secure}` }, viaHttps)).toBeUndefined()
    expect(await signedInAs({ cookie: `${COOKIE_PLAIN}=${secure}` })).toBeUndefined()
  })

  it('reads the __Host- cookie first when both are sent', async () => {
    const valid = await httpsToken()
    const viaHttps = { ip: CADDY, headers: viaCaddy }
    expect(await signedInAs({ cookie: `${COOKIE_PLAIN}=garbage; ${COOKIE_SECURE}=${valid}` }, viaHttps)).toBe(
      'owner',
    )
    // the plain cookie is not a fallback: another service on this host could have set it
    const plain = newSession(p)
    expect(
      await signedInAs({ cookie: `${plain.cookie}; ${COOKIE_SECURE}=garbage`, key: plain.key }, viaHttps),
    ).toBeUndefined()
  })

  it('needs the key as the connection parameter of a WebSocket', async () => {
    const session = newSession(p)
    const signedIn = await openSocket(p, session)
    expect((await signedIn.call(1, 'subscription', 'events.changes')).result?.data).toEqual(SUBSCRIBED)
    signedIn.close()
    for (const key of [undefined, newSession(p).key]) {
      const ws = await openSocket(p, { cookie: session.cookie, key })
      expect((await ws.call(1, 'subscription', 'events.changes')).error?.data?.code).toBe('UNAUTHORIZED')
      ws.close()
    }
  })

  it('clears both cookies on sign-out over HTTPS', async () => {
    const token = await httpsToken()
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
    const session = newSession(p)
    age(session.token, 20)
    const res = await get(p, '/api/trpc/auth.state', session)
    expect(res.cookies).toEqual([
      expect.objectContaining({ name: COOKIE_PLAIN, value: session.token, maxAge: SESSION_TTL_MS / 1000 }),
    ])
    expect(expiresAt(session.token)).toBeGreaterThan(Date.now() + SESSION_TTL_MS - 60_000)
    // touched only once a minute: the next request sends nothing
    expect((await get(p, '/api/trpc/auth.state', session)).cookies).toEqual([])

    // an HTTPS session slides in its __Host- cookie
    const token = await httpsToken()
    age(token, 20)
    const secure = await get(p, '/api/trpc/auth.state', {
      cookie: `${COOKIE_SECURE}=${token}`,
      ip: CADDY,
      headers: viaCaddy,
    })
    expect(secure.cookies.find((c) => c.name === COOKIE_SECURE)).toMatchObject({
      value: token,
      secure: true,
      maxAge: SESSION_TTL_MS / 1000,
    })
  })

  it('clears the cookie on sign-out even when the session slid on that request', async () => {
    const session = newSession(p)
    age(session.token, 20)
    const out = await post(p, '/api/trpc/auth.logout', session)
    expect(out.statusCode).toBe(200)
    expect(out.cookies).toEqual([expect.objectContaining({ name: COOKIE_PLAIN, value: '', maxAge: 0 })])
    expect(expiresAt(session.token)).toBeUndefined()
  })

  it('downloads a backup only with the cookie of the session that asked for it', async () => {
    const asked = newSession(p)
    const link = () =>
      createBackupToken(p.panel.app, { tokenHash: asked.tokenHash, volume: 'data', filename: 'x' })
    const download = (token: string, cookie?: string) =>
      get(p, `/api/volumes/backup/${token}`, cookie === undefined ? {} : { cookie })
    expect((await download(link())).statusCode).toBe(401)
    expect((await download(link(), newSession(p).cookie)).statusCode).toBe(403)
    // a browser's download carries no key: the single-use link stands in for it, and the archive is next (this
    // panel has no Docker, so it stops there)
    const ok = await download(link(), asked.cookie)
    expect(ok.statusCode).toBe(503)
    expect(ok.json()).toEqual({ error: expect.stringMatching(/^Docker is unavailable/) })
  })
})

describe('login limiter', () => {
  let p: TestPanel
  beforeAll(async () => {
    p = await boot('admin')
    await addUser(p, 'helper')
    await addUser(p, 'victim')
    await addUser(p, 'target')
  })
  afterAll(async () => {
    await shutdown(p)
  })

  const login = (ip: string, username: string, password: string) =>
    post(p, '/api/trpc/auth.login', { ip, payload: JSON.stringify({ username, password }) })

  it('counts spelling variants against one account and address; one address alone locks no one else out', async () => {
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
    // 20 attempts on the account, all from one address: that address is held to its own limit, and any other,
    // known or not, still signs in
    expect((await login('10.1.0.2', 'ADMIN', PASSWORD)).statusCode).toBe(200)
  }, 30_000)

  it('takes sign-ins only from known addresses once many addresses tried an account', async () => {
    await addUser(p, 'keeper')
    // a device the admin signed in from, and signed out of since
    const device = '10.2.0.1'
    const first = await login(device, 'keeper', PASSWORD)
    expect(first.statusCode).toBe(200)
    const session = {
      cookie: `${COOKIE_PLAIN}=${first.cookies.find((c) => c.name === COOKIE_PLAIN)?.value}`,
      key: (first.json() as { result: { data: { sessionKey: string } } }).result.data.sessionKey,
    }
    expect((await post(p, '/api/trpc/auth.logout', { ...session, ip: device })).statusCode).toBe(200)
    // with that sign-in, a guess from each of 19 addresses makes 20 attempts: the 21st, from a third address and
    // more, is refused for any address the account doesn't know, even with the right password, and at once: no
    // password check
    for (let i = 1; i <= 19; i++)
      expect((await login(`10.2.1.${i}`, 'keeper', 'wrong-password')).statusCode, String(i)).toBe(401)
    const started = performance.now()
    expect((await login('10.2.2.1', 'keeper', PASSWORD)).statusCode).toBe(429)
    expect(performance.now() - started).toBeLessThan(1_000)
    // the device still gets in: its sign-in left it in known_addresses, though its session is gone
    expect((await login(device, 'keeper', PASSWORD)).statusCode).toBe(200)
    // a name that is no account is limited the same way, in a limiter of its own
    for (let i = 1; i <= 20; i++)
      expect((await login(`10.2.3.${i}`, 'nobody', 'wrong-password')).statusCode, String(i)).toBe(401)
    expect((await login('10.2.4.1', 'nobody', 'wrong-password')).statusCode).toBe(429)
  }, 30_000)

  it('keeps an address known while a session is in use from it, however long ago it signed in', async () => {
    await addUser(p, 'daily')
    const db = p.panel.app.db
    const userId = db.get<{ id: string }>("SELECT id FROM users WHERE username = 'daily'")?.id ?? ''
    const device = '10.4.0.1'
    const first = await login(device, 'daily', PASSWORD)
    const session = {
      cookie: `${COOKIE_PLAIN}=${first.cookies.find((c) => c.name === COOKIE_PLAIN)?.value}`,
      key: (first.json() as { result: { data: { sessionKey: string } } }).result.data.sessionKey,
    }
    expect(knownAddresses(db, userId)).toEqual([device])
    // as if it signed in 40 days ago, and its session (which slides) was last used two minutes ago
    db.run('UPDATE known_addresses SET last_seen_at = last_seen_at - :d WHERE user_id = :u', {
      d: 40 * DAY,
      u: userId,
    })
    db.run('UPDATE sessions SET last_seen_at = last_seen_at - 120000 WHERE user_id = :u', { u: userId })
    expect(knownAddresses(db, userId)).toEqual([])
    // using it renews the session, and the address with it
    expect((await get(p, '/api/trpc/auth.state', { ...session, ip: device })).statusCode).toBe(200)
    expect(knownAddresses(db, userId)).toEqual([device])
    // signed out, and the account then tried from 19 other addresses: 20 attempts with the sign-in, so the 21st is
    // refused for an address the account doesn't know, while the device still gets in
    expect((await post(p, '/api/trpc/auth.logout', { ...session, ip: device })).statusCode).toBe(200)
    for (let i = 1; i <= 19; i++)
      expect((await login(`10.4.1.${i}`, 'daily', 'wrong-password')).statusCode, String(i)).toBe(401)
    expect((await login('10.4.2.1', 'daily', PASSWORD)).statusCode).toBe(429)
    expect((await login(device, 'daily', PASSWORD)).statusCode).toBe(200)
    // and its attempts never counted towards that refusal: wrong ones neither
    expect((await login(device, 'daily', 'wrong-password')).statusCode).toBe(401)
  }, 30_000)

  it('refuses the old password when it changes while a sign-in with it is being checked', async () => {
    await addUser(p, 'changer')
    const db = p.panel.app.db
    const next = await hashPassword('http-auth-password-2')
    const audited = () =>
      db
        .all<{ action: string }>("SELECT action FROM audit_log WHERE actor = 'changer' ORDER BY id")
        .map((e) => e.action)
    // right after the sign-in read the account, before its password check is done
    const get = db.get.bind(db)
    const reading = vi.spyOn(db, 'get').mockImplementation(((sql, params) => {
      const row = get(sql, params)
      if (sql.includes('FROM users WHERE username = :u')) {
        reading.mockRestore()
        db.run("UPDATE users SET password_hash = :h WHERE username = 'changer'", { h: next })
      }
      return row
    }) as typeof db.get)
    const sessions = sessionCount(p)
    expect((await login('10.1.0.8', 'changer', PASSWORD)).statusCode).toBe(401)
    expect(sessionCount(p)).toBe(sessions)
    expect(audited()).toEqual(['auth.login_failed'])
    expect((await login('10.1.0.8', 'changer', 'http-auth-password-2')).statusCode).toBe(200)
  }, 30_000)

  it('makes one of two password changes that overlap: the other one checked a password that is gone', async () => {
    await addUser(p, 'twice')
    const db = p.panel.app.db
    const user = db.get<{ id: string }>("SELECT id FROM users WHERE username = 'twice'")
    const { token, key } = createSession(db, user?.id ?? '', '127.0.0.1', 'test', { bound: true })
    const change = (next: string) =>
      post(p, '/api/trpc/auth.changePassword', {
        cookie: `${COOKIE_PLAIN}=${token}`,
        key: key ?? '',
        payload: JSON.stringify({ current: PASSWORD, next }),
      })
    const passwords = ['http-auth-password-4', 'http-auth-password-5']
    const answers = await Promise.all(passwords.map(change))
    expect(answers.map((r) => r.statusCode).sort()).toEqual([200, 409])
    const refused = answers.findIndex((r) => r.statusCode === 409)
    expect(answers[refused]?.body).toContain(
      'The password was changed meanwhile, so this change was not made',
    )
    // the account has the password whose change was answered with success, and the log has that one change
    expect((await login('10.1.0.9', 'twice', passwords[1 - refused] ?? '')).statusCode).toBe(200)
    expect((await login('10.1.0.9', 'twice', passwords[refused] ?? '')).statusCode).toBe(401)
    expect(
      db.all("SELECT id FROM audit_log WHERE actor = 'twice' AND action = 'auth.password_changed'"),
    ).toHaveLength(1)
  }, 30_000)

  it('counts no attempt the address limit refused against the account', async () => {
    const ip = '10.1.0.3'
    const codes: number[] = []
    for (let i = 0; i < 30; i++) codes.push((await login(ip, 'victim', 'wrong-password')).statusCode)
    expect(codes).toEqual([...Array<number>(10).fill(401), ...Array<number>(20).fill(429)])
    // the burst shut out its own address only
    expect((await login('10.1.0.4', 'victim', PASSWORD)).statusCode).toBe(200)
    // the account counted 11 attempts (10 failures, 1 success), not 31: 9 more from a third address pass the
    // account's limit (20), and only the one after is refused, for an address the account doesn't know
    for (let i = 0; i < 9; i++)
      expect((await login('10.1.0.6', 'victim', 'wrong-password')).statusCode).toBe(401)
    expect((await login('10.1.0.7', 'victim', PASSWORD)).statusCode).toBe(429)
    expect((await login('10.1.0.4', 'victim', PASSWORD)).statusCode).toBe(200)
  }, 30_000)

  it('counts an IPv6 address by its /64, and an IPv4-mapped one as IPv4', async () => {
    const codes: number[] = []
    for (let i = 1; i <= 11; i++)
      codes.push((await login(`2001:db8:7:8::${i.toString(16)}`, 'target', 'wrong-password')).statusCode)
    expect(codes).toEqual([...Array<number>(10).fill(401), 429])
    // another /64 is another address
    expect((await login('2001:db8:7:9::1', 'target', 'wrong-password')).statusCode).toBe(401)
    for (let i = 0; i < 10; i++)
      expect((await login('10.1.0.5', 'helper', 'wrong-password')).statusCode).toBe(401)
    expect((await login('::ffff:10.1.0.5', 'helper', PASSWORD)).statusCode).toBe(429)
  }, 30_000)

  it('limits guesses at the current password per session, apart from failed sign-ins', async () => {
    // the account has more than 20 failed sign-ins behind it (above): a signed-in admin can still change it
    const change = (session: Creds, current: string) =>
      post(p, '/api/trpc/auth.changePassword', {
        ...session,
        payload: JSON.stringify({ current, next: 'http-auth-password-3' }),
      })
    const guesser = newSession(p)
    for (let i = 0; i < 10; i++) expect((await change(guesser, 'wrong-password')).statusCode).toBe(403)
    expect((await change(guesser, PASSWORD)).statusCode).toBe(429)
    expect((await change(p.session, PASSWORD)).statusCode).toBe(200)
  }, 30_000)
})
