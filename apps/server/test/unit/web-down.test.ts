import type { ContainerSnapshot, ServiceStatus } from '@space-station/shared'
import { serviceStatuses } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import {
  type DownService,
  downFacts,
  downOutput,
  downTitle,
  type Part,
  previousRuns,
  shownDrift,
  type Why,
} from '../../../web/src/lib/down.ts'

// What a service's page says of why it is down (apps/web/src/lib/down.ts): when the General tab has the banner, its
// sentences and its box, and what the drift banner and the card leave out because the banner says it. A pure module of
// the web app; it is tested here because the unit project runs apps/server/test/unit and packages/*/test.

const NOW = Date.UTC(2026, 11, 31, 12, 0)
const HOUR = 3_600_000

const container = (over: Partial<ContainerSnapshot> = {}): ContainerSnapshot => ({
  id: 'c1',
  name: 'shop-api-4',
  state: 'exited',
  health: 'none',
  exitCode: 3,
  oomKilled: false,
  restartCount: 0,
  startedAt: NOW - 3 * HOUR,
  finishedAt: NOW - 2 * HOUR,
  recentRestarts: 0,
  lastRestartOom: false,
  lastExitCode: 3,
  startFailed: false,
  ...over,
})
const running = (over: Partial<ContainerSnapshot> = {}) =>
  container({ state: 'running', exitCode: null, ...over })

type Service = Parameters<typeof downFacts>[0]
const service = (
  status: ServiceStatus,
  c: ContainerSnapshot | null = container(),
  over: Partial<Service> = {},
): Service => ({
  status,
  desiredState: 'running',
  pendingDelete: 0,
  container: c,
  latestDeployment: { seq: 4, status: 'active' },
  activeDeployment: { seq: 4 },
  ...over,
})
const why = (over: Partial<NonNullable<Why>> = {}): Why => ({
  error: null,
  lines: null,
  check: null,
  restartPolicy: { name: 'unless-stopped', maximum: 0 },
  memoryBytes: 0,
  ...over,
})
/** The sentences as they read on the page. */
const text = (parts: Part[]) => parts.map((p) => (typeof p === 'string' ? p : p.text)).join('')
const facts = (s: Service, w: Why) => text(downFacts(s, w, NOW))

describe('when the banner shows', () => {
  it('gives the reason of a service that is down or keeps failing', () => {
    expect(downTitle(service('crashed'))).toBe('Its container stopped with exit code 3.')
    expect(downTitle(service('crashing', running({ recentRestarts: 14 })))).toBe(
      'Its container keeps crashing with exit code 3: Docker restarted it 14 times in the last 10 minutes.',
    )
    expect(downTitle(service('oom', container({ exitCode: 137, lastExitCode: 137 })))).toBe(
      'Its container ran out of memory.',
    )
    expect(downTitle(service('unhealthy', running({ health: 'unhealthy' })))).toBe(
      'Its container runs, but its health check fails.',
    )
  })

  it('gives a start that Docker refused, whatever the run before ended with', () => {
    const refused = container({ startFailed: true })
    for (const status of ['crashed', 'oom'] as const)
      expect(downTitle(service(status, refused))).toBe('Docker could not start its container.')
  })

  it('is gone after Stop, though Docker still has the error of the start it refused', () => {
    const refused = container({ startFailed: true })
    expect(downTitle(service('stopped', refused, { desiredState: 'stopped' }))).toBeNull()
  })

  it('leaves alone a service staged for deletion, one that something works on, and one that is not down', () => {
    expect(downTitle(service('crashed', container(), { pendingDelete: 1 }))).toBeNull()
    const refused = container({ startFailed: true })
    for (const status of ['deploying', 'recovering'] as const)
      expect(downTitle(service(status, refused))).toBeNull()
    // `missing` has the drift banner; a container that ended with 0 is Stopped, and drifted
    const down = new Set<ServiceStatus>(['crashed', 'crashing', 'oom', 'unhealthy'])
    for (const status of serviceStatuses)
      expect(downTitle(service(status)) !== null, status).toBe(down.has(status))
    expect(downTitle(service('missing', null))).toBeNull()
  })
})

