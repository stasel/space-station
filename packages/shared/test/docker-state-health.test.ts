import { describe, expect, it } from 'vitest'
import { type ContainerSnapshot, SERVICE_STATUS_META, serviceStatus, serviceStatuses } from '../src/index.ts'

const container = (over: Partial<ContainerSnapshot> = {}): ContainerSnapshot => ({
  id: 'c1',
  name: 'shop-api-1',
  state: 'running',
  health: 'none',
  exitCode: null,
  oomKilled: false,
  restartCount: 0,
  startedAt: 1,
  finishedAt: null,
  ...over,
})
const status = (c: ContainerSnapshot) =>
  serviceStatus({
    hasActiveDeployment: true,
    desiredState: 'running',
    deploying: false,
    latestFailed: false,
    container: c,
  })

describe('a running container that the restart policy restarted recently', () => {
  // Docker restarts a container that ran 10 s or more after 100 ms, so a crash loop is 'running' nearly always
  it('is crashing, not online', () => {
    expect(status(container({ restartCount: 4, recentRestarts: 4 }))).toBe('crashing')
    expect(status(container({ restartCount: 1, recentRestarts: 1, health: 'unhealthy' }))).toBe('crashing')
  })

  it('shows the out-of-memory kill that Docker cleared on the restart', () => {
    expect(status(container({ restartCount: 3, recentRestarts: 3, lastRestartOom: true }))).toBe('oom')
    expect(status(container({ state: 'restarting', lastRestartOom: true }))).toBe('oom')
  })

  it('is online again once the restarts are out of the window', () => {
    expect(status(container({ restartCount: 4, recentRestarts: 0, lastRestartOom: false }))).toBe('online')
    // an old RestartCount alone says nothing about now
    expect(status(container({ restartCount: 9 }))).toBe('online')
    expect(status(container({ health: 'unhealthy' }))).toBe('unhealthy')
  })

  it('keeps the other mappings', () => {
    expect(status(container({ state: 'restarting' }))).toBe('crashing')
    expect(status(container({ state: 'restarting', oomKilled: true }))).toBe('oom')
    expect(status(container({ state: 'exited', exitCode: 137, oomKilled: true }))).toBe('oom')
    expect(status(container({ state: 'exited', exitCode: 1 }))).toBe('crashed')
  })
})

describe('a container whose last start Docker refused', () => {
  const refused = (over: Partial<ContainerSnapshot>) => container({ startFailed: true, ...over })

  it('is down, whatever ended the run before: a 0, its memory, or there was none', () => {
    expect(status(refused({ state: 'exited', exitCode: 0 }))).toBe('crashed')
    expect(status(refused({ state: 'exited', exitCode: 137, oomKilled: true }))).toBe('crashed')
    expect(status(refused({ state: 'exited', exitCode: 128 }))).toBe('crashed')
    expect(status(refused({ state: 'created', exitCode: 128 }))).toBe('crashed')
    // without that, both were meant, or are not known to be anything else
    expect(status(container({ state: 'exited', exitCode: 0 }))).toBe('stopped')
    expect(status(container({ state: 'created', exitCode: 0 }))).toBe('stopped')
  })

  it('is stopped once its service should not run', () => {
    for (const state of ['exited', 'created'] as const)
      expect(
        serviceStatus({
          hasActiveDeployment: true,
          desiredState: 'stopped',
          deploying: false,
          latestFailed: false,
          container: refused({ state, exitCode: 128 }),
        }),
      ).toBe('stopped')
  })
})

describe('a service whose interrupted deployment is being recovered after a Space station restart', () => {
  it('is recovering, before anything else: its deployment row still reads as in progress', () => {
    const input = {
      hasActiveDeployment: true,
      desiredState: 'running' as const,
      deploying: true,
      latestFailed: false,
      container: container({ state: 'exited', exitCode: 137 }),
    }
    expect(serviceStatus({ ...input, recovering: true })).toBe('recovering')
    expect(serviceStatus({ ...input, recovering: false })).toBe('deploying')
    expect(serviceStatus({ ...input, deploying: false })).toBe('crashed')
  })

  it('has a label and a busy look of its own', () => {
    expect(serviceStatuses).toContain('recovering')
    expect(SERVICE_STATUS_META.recovering).toEqual({ label: 'Recovering', tone: 'info', pulse: true })
    // the e2e tests wait for "Online": no other status reads the same
    expect(Object.values(SERVICE_STATUS_META).filter((m) => m.label === 'Online')).toHaveLength(1)
  })
})
