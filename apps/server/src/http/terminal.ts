/**
 * GET /api/services/:id/terminal?cols=&rows=[&root=1], a WebSocket: a shell in the service's running container, for
 * the service sheet's Terminal tab. The messages are in packages/shared/src/terminal.ts; the shell is
 * docker/terminal.ts. A plain GET gets 404 (@fastify/websocket).
 *
 * A route of its own, not a tRPC subscription: those carry the server's messages only, and a terminal carries
 * keystrokes too. It gets the tRPC socket's checks: the request guard in http/server.ts (Host, a same-origin Origin)
 * runs on its upgrade, the session comes from the cookie (and, for a session signed in over plain HTTP, the session key
 * that the browser sends as its first message), and the socket is tracked with that session, so signing out
 * (or a revoked or expired session) closes it, which ends its shell. Each terminal that opens is audited; what is typed
 * is never stored or logged.
 */

import {
  parseTerminalClientMessage,
  type TerminalServerMessage,
  terminalUser,
  validTerminalSize,
} from '@space-station/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { App } from '#/app.ts'
import { checkSameOrigin } from '#/auth/guards.ts'
import { sessionCredentials, validateSession } from '#/auth/sessions.ts'
import { SESSION_ENDED_CLOSE_CODE, type SessionSocket, trackSessionSocket } from '#/auth/socket-registry.ts'
import { getDeployment, getProject, getService } from '#/core/records.ts'
import { audit } from '#/db/audit.ts'
import { CALL_TIMEOUT_MS, dockerErrorMessage, isNotFound } from '#/docker/client.ts'
import { isOurs } from '#/docker/labels.ts'
import { NoShellError, openTerminal, type Terminal } from '#/docker/terminal.ts'

/** What the route needs of a `ws` WebSocket (the package has no types of its own here). */
interface TerminalSocket extends SessionSocket {
  readonly bufferedAmount: number
  send(data: Buffer | string, cb?: (err?: Error) => void): void
  ping(): void
  terminate(): void
  on(event: 'message', listener: (data: Buffer, isBinary: boolean) => void): unknown
  on(event: 'pong', listener: () => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
}

type TerminalRequest = FastifyRequest<{
  Params: { id: string }
  Querystring: { cols?: string; rows?: string; root?: string }
}>

const OPEN = 1
/** Terminals open at once on this server: a shell each in some container, and a few sockets. */
export const MAX_TERMINALS = 8
/** A ping every 25 s; no pong within 10 s and the browser is gone (the tRPC socket's numbers). */
const PING_MS = 25_000
const PONG_WAIT_MS = 10_000
/** The shell's output waits while this much is queued for the browser, and goes on below LOW_WATER. */
const HIGH_WATER = 1024 * 1024
const LOW_WATER = 256 * 1024
/** How long a shutdown waits for open terminals to end their shells. */
const SHUTDOWN_WAIT_MS = 5000
/** Messages the browser may send before the shell is ready (it sends none: they would be typing). */
const PENDING_MAX = 64
/** How long a socket of a plain-HTTP session has to send its session key, its first message. */
const KEY_WAIT_MS = 10_000

const NOT_RUNNING = 'The service is not running'

interface OpenTerminal {
  end(): Promise<void>
}

export function registerTerminal(fastify: FastifyInstance, app: App): void {
  const open = new Set<OpenTerminal>()
  fastify.get('/api/services/:id/terminal', { websocket: true }, (socket, req) => {
    const ws = socket as TerminalSocket
    serve(app, ws, req as TerminalRequest, open).catch((err) => {
      app.log.error({ err }, 'the terminal failed')
      if (ws.readyState === OPEN) ws.close(1011, 'The terminal failed')
    })
  })
  // @fastify/websocket closes the sockets as the server closes; their shells must not outlive it
  fastify.addHook('preClose', async () => {
    const ending = Promise.allSettled([...open].map((t) => t.end()))
    await Promise.race([ending, new Promise((r) => setTimeout(r, SHUTDOWN_WAIT_MS).unref())])
  })
}

async function serve(app: App, socket: TerminalSocket, req: TerminalRequest, open: Set<OpenTerminal>) {
  const send = (m: TerminalServerMessage) => {
    if (socket.readyState === OPEN) socket.send(JSON.stringify(m))
  }
  /** Says why there is no terminal, and closes. */
  const refuse = (message: string) => {
    send({ type: 'error', message })
    if (socket.readyState === OPEN) socket.close(1000, 'No terminal')
  }

  // a second line of defence behind the request guard, as the tRPC socket has (trpc/context.ts)
  if (checkSameOrigin(req.headers, req.protocol) !== null) return socket.close(1008, 'Cross-origin')
  const found = sessionCredentials(req.headers.cookie, undefined)
  if (!found.token) return socket.close(SESSION_ENDED_CLOSE_CODE, 'Sign in first')

  let term: Terminal | null = null
  let closed = false
  const pending: [Buffer, boolean][] = []
  const entry: OpenTerminal = { end: () => term?.end() ?? Promise.resolve() }
  const endShell = (t: Terminal) =>
    t.end().catch((err) => app.log.warn({ err, pid: t.pid }, 'cannot end a terminal’s shell'))

  // A session signed in over plain HTTP signs in only with its key (packages/shared/src/session.ts), which the browser
  // sends as its first message. Until it is there, nothing else is read, and nothing opens.
  let keyArrived: ((key: string | undefined) => void) | null = null
  const key = found.plain
    ? new Promise<string | undefined>((resolve) => {
        const timer = setTimeout(() => keyArrived?.(undefined), KEY_WAIT_MS)
        keyArrived = (k) => {
          keyArrived = null
          clearTimeout(timer)
          resolve(k)
        }
      })
    : Promise.resolve(undefined)

  const handle = (t: Terminal, data: Buffer, isBinary: boolean) => {
    if (isBinary) return t.write(data)
    const m = parseTerminalClientMessage(data.toString('utf8'))
    if (m?.type === 'resize')
      t.resize(m.cols, m.rows).catch((err) => app.log.debug({ err }, 'cannot resize a terminal'))
  }
  socket.on('message', (data, isBinary) => {
    if (keyArrived) {
      const m = isBinary ? null : parseTerminalClientMessage(data.toString('utf8'))
      return keyArrived(m?.type === 'auth' ? m.key : undefined)
    }
    if (term) handle(term, data, isBinary)
    else if (pending.length < PENDING_MAX) pending.push([data, isBinary])
  })
  socket.on('error', (err) => app.log.debug({ err }, 'terminal socket error'))

  // a browser that vanished without closing (sleep, a dropped network) gets no pong back to us
  let pong: NodeJS.Timeout | undefined
  const ping = setInterval(() => {
    socket.ping()
    pong ??= setTimeout(() => socket.terminate(), PONG_WAIT_MS)
  }, PING_MS)
  socket.on('pong', () => {
    clearTimeout(pong)
    pong = undefined
  })
  socket.once('close', () => {
    closed = true
    keyArrived?.(undefined)
    clearInterval(ping)
    clearTimeout(pong)
    open.delete(entry)
    if (term) void endShell(term)
  })

  const user = validateSession(app.db, { ...found, key: await key })
  if (closed) return
  if (!user) return socket.close(SESSION_ENDED_CLOSE_CODE, 'Sign in first')
  trackSessionSocket(app, user.tokenHash, socket)

  if (open.size >= MAX_TERMINALS)
    return refuse(`${MAX_TERMINALS} terminals are open already. Close one first.`)
  open.add(entry)

  const cols = Number(req.query.cols)
  const rows = Number(req.query.rows)
  if (!validTerminalSize(cols, rows)) return refuse('The terminal’s size is out of range')
  const root = req.query.root === '1'

  const svc = getService(app, req.params.id)
  if (!svc) return refuse('Service not found')
  const active = svc.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null
  if (!active?.container_id) return refuse(NOT_RUNNING)
  const conn = app.docker.conn
  if (!conn) return refuse(`Docker is unavailable: ${app.docker.error ?? 'Docker is not connected'}`)
  const { docker } = conn
  const container = docker.getContainer(active.container_id)
  let info: Awaited<ReturnType<typeof container.inspect>>
  try {
    info = await container.inspect({ abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) })
  } catch (err) {
    return refuse(isNotFound(err) ? NOT_RUNNING : dockerErrorMessage(err))
  }
  // a deployment names its container; still, only a container of this instance is ever exec'd into
  if (!isOurs(info.Config.Labels, app.instanceId)) return refuse('Service not found')
  if (!info.State.Running || info.State.Paused) return refuse(NOT_RUNNING)
  if (closed) return

