import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { defaultSpec, type ServiceSpec, serviceStatus } from '@space-station/shared'
import Docker from 'dockerode'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { CALL_TIMEOUT_MS, connectDocker, resolveEndpoint } from '#/docker/client.ts'
import { LABEL } from '#/docker/labels.ts'
import { ContainerStates, RESTART_WINDOW_MS } from '#/docker/state.ts'
import { HttpProber, healthGate } from '#/engine/health.ts'
import type { DeploymentLogger } from '#/engine/logger.ts'
import { MetricsSampler, STALE_MS, statsToSample } from '#/metrics/sampler.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { metricsRouter } from '#/trpc/routers/metrics.ts'

type Labels = Record<string, string>
const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })
const warned: string[] = []
const quiet = {
  info() {},
  warn(_o: unknown, msg: string) {
    warned.push(msg)
  },
  error() {},
  debug() {},
  trace() {},
  fatal() {},
}
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
  vi.useRealTimers()
  warned.length = 0
})
/** Lets stream 'data' handlers and other already-queued callbacks run (setImmediate is never faked here). */
const flush = () => new Promise<void>((r) => setImmediate(r))

// ── container states ────────────────────────────────────────────────────────────────────────────────────────────

interface FakeContainer {
  labels: Labels
  state: 'created' | 'running' | 'restarting' | 'exited'
  exitCode: number
  oomKilled: boolean
  restartCount: number
  startedAt: string
  /** Why Docker refused its last start. */
  error?: string
}

class StatesDocker {
  containers = new Map<string, FakeContainer>()
  streams: PassThrough[] = []
  /** Containers whose inspect Docker does not answer (it holds their lock while their start hangs). */
  hung = new Set<string>()
  /** Containers whose inspect Docker answers with this error (their files are damaged, say). */
  broken = new Map<string, Error>()
  /** Containers whose inspect waits for this. */
  slow = new Map<string, Promise<void>>()

  add(id: string, serviceId: string, over: Partial<FakeContainer> = {}) {
    this.containers.set(id, {
      labels: { [LABEL.role]: 'service', [LABEL.serviceId]: serviceId },
      state: 'running',
      exitCode: 0,
      oomKilled: false,
      restartCount: 0,
      startedAt: new Date().toISOString(),
      ...over,
    })
  }

  async listContainers() {
    return [...this.containers].map(([Id, c]) => ({
      Id,
      State: c.state,
      Status: 'Up 1 minute',
      Labels: c.labels,
    }))
  }

  getContainer(id: string) {
    return {
      inspect: async (opts?: { abortSignal?: AbortSignal }) => {
        if (this.hung.has(id))
          // like dockerode once the call's deadline passes
          await new Promise((_, reject) =>
            opts?.abortSignal?.addEventListener('abort', () =>
              reject(
                Object.assign(new Error('The operation was aborted'), {
                  name: 'AbortError',
                  cause: opts.abortSignal?.reason,
                }),
              ),
            ),
          )
        await this.slow.get(id)
        const broken = this.broken.get(id)
        if (broken) throw broken
        const c = this.containers.get(id)
        if (!c) throw dockerError(404, 'no such container')
        return {
          Id: id,
          Name: `/${id}`,
          RestartCount: c.restartCount,
          Config: { Labels: c.labels },
          State: {
            Status: c.state,
            Running: c.state === 'running' || c.state === 'restarting',
            Restarting: c.state === 'restarting',
            ExitCode: c.exitCode,
            OOMKilled: c.oomKilled,
            Error: c.error ?? '',
            StartedAt: c.startedAt,
            FinishedAt: '0001-01-01T00:00:00Z',
          },
        }
      },
    }
  }

  async getEvents() {
    const s = new PassThrough()
    this.streams.push(s)
    return s
  }

  /** What Docker sends for a container of ours; `more` as the attributes of the action itself. */
  event(id: string, action: string, more: Labels = {}) {
    const c = this.containers.get(id)
    const Attributes = { ...c?.labels, ...more }
    this.streams.at(-1)?.write(`${JSON.stringify({ Action: action, Actor: { ID: id, Attributes } })}\n`)
  }
}

function statesSetup() {
  const docker = new StatesDocker()
  const holder = new DockerHolder()
  holder.conn = { docker } as never
  holder.error = null
  const app = { log: quiet, docker: holder, instanceId: 'dsh-test' } as unknown as App
  const states = new ContainerStates(app)
  cleanup.push(() => states.stop())
  const changes: string[] = []
  states.onServiceChange = (id) => void changes.push(id)
  const status = (id: string) =>
    serviceStatus({
      hasActiveDeployment: true,
      desiredState: 'running',
      deploying: false,
      latestFailed: false,
      container: states.get(id),
    })
  return { docker, states, changes, status }
}