describe('the sentences under the title', () => {
  it('say when it stopped, at once, with the moment for a hover', () => {
    expect(downFacts(service('crashed'), undefined, NOW)).toEqual([
      'It stopped ',
      { kind: 'time', text: '2 hours ago', at: NOW - 2 * HOUR },
      '.',
    ])
  })

  it('never put it in the future, for a browser whose clock is behind', () => {
    const at = NOW + 1500
    expect(downFacts(service('crashed', container({ finishedAt: at })), undefined, NOW)).toEqual([
      'It stopped ',
      { kind: 'time', text: 'just now', at },
      '.',
    ])
  })

  it('say why nothing starts it again: its policy, or that Docker gave up', () => {
    const no = why({ restartPolicy: { name: 'no', maximum: 0 } })
    expect(facts(service('crashed'), no)).toBe(
      'It stopped 2 hours ago. Docker does not restart it: its restart policy is no.',
    )
    expect(downFacts(service('crashed'), no, NOW)).toContainEqual({ kind: 'code', text: 'no' })
    const three = why({ restartPolicy: { name: 'on-failure', maximum: 3 } })
    expect(facts(service('crashed', container({ restartCount: 3 })), three)).toBe(
      'It stopped 2 hours ago. Docker gave up after 3 restarts.',
    )
    const one = why({ restartPolicy: { name: 'on-failure', maximum: 1 } })
    expect(facts(service('crashed', container({ restartCount: 1 })), one)).toBe(
      'It stopped 2 hours ago. Docker gave up after 1 restart.',
    )
    // stopped by hand before that, or with a policy without a maximum: Docker would have gone on
    expect(facts(service('crashed', container({ restartCount: 2 })), three)).toBe('It stopped 2 hours ago.')
    expect(facts(service('crashed', container({ restartCount: 9 })), why())).toBe('It stopped 2 hours ago.')
  })

  it('give the memory it ran out of, as a link, or say that the server itself ran out', () => {
    const limited = why({ memoryBytes: 512 * 2 ** 20 })
    expect(facts(service('oom'), limited)).toBe('It stopped 2 hours ago. Its memory limit is 512 MB.')
    expect(downFacts(service('oom'), limited, NOW)).toContainEqual({ kind: 'limit', text: '512 MB' })
    // it runs again: it has not stopped
    const again = service('oom', running({ recentRestarts: 2, lastRestartOom: true }))
    expect(facts(again, why({ memoryBytes: 1.5 * 2 ** 30 }))).toBe('Its memory limit is 1.5 GB.')
    expect(facts(again, why())).toBe('It has no memory limit, so the server itself ran out.')
    // nor has one that Docker is about to restart
    const waits = service('oom', container({ state: 'restarting', lastRestartOom: true }))
    expect(facts(waits, limited)).toBe('Its memory limit is 512 MB.')
    // unless its record was cleared: it got that limit since, and has not run with it yet
    const raised = service('oom', container({ state: 'restarting', oomKilled: true }))
    expect(facts(raised, limited)).toBe('')
    // not known yet, or not to be known: not said
    expect(facts(again, undefined)).toBe('')
    expect(facts(again, null)).toBe('')
  })

  it('say nothing of the run before when Docker refused the start', () => {
    const refused = container({ startFailed: true, oomKilled: true, restartCount: 3 })
    const w = why({ error: 'port is already allocated', restartPolicy: { name: 'no', maximum: 0 } })
    for (const status of ['crashed', 'oom'] as const) expect(facts(service(status, refused), w)).toBe('')
  })

  it('say nothing of a loop but its title', () => {
    expect(facts(service('crashing', running({ recentRestarts: 4 })), why({ lines: ['no database'] }))).toBe(
      '',
    )
    expect(facts(service('crashing', container({ state: 'restarting' })), why())).toBe('')
  })

  it('give the exit code of a health check that printed nothing', () => {
    const s = service('unhealthy', running({ health: 'unhealthy' }))
    expect(facts(s, why({ check: { exitCode: 1, lines: [] } }))).toBe(
      'The last check ended with exit code 1.',
    )
    expect(facts(s, why({ check: { exitCode: 1, lines: ['503'] } }))).toBe('')
    expect(facts(s, why())).toBe('')
  })

  it('say whose container it is when a newer deployment failed, or its lines read as why that one did', () => {
    const newer = { latestDeployment: { seq: 5, status: 'failed' } }
    expect(facts(service('crashed', container(), newer), undefined)).toBe(
      'It stopped 2 hours ago. This is the container of deployment #4.',
    )
    expect(facts(service('crashing', running({ recentRestarts: 2 }), newer), why())).toBe(
      'This is the container of deployment #4.',
    )
    // cancelled: nothing of it is shown as failed
    const cancelled = { latestDeployment: { seq: 5, status: 'cancelled' } }
    expect(facts(service('crashed', container(), cancelled), undefined)).toBe('It stopped 2 hours ago.')
  })
})