  let t: Terminal
  try {
    t = await openTerminal(docker, container, { cols, rows, root })
  } catch (err) {
    return refuse(
      err instanceof NoShellError ? err.message : `The terminal could not open: ${dockerErrorMessage(err)}`,
    )
  }
  if (closed) return void endShell(t)
  term = t

  const project = getProject(app, svc.projectId)
  audit(app.db, {
    actor: user.username,
    action: 'service.terminal',
    target: project ? `${project.slug}/${svc.slug}` : svc.slug,
    detail: root ? 'as root' : undefined,
    ip: req.ip,
  })

  const containerUser = terminalUser(info.Config.User ?? '')
  send({ type: 'ready', user: root ? 'root' : containerUser, containerUser })
  for (const [data, isBinary] of pending.splice(0)) handle(t, data, isBinary)

  // output, held back while the browser is behind (`yes` would otherwise fill the server's memory)
  let paused = false
  t.output.on('data', (chunk: Buffer) => {
    if (socket.readyState !== OPEN) return
    socket.send(chunk, () => {
      if (paused && socket.bufferedAmount < LOW_WATER) {
        paused = false
        t.output.resume()
      }
    })
    if (!paused && socket.bufferedAmount > HIGH_WATER) {
      paused = true
      t.output.pause()
    }
  })

  // the shell ended on its own (exit, or its container stopped): what it printed last goes first
  const ended = new Promise<void>((resolve) => {
    t.output.once('end', resolve)
    t.output.once('close', resolve)
  })
  const [code] = await Promise.all([t.exited, ended])
  if (closed) return
  const stopped = await container.inspect({ abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) }).then(
    (i) => !i.State.Running,
    () => true,
  )
  send({ type: 'exit', code, stopped })
  if (socket.readyState === OPEN) socket.close(1000, 'The shell ended')
}