describe('the 60 s reconcile and the re-list after a reconnect', () => {
  it('report the services whose containers changed, appeared or went away, and nothing else', async () => {
    const { docker, states, changes } = statesSetup()
    docker.add('a', 'svc_a')
    docker.add('b', 'svc_b')
    docker.containers.set('probe', {
      ...(docker.containers.get('a') as FakeContainer),
      labels: { [LABEL.role]: 'probe' },
    })
    await states.refresh()
    expect(changes.sort()).toEqual(['svc_a', 'svc_b'])

    changes.length = 0
    await states.refresh()
    expect(changes).toEqual([])

    // missed events: `a` crashed, `b` was removed and `c` appeared while the stream was down
    Object.assign(docker.containers.get('a') as FakeContainer, { state: 'exited', exitCode: 1 })
    docker.containers.delete('b')
    docker.add('c', 'svc_c')
    await states.refresh()
    expect(changes.sort()).toEqual(['svc_a', 'svc_b', 'svc_c'])
    expect(states.get('a')?.state).toBe('exited')
    expect(states.get('b')).toBeNull()
  })

  it("lend the drift check the inspects they took, and report a change that the check's own inspect saw", async () => {
    const { docker, states, changes } = statesSetup()
    docker.add('a', 'svc_a')
    const inspects = vi.spyOn(docker, 'getContainer')
    const tick = performance.now()
    await states.refresh()
    expect(inspects).toHaveBeenCalledTimes(1)
    // taken during this tick: reused
    expect((await states.details('a', tick))?.State.Status).toBe('running')
    expect(inspects).toHaveBeenCalledTimes(1)

    // it exited between two re-lists, its event lost: a fresh inspect sees it, and the browsers hear of it
    Object.assign(docker.containers.get('a') as FakeContainer, { state: 'exited', exitCode: 1 })
    changes.length = 0
    expect((await states.details('a', performance.now()))?.State.Status).toBe('exited')
    expect(inspects).toHaveBeenCalledTimes(2)
    expect(states.get('a')?.state).toBe('exited')
    expect(changes).toEqual(['svc_a'])

    docker.containers.delete('a')
    changes.length = 0
    expect(await states.details('a', performance.now())).toBeNull()
    expect(states.get('a')).toBeNull()
    expect(changes).toEqual(['svc_a'])
  })

  it('go on without a container whose inspect Docker does not answer, and read it once Docker does', async () => {
    const { docker, states, changes } = statesSetup()
    docker.add('a', 'svc_a')
    docker.add('stuck', 'svc_b')
    docker.hung.add('stuck')
    const deadlines: { ms: number; ac: AbortController }[] = []
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const ac = new AbortController()
      deadlines.push({ ms, ac })
      return ac.signal
    })
    cleanup.push(() => timeout.mockRestore())
    const refresh = states.refresh()
    await flush()
    expect(deadlines.map((d) => d.ms)).toEqual([CALL_TIMEOUT_MS, CALL_TIMEOUT_MS, CALL_TIMEOUT_MS])
    // the deadlines pass
    for (const d of deadlines) d.ac.abort(new DOMException('The operation timed out.', 'TimeoutError'))
    await refresh
    expect(states.get('a')?.state).toBe('running')
    expect(states.get('stuck')).toBeNull()
    expect(changes).toEqual(['svc_a'])
    expect(warned).toEqual(['Docker did not answer the inspect of a container'])

    docker.hung.delete('stuck')
    await states.refresh()
    expect(states.get('stuck')?.state).toBe('running')
    expect(changes).toEqual(['svc_a', 'svc_b'])
  })

  it('go on without a container whose inspect Docker answers with an error, on the same event stream', async () => {
    const { docker, states, changes } = statesSetup()
    docker.add('a', 'svc_a')
    docker.add('gone', 'svc_c')
    await states.refresh()
    docker.add('bad', 'svc_b')
    docker.broken.set('bad', dockerError(500, 'RWLayer of container bad is unexpectedly nil'))
    docker.containers.delete('gone')
    Object.assign(docker.containers.get('a') as FakeContainer, { state: 'exited', exitCode: 1 })
    changes.length = 0
    await states.start()
    expect(changes.sort()).toEqual(['svc_a', 'svc_c'])
    expect(states.get('a')?.state).toBe('exited')
    expect(states.get('gone')).toBeNull()
    expect(states.get('bad')).toBeNull()
    expect(warned).toEqual(['Docker cannot inspect a container'])
    // the stream stays: events still arrive on it
    expect(docker.streams).toHaveLength(1)
    expect(docker.streams[0]?.destroyed).toBe(false)

    // a connection that failed says nothing about one container: the refresh fails
    docker.broken.set('bad', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
    await expect(states.refresh()).rejects.toThrow('ECONNREFUSED')
  })

  it('keep a container that a deploy started while their inspects ran', async () => {
    const { docker, states } = statesSetup()
    docker.add('a', 'svc_a')
    let answer = () => {}
    docker.slow.set('a', new Promise<void>((r) => (answer = r)))
    const refresh = states.refresh()
    await flush()
    // not in the list the refresh read
    docker.add('b', 'svc_b')
    await states.inspect('b')
    answer()
    await refresh
    expect(states.get('a')?.state).toBe('running')
    expect(states.get('b')?.state).toBe('running')

    // removed since: the next one forgets it
    docker.containers.delete('b')
    await states.refresh()
    expect(states.get('b')).toBeNull()
  })

  it('keep going when a listener throws, and stay silent once stopped', async () => {
    const { docker, states, changes } = statesSetup()
    docker.add('a', 'svc_a')
    docker.add('b', 'svc_b')
    states.onServiceChange = (id) => {
      if (id === 'svc_a') throw new Error('database is closed')
      changes.push(id)
    }
    await states.refresh()
    expect(changes).toEqual(['svc_b'])
    expect(warned).toContain('reporting a container change failed')

    states.stop()
    changes.length = 0
    docker.containers.delete('b')
    await states.refresh()
    expect(changes).toEqual([])
  })
})