describe('the box', () => {
  const lines = ['listening on :8080', 'no database']
  const all = why({ error: 'port is already allocated', lines, check: { exitCode: 1, lines: ['503'] } })

  it('has the last lines of the log, which the log has more of', () => {
    for (const status of ['crashed', 'crashing', 'oom'] as const)
      expect(downOutput(service(status), all)).toEqual({ text: 'listening on :8080\nno database', log: true })
  })

  it("has Docker's error for a refused start, and the check's output while unhealthy", () => {
    expect(downOutput(service('crashed', container({ startFailed: true })), all)).toEqual({
      text: 'port is already allocated',
      log: false,
    })
    expect(downOutput(service('unhealthy', running()), all)).toEqual({ text: '503', log: false })
  })

  it('is not there while there is nothing to show', () => {
    expect(downOutput(service('crashed'), undefined)).toBeNull()
    expect(downOutput(service('crashed'), null)).toBeNull()
    expect(downOutput(service('crashed'), why())).toBeNull()
    expect(downOutput(service('crashed'), why({ lines: [] }))).toBeNull()
    expect(downOutput(service('unhealthy', running()), why({ check: { exitCode: 1, lines: [] } }))).toBeNull()
    expect(downOutput(service('crashed', container({ startFailed: true })), why({ lines }))).toBeNull()
  })
})

describe('the drift a service shows', () => {
  const run = { field: 'state', expected: 'running' }
  const policy = { field: 'restart-policy', expected: 'always' }
  const shown = (s: DownService, items = [run, policy]) => shownDrift({ ...s, drift: { items } })

  it('leaves out that it should run where its status says that it went down', () => {
    expect(shown(service('crashed'))).toEqual([policy])
    expect(shown(service('oom'))).toEqual([policy])
    expect(shown(service('crashed'), [run])).toEqual([])
  })

  it('keeps it for a container that ended with 0, or is paused: both read Stopped', () => {
    expect(shown(service('stopped', container({ exitCode: 0, lastExitCode: 0 })), [run])).toEqual([run])
    expect(shown(service('stopped', container({ state: 'paused' })), [run])).toEqual([run])
  })

  it('keeps that a stopped service was started by hand', () => {
    const started = { field: 'state', expected: 'stopped' }
    expect(shown(service('online', running(), { desiredState: 'stopped' }), [started])).toEqual([started])
    expect(shownDrift({ ...service('online', running()), drift: null })).toEqual([])
  })
})

describe('a failed deployment', () => {
  it('leaves the previous one running only while the service does', () => {
    expect(serviceStatuses.filter(previousRuns)).toEqual(['online', 'unhealthy'])
  })
})
