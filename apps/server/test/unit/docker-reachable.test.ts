import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder, DockerUnavailableError } from '#/app.ts'
import { startPanel } from '#/bootstrap.ts'
import type { Change } from '#/bus.ts'
import { loadConfig } from '#/config.ts'
import { CALL_TIMEOUT_MS, noAnswerReason } from '#/docker/client.ts'
import { ContainerStates } from '#/docker/state.ts'
import { fixedHostReader } from '#/metrics/host.ts'
import { appRouter } from '#/trpc/router.ts'

// Docker going away after Space station connected to it, and coming back: what notices it, and what says so. Against
// fakes and a fake daemon on a socket of its own; no real Docker.

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} }
const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
  vi.useRealTimers()
})

const refused = () => Object.assign(new Error('connect ECONNREFUSED /d.sock'), { code: 'ECONNREFUSED' })
const flush = () => new Promise<void>((r) => setImmediate(r))

describe('noAnswerReason', () => {
  it('tells a Docker that gave no answer from one that answered with an error', () => {
    expect(noAnswerReason(refused())).toBe('connect ECONNREFUSED /d.sock')
    expect(noAnswerReason(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe(
      'socket hang up',
    )
    // localhost tried as ::1 and 127.0.0.1: an AggregateError without a message
    expect(noAnswerReason(Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' }))).toBe(
      'ECONNREFUSED',
    )
    expect(noAnswerReason(new DOMException('The operation timed out.', 'TimeoutError'))).toBe(
      `Docker did not answer within ${CALL_TIMEOUT_MS / 1000} s`,
    )
    expect(noAnswerReason(Object.assign(new Error('server error'), { statusCode: 500 }))).toBeNull()
    expect(noAnswerReason(Object.assign(new Error('bad'), { code: 'ERR_INVALID_ARG_TYPE' }))).toBeNull()
    expect(noAnswerReason(new TypeError('x is not a function'))).toBeNull()
  })
})

describe('the container states', () => {
  function setup() {
    let down: (() => Error) | null = null
    const streams: PassThrough[] = []
    const answer = async <T>(value: () => T): Promise<T> => {
      if (down) throw down()
      return value()
    }
    const docker = {
      listContainers: () => answer(() => []),
      getEvents: () =>
        answer(() => {
          const s = new PassThrough()
          streams.push(s)
          return s
        }),
    }
    const holder = new DockerHolder()
    holder.conn = { docker } as never
    holder.error = null
    const states = new ContainerStates({ log: quiet, docker: holder, instanceId: 'dr' } as unknown as App)
    cleanup.push(() => states.stop())
    const seen: (string | null)[] = []
    states.onReachableChange = () => void seen.push(holder.unreachable)
    return {
      holder,
      states,
      seen,
      streams,
      fail: (err: (() => Error) | null) => {
        down = err
      },
    }
  }

  it('note a Docker that went away seconds after the event stream ends, and one that is back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { holder, states, seen, streams, fail } = setup()
    await states.start()
    expect(() => holder.requireReachable()).not.toThrow()

    fail(refused)
    streams[0]?.end()
    streams[0]?.resume()
    await flush()
    // a stream that ends says nothing yet: Docker can be fine
    expect(holder.unreachable).toBeNull()
    await vi.advanceTimersByTimeAsync(2000)
    expect(holder.unreachable).toBe('connect ECONNREFUSED /d.sock')
    expect(() => holder.requireReachable()).toThrow(DockerUnavailableError)
    expect(() => holder.requireReachable()).toThrow('connect ECONNREFUSED /d.sock')
    // a deploy that is running still gets its client: its own calls find out
    expect(holder.get()).toBe(holder.conn)
    // told once, not at every retry
    await vi.advanceTimersByTimeAsync(20_000)
    expect(seen).toEqual(['connect ECONNREFUSED /d.sock'])

    fail(null)
    await vi.advanceTimersByTimeAsync(5000)
    expect(holder.unreachable).toBeNull()
    expect(() => holder.requireReachable()).not.toThrow()
    expect(seen).toEqual(['connect ECONNREFUSED /d.sock', null])
  })

  it('look again within seconds after a periodic refresh got no answer, on a stream of its own', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { holder, states, seen, streams, fail } = setup()
    await states.start()
    fail(refused)
    await expect(states.refresh()).rejects.toThrow('ECONNREFUSED')
    expect(holder.unreachable).not.toBeNull()
    expect(streams[0]?.destroyed).toBe(true)

    fail(null)
    await vi.advanceTimersByTimeAsync(2000)
    expect(holder.unreachable).toBeNull()
    expect(streams).toHaveLength(2)
    expect(seen).toEqual(['connect ECONNREFUSED /d.sock', null])
  })

  it('do not take an error Docker answers with for a Docker that is gone', async () => {
    const { holder, states, seen, streams, fail } = setup()
    await states.start()
    fail(() => Object.assign(new Error('server error'), { statusCode: 500 }))
    await expect(states.refresh()).rejects.toThrow('server error')
    expect(holder.unreachable).toBeNull()
    expect(streams[0]?.destroyed).toBe(false)
    expect(seen).toEqual([])
  })
})

describe('Space station when Docker goes away after the start', () => {
  /** An Engine 29 without containers, listening on `socket`. */
  async function daemon(socket: string): Promise<{ stop(): Promise<void> }> {
    const server: Server = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0] ?? ''
      const body = path.endsWith('/version')
        ? { Version: '29.0.0', ApiVersion: '1.52', MinAPIVersion: '1.24', Os: 'linux', Arch: 'arm64' }
        : path.endsWith('/info')
          ? { NCPU: 4, MemTotal: 8e9, Name: 'fake', Driver: 'overlay2' }
          : path.endsWith('/containers/json')
            ? []
            : null
      res.writeHead(body || path.endsWith('/events') ? 200 : 404, { 'content-type': 'application/json' })
      if (path.endsWith('/events')) return res.write('')
      res.end(JSON.stringify(body ?? { message: 'not found' }))
    })
    await new Promise<void>((r) => server.listen(socket, r))
    let stopped = false
    const stop = async () => {
      if (stopped) return
      stopped = true
      const closed = new Promise<void>((r) => server.close(() => r()))
      server.closeAllConnections()
      await closed
    }
    cleanup.push(stop)
    return { stop }
  }

  it('says so in the health check and on the System page, which still shows the rest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'panel-docker-reachable-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const socket = join(dir, 'docker.sock')
    const first = await daemon(socket)
    const panel = await startPanel(
      loadConfig({
        NODE_ENV: 'test',
        SPACE_STATION_DATA_DIR: dir,
        SPACE_STATION_HOST: '127.0.0.1',
        SPACE_STATION_PORT: '0',
        SPACE_STATION_LOG_LEVEL: 'silent',
        SPACE_STATION_DOCKER_HOST: `unix://${socket}`,
      }),
      { retryDocker: false, autoCleanup: false, updateSchedule: false, hostReader: fixedHostReader() },
    )
    cleanup.push(() => panel.close())
    const { app } = panel
    const health = async () => (await fetch(`${panel.url}/api/health`)).json()
    const info = () =>
      appRouter
        .createCaller({
          app,
          user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
          token: 't',
          ip: '127.0.0.1',
          userAgent: 'test',
          secure: false,
          reply: {} as never,
        })
        .system.info()
    expect(await health()).toEqual({ ok: true, docker: true })
    expect(await info()).toMatchObject({ dockerError: null, docker: { name: 'fake', cpus: 4 } })

    const changes: Change['kind'][] = []
    app.bus.onChange((c) => void changes.push(c.kind))
    await first.stop()
    // the page asks Docker itself, so it is right even before the loss is noted
    expect(await info()).toMatchObject({
      version: app.version,
      dataDir: dir,
      docker: null,
      dockerError: expect.stringMatching(/ENOENT|ECONNREFUSED/),
    })
    await expect(app.engine.states.refresh()).rejects.toThrow()
    expect(await health()).toEqual({ ok: true, docker: false })
    expect(changes).toEqual(['system'])

    await daemon(socket)
    await app.engine.states.refresh()
    expect(await health()).toEqual({ ok: true, docker: true })
    expect((await info()).dockerError).toBeNull()
    expect(changes).toEqual(['system', 'system'])
  })
})