describe('a crash loop that Docker restarts faster than Space station looks', () => {
  it('shows as crashing, or out of memory, until the restarts are 10 minutes old', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, states, changes, status } = statesSetup()
    docker.add('a', 'svc_a')
    await states.start()
    expect(status('a')).toBe('online')
    changes.length = 0

    // ran 11 s, exited 1, restarted 100 ms later: die and start fall into one inspect, which sees 'running'
    const crash = async (events: string[]) => {
      const c = docker.containers.get('a') as FakeContainer
      c.restartCount++
      c.startedAt = new Date().toISOString()
      for (const e of events) docker.event('a', e)
      await flush()
      await vi.advanceTimersByTimeAsync(200)
      await flush()
    }
    await crash(['die', 'start'])
    expect(states.get('a')).toMatchObject({ state: 'running', recentRestarts: 1, lastRestartOom: false })
    expect(status('a')).toBe('crashing')
    expect(changes).toEqual(['svc_a'])

    // the kernel killed it: Docker sends oom before die, and has cleared OOMKilled again by the inspect
    await vi.advanceTimersByTimeAsync(60_000)
    await crash(['oom', 'die', 'start'])
    expect(states.get('a')).toMatchObject({ oomKilled: false, recentRestarts: 2, lastRestartOom: true })
    expect(status('a')).toBe('oom')

    await vi.advanceTimersByTimeAsync(60_000)
    await crash(['die', 'start'])
    expect(status('a')).toBe('crashing')

    // ten quiet minutes later it is online again, and browsers are told so
    changes.length = 0
    await vi.advanceTimersByTimeAsync(RESTART_WINDOW_MS + 1000)
    expect(states.get('a')?.recentRestarts).toBe(0)
    expect(status('a')).toBe('online')
    expect(changes).toEqual(['svc_a'])
  })

  it('stays crashing, or out of memory, when the restart backoff puts the die and the start in inspects of their own', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, states, status } = statesSetup()
    docker.add('a', 'svc_a')
    await states.start()
    const c = docker.containers.get('a') as FakeContainer
    const settle = async () => {
      await flush()
      await vi.advanceTimersByTimeAsync(200)
      await flush()
    }
    // runs of 3 s: Docker raises RestartCount and shows 'restarting' before the 'die', and starts the next run only
    // after a backoff that doubles each time (400 ms, 800 ms, …): two inspects, the second with the same count
    for (let n = 1; n <= 4; n++) {
      Object.assign(c, { state: 'restarting', restartCount: n, exitCode: 1 })
      docker.event('a', 'die')
      await settle()
      expect(states.get('a')).toMatchObject({ state: 'restarting', recentRestarts: n })
      expect(status('a')).toBe('crashing')
      await vi.advanceTimersByTimeAsync(100 * 2 ** n)
      Object.assign(c, { state: 'running', exitCode: 0, startedAt: new Date().toISOString() })
      docker.event('a', 'start')
      await settle()
      expect(states.get('a')).toMatchObject({ state: 'running', recentRestarts: n })
      expect(status('a')).toBe('crashing')
      await vi.advanceTimersByTimeAsync(3000)
    }

    // the kernel killed it: out of memory while Docker waits, and still once the next run started
    Object.assign(c, { state: 'restarting', restartCount: 5, exitCode: 137, oomKilled: true })
    docker.event('a', 'oom')
    docker.event('a', 'die')
    await settle()
    expect(status('a')).toBe('oom')
    // looked at again while it waits, as the General tab, the drift check and the end of a deploy do
    await states.details('a', performance.now())
    await vi.advanceTimersByTimeAsync(3200)
    Object.assign(c, { state: 'running', exitCode: 0, oomKilled: false, startedAt: new Date().toISOString() })
    docker.event('a', 'start')
    await settle()
    expect(states.get('a')).toMatchObject({ recentRestarts: 5, lastRestartOom: true })
    expect(status('a')).toBe('oom')

    // which does not make the next crash one of memory too
    Object.assign(c, { restartCount: 6, startedAt: new Date(Date.now() + 1).toISOString() })
    docker.event('a', 'die', { exitCode: '3' })
    docker.event('a', 'start')
    await settle()
    expect(states.get('a')).toMatchObject({ recentRestarts: 6, lastRestartOom: false, lastExitCode: 3 })
    expect(status('a')).toBe('crashing')

    // the admin's Restart resets RestartCount: a new run with a clean record
    Object.assign(c, { restartCount: 0, startedAt: new Date(Date.now() + 1).toISOString() })
    docker.event('a', 'die')
    docker.event('a', 'start')
    await settle()
    expect(states.get('a')).toMatchObject({ recentRestarts: 0, lastRestartOom: false })
    expect(status('a')).toBe('online')
  })

  it("does not count Space station's own restart, nor restarts from before Space station started", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, states, status } = statesSetup()
    // a host reboot: an old RestartCount with a fresh StartedAt
    docker.add('a', 'svc_a', { restartCount: 5 })
    await states.start()
    expect(status('a')).toBe('online')

    // `docker restart` (the panel's Restart) resets RestartCount
    const c = docker.containers.get('a') as FakeContainer
    c.restartCount = 0
    c.startedAt = new Date().toISOString()
    docker.event('a', 'die')
    docker.event('a', 'start')
    await flush()
    await vi.advanceTimersByTimeAsync(200)
    await flush()
    expect(states.get('a')?.recentRestarts).toBe(0)
    expect(status('a')).toBe('online')
  })

  it('remembers an OOM kill of a run until its restart, however long the die takes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, states, status } = statesSetup()
    docker.add('a', 'svc_a')
    await states.start()
    const c = docker.containers.get('a') as FakeContainer
    const settle = async () => {
      await flush()
      await vi.advanceTimersByTimeAsync(200)
      await flush()
    }

    // as seen on Engine 29: the kernel kills a child, Docker marks the running container OOMKilled at once...
    c.oomKilled = true
    docker.event('a', 'oom')
    await settle()
    expect(status('a')).toBe('online')
    // ...and dies 6 s later; the restart policy's start clears the mark before the inspect
    await vi.advanceTimersByTimeAsync(6000)
    Object.assign(c, { oomKilled: false, restartCount: 1, startedAt: new Date().toISOString() })
    docker.event('a', 'die')
    docker.event('a', 'start')
    await settle()
    expect(status('a')).toBe('oom')

    // the mark belonged to that run: the next crash is a plain one
    Object.assign(c, { restartCount: 2, startedAt: new Date().toISOString() })
    docker.event('a', 'die')
    docker.event('a', 'start')
    await settle()
    expect(status('a')).toBe('crashing')

    // an OOM the container survived, then the panel's Restart (a new run): a later crash is not an OOM
    c.oomKilled = true
    docker.event('a', 'oom')
    await settle()
    Object.assign(c, { oomKilled: false, restartCount: 0, startedAt: new Date(Date.now() + 1).toISOString() })
    docker.event('a', 'die')
    docker.event('a', 'start')
    await settle()
    expect(status('a')).toBe('online')
    Object.assign(c, { restartCount: 1, startedAt: new Date(Date.now() + 2).toISOString() })
    docker.event('a', 'die')
    docker.event('a', 'start')
    await settle()
    expect(states.get('a')).toMatchObject({ recentRestarts: 1, lastRestartOom: false })
  })

  it('counts every restart that fits in the window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, states } = statesSetup()
    docker.add('a', 'svc_a')
    await states.start()
    const c = docker.containers.get('a') as FakeContainer
    // runs of 10 s, each restarted after 100 ms
    for (let n = 1; n <= 58; n++) {
      await vi.advanceTimersByTimeAsync(10_100)
      Object.assign(c, { restartCount: n, startedAt: new Date().toISOString() })
      docker.event('a', 'die', { exitCode: '1' })
      docker.event('a', 'start')
      await flush()
      await vi.advanceTimersByTimeAsync(151)
      await flush()
    }
    expect(states.get('a')?.recentRestarts).toBe(58)
  })

  it('starts with a clean record when asked, as for another memory limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, states, changes, status } = statesSetup()
    docker.add('a', 'svc_a')
    await states.start()
    const c = docker.containers.get('a') as FakeContainer
    c.oomKilled = true
    docker.event('a', 'oom')
    Object.assign(c, { oomKilled: false, restartCount: 1, startedAt: new Date(Date.now() + 1).toISOString() })
    docker.event('a', 'die', { exitCode: '137' })
    docker.event('a', 'start')
    await flush()
    await vi.advanceTimersByTimeAsync(200)
    await flush()
    expect(status('a')).toBe('oom')
    states.forgetRestarts('a')
    expect(states.get('a')).toMatchObject({ recentRestarts: 0, lastRestartOom: false, lastExitCode: null })
    expect(status('a')).toBe('online')
    changes.length = 0
    await vi.advanceTimersByTimeAsync(RESTART_WINDOW_MS)
    expect(changes).toEqual([])
  })

  it('keeps that clean record when the container was waiting for its next try, and is looked at then', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, states, status } = statesSetup()
    docker.add('a', 'svc_a')
    await states.start()
    const c = docker.containers.get('a') as FakeContainer
    const settle = async () => {
      await flush()
      await vi.advanceTimersByTimeAsync(200)
      await flush()
    }
    Object.assign(c, { state: 'restarting', restartCount: 1, exitCode: 137, oomKilled: true })
    docker.event('a', 'oom')
    docker.event('a', 'die', { exitCode: '137' })
    await settle()
    expect(status('a')).toBe('oom')
    // a live update of the memory limit, which ends with a look at the container
    states.forgetRestarts('a')
    await states.details('a', performance.now())
    Object.assign(c, { state: 'running', exitCode: 0, oomKilled: false, startedAt: new Date().toISOString() })
    docker.event('a', 'start')
    await settle()
    expect(status('a')).toBe('online')
    // the run with the new limit ends for another reason
    await vi.advanceTimersByTimeAsync(60_000)
    Object.assign(c, { restartCount: 2, startedAt: new Date(Date.now() + 1).toISOString() })
    docker.event('a', 'die', { exitCode: '3' })
    docker.event('a', 'start')
    await settle()
    expect(states.get('a')).toMatchObject({ recentRestarts: 1, lastRestartOom: false, lastExitCode: 3 })
    expect(status('a')).toBe('crashing')
  })

  it("starts with a clean record after Space station's own start or restart", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, states, changes, status } = statesSetup()
    docker.add('a', 'svc_a')
    await states.start()
    const c = docker.containers.get('a') as FakeContainer
    const settle = async () => {
      await flush()
      await vi.advanceTimersByTimeAsync(200)
      await flush()
    }
    Object.assign(c, { restartCount: 1, startedAt: new Date().toISOString() })
    docker.event('a', 'die')
    docker.event('a', 'start')
    await settle()
    expect(status('a')).toBe('crashing')

    // a minute later the admin restarts it (`docker restart` resets RestartCount): it runs, it is not crashing
    await vi.advanceTimersByTimeAsync(60_000)
    Object.assign(c, { restartCount: 0, startedAt: new Date().toISOString() })
    docker.event('a', 'die')
    docker.event('a', 'start')
    await settle()
    expect(states.get('a')).toMatchObject({ recentRestarts: 0, lastRestartOom: false })
    expect(status('a')).toBe('online')

    // and the old crash's window ends without another report
    changes.length = 0
    await vi.advanceTimersByTimeAsync(RESTART_WINDOW_MS)
    expect(changes).toEqual([])
  })
})

describe('how the last run of a container ended', () => {
  /** A started tracker of one running container, and what lets its events and the inspect after them through. */
  async function tracked(over: Partial<FakeContainer> = {}) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const s = statesSetup()
    s.docker.add('a', 'svc_a', over)
    await s.states.start()
    s.changes.length = 0
    const settle = async () => {
      await flush()
      await vi.advanceTimersByTimeAsync(200)
      await flush()
    }
    return { ...s, c: s.docker.containers.get('a') as FakeContainer, settle }
  }

  it("is known from the 'die' event while the container runs again, when an inspect says 0", async () => {
    const { docker, states, c, settle, status } = await tracked()
    expect(states.get('a')?.lastExitCode).toBeNull()
    Object.assign(c, { restartCount: 1, startedAt: new Date(Date.now() + 1).toISOString() })
    docker.event('a', 'die', { exitCode: '3' })
    docker.event('a', 'start')
    // at once, before the inspect
    await flush()
    expect(states.get('a')?.lastExitCode).toBe(3)
    await settle()
    expect(states.get('a')).toMatchObject({ state: 'running', exitCode: null, lastExitCode: 3 })
    expect(status('a')).toBe('crashing')

    // every crash gives its own
    Object.assign(c, { restartCount: 2, startedAt: new Date(Date.now() + 2).toISOString() })
    docker.event('a', 'die', { exitCode: '0' })
    docker.event('a', 'start')
    await settle()
    expect(states.get('a')).toMatchObject({ recentRestarts: 2, lastExitCode: 0 })
  })

  it('is read from a container that is down, or waits for its next try, when no event told of it', async () => {
    const { docker, states, c } = await tracked()
    Object.assign(c, { state: 'restarting', exitCode: 1, restartCount: 1 })
    await states.refresh()
    // Docker says that it runs, and gives the code of the crash
    expect(states.get('a')).toMatchObject({ state: 'restarting', exitCode: null, lastExitCode: 1 })
    Object.assign(c, { state: 'exited', exitCode: 2 })
    await states.refresh()
    expect(states.get('a')).toMatchObject({ exitCode: 2, lastExitCode: 2 })

    // an event without a code changes nothing
    docker.event('a', 'die')
    await flush()
    expect(states.get('a')?.lastExitCode).toBe(2)
  })

  it("is dropped by Space station's own restart, whose stop gives a code too", async () => {
    const { docker, states, c, settle, status } = await tracked()
    Object.assign(c, { restartCount: 1, startedAt: new Date(Date.now() + 1).toISOString() })
    docker.event('a', 'die', { exitCode: '3' })
    docker.event('a', 'start')
    await settle()
    expect(states.get('a')).toMatchObject({ recentRestarts: 1, lastExitCode: 3 })

    // `docker restart` stops it (143) and resets RestartCount
    await vi.advanceTimersByTimeAsync(60_000)
    Object.assign(c, { restartCount: 0, startedAt: new Date().toISOString() })
    docker.event('a', 'die', { exitCode: '143' })
    docker.event('a', 'start')
    await settle()
    expect(states.get('a')).toMatchObject({ recentRestarts: 0, lastExitCode: null })
    expect(status('a')).toBe('online')
  })

  it('is not what Docker has after a start it refused: the code of the run before, or 128', async () => {
    const { docker, states, c, changes, settle } = await tracked()
    Object.assign(c, { state: 'exited', exitCode: 3 })
    docker.event('a', 'die', { exitCode: '3' })
    await settle()
    expect(states.get('a')).toMatchObject({ exitCode: 3, lastExitCode: 3, startFailed: false })
    changes.length = 0

    // Docker sends no event for it, and the container's state and exit code are the same: the re-list passes it by
    const error = 'Bind for 0.0.0.0:8080 failed: port is already allocated'
    c.error = error
    await states.refresh()
    expect(states.get('a')?.startFailed).toBe(false)
    expect(changes).toEqual([])
    // so whoever asked for the start has it read again, which tells the pages
    await states.details('a', performance.now())
    expect(states.get('a')).toMatchObject({ startFailed: true, lastExitCode: 3 })
    expect(changes).toEqual(['svc_a'])

    // the next start that works clears it
    Object.assign(c, {
      state: 'running',
      exitCode: 0,
      error: '',
      startedAt: new Date(Date.now() + 1).toISOString(),
    })
    docker.event('a', 'start')
    await settle()
    expect(states.get('a')).toMatchObject({ startFailed: false, lastExitCode: null })

    // in place of a 0, Docker puts 128
    Object.assign(c, { state: 'exited', exitCode: 0 })
    docker.event('a', 'die', { exitCode: '0' })
    await settle()
    Object.assign(c, { exitCode: 128, error })
    await states.details('a', performance.now())
    expect(states.get('a')).toMatchObject({ startFailed: true, exitCode: 128, lastExitCode: 0 })
  })

  it('is not that of an older crash when the last one was missed, as the event stream was down', async () => {
    const { docker, states, c, settle } = await tracked()
    const first = Date.parse(c.startedAt)
    Object.assign(c, { restartCount: 1, startedAt: new Date(Date.now() + 1).toISOString() })
    docker.event('a', 'die', { exitCode: '137' })
    docker.event('a', 'start')
    await settle()
    await vi.advanceTimersByTimeAsync(RESTART_WINDOW_MS + 100)
    expect(states.get('a')).toMatchObject({ recentRestarts: 0, lastExitCode: 137 })

    docker.streams.at(-1)?.end()
    await flush()
    Object.assign(c, { restartCount: 2, startedAt: new Date().toISOString() })
    // the new stream is there after 2 s; the drift check's inspect finds the restart
    await vi.advanceTimersByTimeAsync(2500)
    await flush()
    await states.details('a', performance.now())
    expect(states.get('a')).toMatchObject({ recentRestarts: 1, lastExitCode: null })
    // when that run began holds: the one that was missed began then, or later
    expect(states.lastRunStart('a')).toBe(first)

    // the next crash tells its own again
    Object.assign(c, { restartCount: 3, startedAt: new Date(Date.now() + 1).toISOString() })
    docker.event('a', 'die', { exitCode: '1' })
    docker.event('a', 'start')
    await settle()
    expect(states.get('a')).toMatchObject({ recentRestarts: 2, lastExitCode: 1 })
  })

  it('comes with the start of that run, which Docker no longer has once the next one runs', async () => {
    const { docker, states, c, settle } = await tracked()
    const [first, second, third] = [0, 1000, 2000].map((ms) => Date.parse(c.startedAt) + ms) as [
      number,
      number,
      number,
    ]
    const iso = (ms: number) => new Date(ms).toISOString()
    expect(states.lastRunStart('a')).toBeNull()
    // the inspect after both events sees the second run only
    Object.assign(c, { restartCount: 1, startedAt: iso(second) })
    docker.event('a', 'die', { exitCode: '3' })
    docker.event('a', 'start')
    await settle()
    expect(states.get('a')?.startedAt).toBe(second)
    expect(states.lastRunStart('a')).toBe(first)

    // while it waits for its next try, Docker itself has the start of the run that ended
    Object.assign(c, { state: 'restarting', exitCode: 3, restartCount: 2 })
    await states.details('a', performance.now())
    expect(states.lastRunStart('a')).toBe(second)
    Object.assign(c, { state: 'running', exitCode: 0, startedAt: iso(third) })
    await states.details('a', performance.now())
    expect(states.lastRunStart('a')).toBe(second)

    // gone with the exit code, after Space station's own restart
    Object.assign(c, { restartCount: 0, startedAt: iso(third + 1000) })
    docker.event('a', 'die', { exitCode: '143' })
    docker.event('a', 'start')
    await settle()
    expect(states.lastRunStart('a')).toBeNull()
  })

  it('is unknown of a container whose first start Docker refused', async () => {
    const { states } = await tracked({
      state: 'created',
      exitCode: 128,
      error: 'Bind for 0.0.0.0:8080 failed: port is already allocated',
    })
    expect(states.get('a')).toMatchObject({ state: 'created', startFailed: true, lastExitCode: null })
  })
})

describe('a start that Docker refused without a word on the container', () => {
  const GONE = 'invalid mount config for type "bind": stat /mnt/nas/films: stale NFS file handle'
  /** A container that was stopped, whose start Docker then answers with a 400. */
  async function refused() {
    const s = statesSetup()
    s.docker.add('a', 'svc_a', { state: 'exited', exitCode: 143 })
    await s.states.refresh()
    s.changes.length = 0
    const c = s.docker.containers.get('a') as FakeContainer
    await s.states.startRefused('a', dockerError(400, GONE))
    return { ...s, c }
  }

  it('is kept with its reason and told, and stays through a later look at the container', async () => {
    const { states, changes, status } = await refused()
    // Docker has the same state and exit code as before, and no error
    expect(states.get('a')).toMatchObject({ state: 'exited', exitCode: 143, startFailed: true })
    expect(status('a')).toBe('crashed')
    expect(states.refusedWith('a')).toBe(GONE)
    expect(changes).toEqual(['svc_a'])
    await states.refresh()
    await states.details('a', performance.now())
    expect(states.refusedWith('a')).toBe(GONE)
    // refused again, for another reason: told again, as nothing else changed
    await states.startRefused('a', dockerError(400, 'another reason'))
    expect(states.refusedWith('a')).toBe('another reason')
    expect(changes).toEqual(['svc_a', 'svc_a'])
  })

  it('is over once the container runs, or ran since, however short', async () => {
    const runs = await refused()
    Object.assign(runs.c, { state: 'running', exitCode: 0, startedAt: ago(-1000) })
    await runs.states.details('a', performance.now())
    expect(runs.states.get('a')?.startFailed).toBe(false)
    expect(runs.states.refusedWith('a')).toBeNull()

    const ran = await refused()
    Object.assign(ran.c, { exitCode: 1, startedAt: ago(-1000) })
    await ran.states.details('a', performance.now())
    expect(ran.states.get('a')).toMatchObject({ state: 'exited', exitCode: 1, startFailed: false })
  })

  it('gives way to an error that Docker notes itself, and goes with the container', async () => {
    const { docker, states, c } = await refused()
    c.error = 'port is already allocated'
    await states.startRefused('a', dockerError(500, 'port is already allocated'))
    expect(states.get('a')?.startFailed).toBe(true)
    expect(states.refusedWith('a')).toBeNull()

    c.error = ''
    await states.startRefused('a', dockerError(400, GONE))
    docker.containers.delete('a')
    await states.details('a', performance.now())
    expect(states.refusedWith('a')).toBeNull()
  })

  it('comes before the error of an earlier start, which Docker keeps until one works', async () => {
    const { states, c } = await refused()
    c.error = 'Bind for 0.0.0.0:8080 failed: port is already allocated'
    await states.startRefused('a', dockerError(500, `Cannot restart container a: ${c.error}`))
    expect(states.refusedWith('a')).toBeNull()

    // the port is free again, and now the folder is gone
    await states.startRefused('a', dockerError(400, GONE))
    await states.details('a', performance.now())
    expect(states.refusedWith('a')).toBe(GONE)
    // until Docker notes another error
    c.error = 'no such device'
    await states.details('a', performance.now())
    expect(states.refusedWith('a')).toBeNull()
  })

  it('is no refusal when the container runs, when it is gone, or when Docker gave no answer', async () => {
    const { docker, states, changes } = statesSetup()
    docker.add('a', 'svc_a')
    docker.add('b', 'svc_b', { state: 'exited', exitCode: 143 })
    docker.add('c', 'svc_c', { state: 'exited', exitCode: 143 })
    await states.refresh()
    changes.length = 0
    // a restart whose stop failed
    await states.startRefused('a', dockerError(500, 'did not receive an exit event'))
    await states.startRefused('b', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
    docker.containers.delete('c')
    await states.startRefused('c', dockerError(404, 'no such container'))
    expect(['a', 'b', 'c'].map((id) => states.refusedWith(id))).toEqual([null, null, null])
    expect(states.get('b')?.startFailed).toBe(false)
    // read again and told all the same: what the pages have may be old
    expect(changes).toEqual(['svc_a', 'svc_b', 'svc_c'])
  })
})

// ── the health gate ─────────────────────────────────────────────────────────────────────────────────────────────

interface TargetState {
  Running: boolean
  Restarting: boolean
  StartedAt: string
  RestartCount?: number
  ExitCode?: number
}

/** A fake target container (whose inspect answers come from `next`) plus busybox probe helpers. */
class GateDocker {
  next: (call: number) => TargetState = () => ({ Running: true, Restarting: false, StartedAt: ago(60_000) })
  calls = 0
  created: { Cmd: string[] }[] = []
  helpers = new Map<string, { running: boolean }>()
  removed: string[] = []
  modem = {
    demuxStream: (stream: PassThrough, out: PassThrough) => stream.on('data', (d: Buffer) => out.write(d)),
  }

  getImage() {
    return { inspect: async () => ({ Id: 'sha256:busybox', RepoDigests: [], Config: {} }) }
  }

  async createContainer(o: { Cmd: string[] }) {
    const id = `helper${this.created.length + 1}`
    this.created.push(o)
    this.helpers.set(id, { running: true })
    return this.getContainer(id)
  }

  getContainer(id: string) {
    return {
      id,
      inspect: async () => {
        const s = this.next(++this.calls)
        return {
          RestartCount: s.RestartCount ?? 0,
          State: {
            Status: s.Restarting ? 'restarting' : s.Running ? 'running' : 'exited',
            Running: s.Running,
            Restarting: s.Restarting,
            OOMKilled: false,
            ExitCode: s.ExitCode ?? 0,
            StartedAt: s.StartedAt,
          },
        }
      },
      start: async () => {},
      // like Docker: an AutoRemove helper whose sleep ended is gone already
      remove: async () => {
        if (!this.helpers.delete(id)) throw dockerError(404, `No such container: ${id}`)
        this.removed.push(id)
      },
      exec: async () => {
        const h = this.helpers.get(id)
        if (!h) throw dockerError(404, `No such container: ${id}`)
        if (!h.running) throw dockerError(409, `container ${id} is not running`)
        return {
          start: async () => {
            const s = new PassThrough()
            s.end('HTTP/1.1 200 OK\r\n')
            return s
          },
          inspect: async () => ({ ExitCode: 0 }),
        }
      },
    }
  }
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

function gateSetup(deploy: Partial<ServiceSpec['deploy']>) {
  const docker = new GateDocker()
  const base = defaultSpec({ type: 'image', image: 'app:1' })
  const spec: ServiceSpec = {
    ...base,
    deploy: { ...base.deploy, restartPolicy: 'unless-stopped', ...deploy },
  }
  const lines: string[] = []
  const log = { sys: (s: string) => lines.push(s), err: (s: string) => lines.push(s) }
  const app = { log: quiet, instanceId: 'dsh-test' } as unknown as App
  const run = (extra: { lastRestartOom?: () => boolean } = {}) =>
    healthGate({
      app,
      docker: docker as unknown as Docker,
      containerId: 'target',
      spec,
      probeHost: 'localhost',
      imageHasHealthcheck: false,
      redact: (text) => text,
      log: log as unknown as DeploymentLogger,
      signal: new AbortController().signal,
      ...extra,
    })
  return { docker, lines, run, app }
}

describe('the health gate on a container in restart backoff', () => {
  // Docker reports Running *and* Restarting during the backoff, with StartedAt still at the last run
  const backoff = (): TargetState => ({
    Running: true,
    Restarting: true,
    StartedAt: ago(60_000),
    RestartCount: 7,
    ExitCode: 1,
  })

  it('does not count the backoff as uptime', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, lines, run } = gateSetup({
      healthcheck: { type: 'uptime', seconds: 5 },
      healthTimeoutSeconds: 20,
      watchSeconds: 0,
    })
    docker.next = backoff
    const result = run()
    await vi.advanceTimersByTimeAsync(25_000)
    expect(await result).toEqual({
      ok: false,
      reason: 'Not healthy after 20s (The container exited with code 1; Docker is restarting it)',
    })
    expect(lines).not.toContain('Health check passed')
  })

  it('passes once the container has really run N seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, lines, run } = gateSetup({
      healthcheck: { type: 'uptime', seconds: 5 },
      healthTimeoutSeconds: 60,
      watchSeconds: 0,
    })
    let startedAt = ''
    docker.next = (call) => {
      if (call <= 3) return backoff()
      startedAt ||= new Date().toISOString()
      return { Running: true, Restarting: false, StartedAt: startedAt, RestartCount: 8 }
    }
    const result = run()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await result).toEqual({ ok: true })
    expect(lines).toContain('The container exited with code 1; Docker is restarting it')
    // three polls in backoff, then five seconds of real uptime
    expect(docker.calls).toBeGreaterThanOrEqual(9)
  })

  it('fails the watch as soon as the container is restarting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, run } = gateSetup({
      healthcheck: { type: 'uptime', seconds: 5 },
      healthTimeoutSeconds: 60,
      watchSeconds: 10,
    })
    // healthy for the gate and the watch's first look, then in backoff with the RestartCount not yet read again
    docker.next = (call) =>
      call <= 2 ? { Running: true, Restarting: false, StartedAt: ago(60_000), RestartCount: 7 } : backoff()
    const result = run()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await result).toEqual({
      ok: false,
      reason: 'The container crashed during the watch period (exit code 1)',
    })
  })

  it('names no exit code in the watch when Docker runs the container again already', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    for (const [oom, reason] of [
      [false, 'The container crashed during the watch period and Docker restarted it: see its output'],
      // Docker cleared its own mark with the new run; the state tracker saw the kill
      [true, 'The container ran out of memory (OOM killed)'],
    ] as const) {
      const { docker, run } = gateSetup({
        healthcheck: { type: 'uptime', seconds: 5 },
        healthTimeoutSeconds: 60,
        watchSeconds: 10,
      })
      // the exit code of the new run: Docker sets it back to 0 as it starts it
      docker.next = (call) => ({
        Running: true,
        Restarting: false,
        StartedAt: ago(60_000),
        RestartCount: call <= 2 ? 0 : 1,
        ExitCode: 0,
      })
      const result = run({ lastRestartOom: () => oom })
      await vi.advanceTimersByTimeAsync(15_000)
      expect(await result).toEqual({ ok: false, reason })
    }
  })
})

describe('the HTTP probe helper', () => {
  it('lives as long as the gate can, and is removed after it', async () => {
    const { docker, run } = gateSetup({
      healthcheck: { type: 'http', port: 8080, path: '/health' },
      healthTimeoutSeconds: 900,
      watchSeconds: 0,
    })
    expect(await run()).toEqual({ ok: true })
    expect(docker.created.map((o) => o.Cmd)).toEqual([['sleep', '960']])
    expect(docker.removed).toEqual(['helper1'])
  })

  it('is made again when it exited (404) or stopped (409)', async () => {
    const { docker, app } = gateSetup({})
    const prober = new HttpProber(app, docker as unknown as Docker, 'target', 180)
    const probe = () => prober.probe(8080, '/health', 'localhost', '2026-12-05T10:00:00Z')
    expect(await probe()).toBe(200)

    // its sleep ended and Docker removed it (AutoRemove)
    docker.helpers.delete('helper1')
    await expect(probe()).rejects.toMatchObject({ statusCode: 404 })
    expect(await probe()).toBe(200)

    const helper2 = docker.helpers.get('helper2')
    if (helper2) helper2.running = false
    await expect(probe()).rejects.toMatchObject({ statusCode: 409 })
    expect(await probe()).toBe(200)

    expect(docker.created).toHaveLength(3)
    await prober.dispose()
    expect(docker.removed).toEqual(['helper2', 'helper3'])
  })
})

// ── metrics ─────────────────────────────────────────────────────────────────────────────────────────────────────

const MB = 1024 * 1024

interface StatsContainer {
  id: string
  serviceId: string
  cpu: number
  mem: number
  rx: number
  tx: number
}

class StatsDocker {
  running: StatsContainer[] = []
  /** Runs while Docker reads a container's stats (Docker waits for its next reading: 1–2 s, or more on a busy host). */
  reading: (id: string, signal?: AbortSignal) => Promise<void> = async () => {}

  async listContainers() {
    return this.running.map((c) => ({ Id: c.id, Labels: { [LABEL.serviceId]: c.serviceId } }))
  }

  getContainer(id: string) {
    return {
      stats: async (opts?: { abortSignal?: AbortSignal }) => {
        await this.reading(id, opts?.abortSignal)
        const c = this.running.find((x) => x.id === id)
        if (!c) throw dockerError(404, 'no such container')
        return {
          cpu_stats: { cpu_usage: { total_usage: 1000 + c.cpu }, system_cpu_usage: 10_100, online_cpus: 1 },
          precpu_stats: { cpu_usage: { total_usage: 1000 }, system_cpu_usage: 10_000 },
          memory_stats: { usage: c.mem, limit: 1024 * MB, stats: {} },
          networks: { eth0: { rx_bytes: c.rx, tx_bytes: c.tx } },
        }
      },
    }
  }
}

function samplerSetup() {
  vi.useFakeTimers({ toFake: ['Date'] })
  // the start of a minute
  vi.setSystemTime(Math.ceil(Date.now() / 60_000) * 60_000)
  const docker = new StatsDocker()
  const writes: Record<string, number | string>[] = []
  const db = {
    run(sql: string, params: Record<string, number | string>) {
      if (sql.includes('INSERT INTO metrics_1m')) writes.push(params)
    },
  }
  const app = { log: quiet, db, docker: { conn: { docker } }, instanceId: 'dsh-test' } as unknown as App
  return { docker, writes, sampler: new MetricsSampler(app), app }
}

describe('metrics while a start-first deploy runs two containers of a service', () => {
  it('records one sample per tick: usage and traffic summed, network rates per container', async () => {
    const { docker, writes, sampler } = samplerSetup()
    const old = { id: 'old', serviceId: 'svc_w', cpu: 2, mem: 300 * MB, rx: 0, tx: 0 }
    const neu = { id: 'new', serviceId: 'svc_w', cpu: 60, mem: 180 * MB, rx: 0, tx: 0 }
    docker.running = [old, neu]
    await sampler.tick()
    // a sample every 10 s
    vi.advanceTimersByTime(10_000)
    old.rx += 10 * MB
    neu.rx += 20 * MB
    neu.tx += 10 * MB
    await sampler.tick()

    const recent = sampler.recent('svc_w')
    expect(recent).toHaveLength(2)
    expect(recent[1]).toMatchObject({ cpu: 62, mem: 480 * MB, rx: 3 * MB, tx: 1 * MB })

    // the deploy is done: the old container stopped
    docker.running = [neu]
    vi.advanceTimersByTime(10_000)
    neu.rx += 10 * MB
    await sampler.tick()
    expect(sampler.recent('svc_w').at(-1)).toMatchObject({ cpu: 60, mem: 180 * MB, rx: 1 * MB })

    // the next minute stores the finished one: the average of per-tick totals, and the bytes moved in it
    vi.advanceTimersByTime(40_000)
    await sampler.tick()
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ s: 'svc_w', mem: 380 * MB, rx: (10 + 20 + 10) * MB, tx: 10 * MB })
  })
})

describe('metrics while Docker does not answer for one container', () => {
  it('leave that container out once its deadline passes, and go on for the others', async () => {
    const { docker, sampler } = samplerSetup()
    docker.running = [
      { id: 'good', serviceId: 'svc_g', cpu: 40, mem: 300 * MB, rx: 0, tx: 0 },
      { id: 'hung', serviceId: 'svc_h', cpu: 10, mem: 100 * MB, rx: 0, tx: 0 },
    ]
    const deadlines: { ms: number; ac: AbortController }[] = []
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const ac = new AbortController()
      deadlines.push({ ms, ac })
      return ac.signal
    })
    cleanup.push(() => timeout.mockRestore())
    docker.reading = (id, signal) =>
      id !== 'hung'
        ? Promise.resolve()
        : new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)))
    const tick = sampler.tick()
    await flush()
    // the list, then each container's stats
    expect(deadlines.map((d) => d.ms)).toEqual([CALL_TIMEOUT_MS, CALL_TIMEOUT_MS, CALL_TIMEOUT_MS])
    for (const d of deadlines) d.ac.abort(new DOMException('The operation timed out.', 'TimeoutError'))
    await tick
    expect(sampler.current('svc_g')).toMatchObject({ cpu: 40, mem: 300 * MB })
    expect(sampler.current('svc_h')).toBeNull()

    // the next tick runs, and reads both once Docker answers again
    docker.reading = async () => {}
    vi.advanceTimersByTime(10_000)
    await sampler.tick()
    expect(sampler.recent('svc_g')).toHaveLength(2)
    expect(sampler.current('svc_h')).toMatchObject({ cpu: 10 })
  })
})

describe('metrics of a service that stopped', () => {
  it('have no current value, and the last hour empties', async () => {
    const { docker, sampler } = samplerSetup()
    docker.running = [{ id: 'w1', serviceId: 'svc_w', cpu: 40, mem: 300 * MB, rx: 0, tx: 0 }]
    await sampler.tick()
    vi.advanceTimersByTime(10_000)
    await sampler.tick()
    expect(sampler.current('svc_w')).toMatchObject({ cpu: 40, mem: 300 * MB })
    // one missed tick is tolerated, even when the next one runs 10 s long; a second one is not
    vi.advanceTimersByTime(30_000)
    expect(sampler.current('svc_w')).toMatchObject({ cpu: 40 })
    vi.advanceTimersByTime(1)
    expect(sampler.current('svc_w')).toBeNull()

    docker.running = []
    vi.advanceTimersByTime(STALE_MS + 1000)
    await sampler.tick()
    expect(sampler.current('svc_w')).toBeNull()
    // the chart still shows the last hour it ran
    expect(sampler.recent('svc_w')).toHaveLength(2)

    vi.advanceTimersByTime(60 * 60_000)
    expect(sampler.recent('svc_w')).toEqual([])
    await sampler.tick()
    expect(sampler.recent('svc_w')).toEqual([])
  })
})

describe('metrics while ticks overrun their 10 s', () => {
  it('keep the current values of a service read early in the tick, and store the bytes of the skipped ticks', async () => {
    const { docker, writes, sampler } = samplerSetup()
    const fast = { id: 'f1', serviceId: 'svc_f', cpu: 10, mem: 100 * MB, rx: 0, tx: 0 }
    const slow = { id: 's1', serviceId: 'svc_s', cpu: 20, mem: 200 * MB, rx: 0, tx: 0 }
    docker.running = [fast, slow]
    // a busy host: one stats call takes 10.5 s, so every tick overruns and the next one is skipped
    const seen: (number | null)[] = []
    docker.reading = async (id) => {
      if (id !== 's1') return
      await flush()
      vi.advanceTimersByTime(10_400)
      seen.push(sampler.current('svc_f')?.cpu ?? null)
      vi.advanceTimersByTime(100)
    }
    const t0 = Date.now()
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(t0 + i * 20_000)
      await sampler.tick()
      // 1 MB/s in, until the next tick 20 s later
      fast.rx += 20 * MB
      slow.rx += 20 * MB
    }
    // the fast service's sample is 30.4 s old by the end of the next tick, but recorded 19.9 s before
    expect(seen).toEqual([null, 10, 10, 10])
    // the 20 s between two samples count in full
    expect(writes).toEqual([
      expect.objectContaining({ s: 'svc_f', rx: 40 * MB }),
      expect.objectContaining({ s: 'svc_s', rx: 40 * MB }),
    ])
  })

  it('store only 30 s worth of the bytes of a longer gap, at its average rate', () => {
    const stats = (rx: number) => ({ networks: { eth0: { rx_bytes: rx, tx_bytes: rx / 2 } } })
    const first = statsToSample(stats(0), 0, undefined, 'c1')
    expect(first.bytes).toEqual({ rx: 0, tx: 0 })
    // Docker was unreachable for 5 minutes
    const later = statsToSample(stats(300 * MB), 300_000, first.counters, 'c1')
    expect(later.sample).toMatchObject({ rx: MB, tx: MB / 2 })
    expect(later.bytes).toEqual({ rx: 30 * MB, tx: 15 * MB })
    // a new container's counters start at zero: nothing to count yet
    expect(statsToSample(stats(5 * MB), 310_000, later.counters, 'c2').bytes).toEqual({ rx: 0, tx: 0 })
  })
})

describe('metrics of a minute that a Space station restart cut in two', () => {
  it('add up: the traffic of both parts, and averages over both', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Math.ceil(Date.now() / 60_000) * 60_000)
    const minute = Date.now() / 60_000
    const dir = mkdtempSync(join(tmpdir(), 'space-station-dsh-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
    const db = new Db(join(dir, 'space-station.db'))
    cleanup.push(() => db.close())
    // the hourly prune keeps the metrics of services that exist
    db.run(
      `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', 0, 0)`,
    )
    db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, next_seq, created_at, updated_at)
       VALUES ('svc_w', 'prj_shop', 'w', 'w', :spec, 1, 0, 0)`,
      { spec: storeSpec(new SecretBox(randomBytes(32)), defaultSpec({ type: 'image', image: 'app:1' })) },
    )
    const docker = new StatsDocker()
    const w = { id: 'w1', serviceId: 'svc_w', cpu: 30, mem: 200 * MB, rx: 0, tx: 0 }
    docker.running = [w]
    const app = { log: quiet, db, docker: { conn: { docker } }, instanceId: 'dsh-test' } as unknown as App
    const ticks = async (sampler: MetricsSampler, n: number) => {
      for (let i = 0; i < n; i++) {
        await sampler.tick()
        vi.advanceTimersByTime(10_000)
        w.rx += 10 * MB
      }
    }
    // the old process samples at 0, 10 and 20 s, and stores that part of the minute when it stops
    const old = new MetricsSampler(app)
    await ticks(old, 3)
    old.stop()
    // the new one at 30, 40 and 50 s: its first sample has no counters to count from
    const neu = new MetricsSampler(app)
    cleanup.push(() => neu.stop())
    Object.assign(w, { cpu: 60, mem: 400 * MB })
    await ticks(neu, 4)
    expect(
      db.get('SELECT cpu_pct, mem_bytes, net_rx FROM metrics_1m WHERE minute = :m', { m: minute }),
    ).toEqual({
      cpu_pct: 45,
      mem_bytes: 300 * MB,
      net_rx: (20 + 20) * MB,
    })
  })
})

describe('the Metrics tab', () => {
  function routerSetup() {
    const { docker, sampler } = samplerSetup()
    const dir = mkdtempSync(join(tmpdir(), 'space-station-dsh-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
    const db = new Db(join(dir, 'space-station.db'))
    cleanup.push(() => db.close())
    const box = new SecretBox(randomBytes(32))
    const app = { log: quiet, db, box, metrics: sampler, instanceId: 'dsh-test' } as unknown as App
    const t = Date.now()
    db.run(
      `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', :t, :t)`,
      {
        t,
      },
    )
    const limited = (cpus: number, memoryMb: number): ServiceSpec => {
      const base = defaultSpec({ type: 'image', image: 'app:1' })
      return { ...base, resources: { ...base.resources, cpus, memoryMb } }
    }
    const addService = (id: string, spec: ServiceSpec) =>
      db.run(
        `INSERT INTO services (id, project_id, slug, name, spec, next_seq, created_at, updated_at)
         VALUES (:id, 'prj_shop', :id, :id, :spec, 1, :t, :t)`,
        { id, spec: storeSpec(box, spec), t },
      )
    const addDeployment = (id: string, serviceId: string, seq: number, status: string, spec: ServiceSpec) =>
      db.run(
        `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, created_at)
         VALUES (:id, :s, :seq, :status, 'apply', :spec, :t)`,
        { id, s: serviceId, seq, status, spec: storeSpec(box, spec), t: t + seq },
      )
    const activate = (serviceId: string, deploymentId: string) =>
      db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: deploymentId, s: serviceId })
    const api = metricsRouter.createCaller({
      app,
      user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
      token: 't',
      ip: '127.0.0.1',
      userAgent: 'test',
      secure: false,
      reply: {} as never,
    } as never)
    return { docker, sampler, api, limited, addService, addDeployment, activate }
  }

  it("shows the running deployment's limits, not those of a newer spec whose deploy failed", async () => {
    const { api, limited, addService, addDeployment, activate } = routerSetup()
    // #2 runs with 1 GB / 2 CPUs; #3 (an image change plus 2 GB / 4 CPUs) failed its pull, and its spec stays
    addService('svc_api_000001', limited(4, 2048))
    addDeployment('dep_api_000002', 'svc_api_000001', 2, 'active', limited(2, 1024))
    addDeployment('dep_api_000003', 'svc_api_000001', 3, 'failed', limited(4, 2048))
    activate('svc_api_000001', 'dep_api_000002')
    expect((await api.service({ serviceId: 'svc_api_000001' })).limits).toEqual({ cpus: 2, memoryMb: 1024 })

    // never deployed: the applied spec is all there is
    addService('svc_new_000001', limited(1, 256))
    expect((await api.service({ serviceId: 'svc_new_000001' })).limits).toEqual({ cpus: 1, memoryMb: 256 })
  })

  it('shows no current values for a service that stopped', async () => {
    const { docker, sampler, api, limited, addService } = routerSetup()
    addService('svc_wrk_000001', limited(1, 512))
    docker.running = [{ id: 'w1', serviceId: 'svc_wrk_000001', cpu: 40, mem: 300 * MB, rx: 0, tx: 0 }]
    await sampler.tick()
    expect((await api.service({ serviceId: 'svc_wrk_000001' })).current).toMatchObject({ cpu: 40 })

    docker.running = []
    vi.advanceTimersByTime(6 * 60 * 60_000)
    await sampler.tick()
    const data = await api.service({ serviceId: 'svc_wrk_000001', range: '1h' })
    expect(data.current).toBeNull()
    expect(data.points).toEqual([])
  })
})

// ── the Docker endpoint ─────────────────────────────────────────────────────────────────────────────────────────

describe('a unix socket endpoint while DOCKER_HOST names another daemon', () => {
  const withEnv = (env: Record<string, string>) => {
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
    Object.assign(process.env, env)
    cleanup.push(() => {
      for (const [k, v] of Object.entries(saved))
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
    })
  }

  it('talks to the socket, not to the TCP or SSH host', async () => {
    withEnv({ DOCKER_HOST: 'tcp://127.0.0.1:9', DOCKER_TLS_VERIFY: '1' })
    const modem = (o: Docker.DockerOptions) =>
      new Docker(o).modem as unknown as { socketPath?: string; host?: string; protocol?: string }
    expect(modem((await resolveEndpoint('unix:///x/docker.sock')).options)).toMatchObject({
      socketPath: '/x/docker.sock',
      host: undefined,
      protocol: 'http',
    })
    process.env.DOCKER_HOST = 'ssh://someone@build-box'
    expect(modem((await resolveEndpoint('unix:///x/docker.sock')).options)).toMatchObject({
      socketPath: '/x/docker.sock',
      host: undefined,
      protocol: 'http',
    })
    // a tcp endpoint keeps its own host
    expect(modem((await resolveEndpoint('tcp://10.0.0.5:2375')).options)).toMatchObject({
      host: '10.0.0.5',
      protocol: 'http',
    })
  })

  it('connects through the socket', async () => {
    withEnv({ DOCKER_HOST: 'tcp://127.0.0.1:9' })
    const dir = mkdtempSync(join(tmpdir(), 'dsh-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const socket = join(dir, 'd.sock')
    const daemon = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          Version: '29.0.0',
          ApiVersion: '1.52',
          MinAPIVersion: '1.24',
          Os: 'linux',
          Arch: 'arm64',
          KernelVersion: '6.12',
        }),
      )
    })
    await new Promise<void>((r) => daemon.listen(socket, r))
    cleanup.push(() => {
      daemon.closeAllConnections()
      daemon.close()
    })
    const conn = await connectDocker(`unix://${socket}`)
    expect(conn).toMatchObject({
      endpoint: `unix://${socket}`,
      apiVersion: '1.52',
      daemon: { version: '29.0.0' },
    })
  })
})
