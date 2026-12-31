import { describe, expect, it } from 'vitest'
import { type ContainerSnapshot, DOWN_STATUSES, downReason, isDown, serviceStatuses } from '../src/index.ts'

// Why a service is down (packages/shared/src/down.ts): the sentence a notification sends and the page shows.

const container = (over: Partial<ContainerSnapshot> = {}): ContainerSnapshot => ({
  id: 'c1',
  name: 'shop-api-12',
  state: 'running',
  health: 'none',
  exitCode: null,
  oomKilled: false,
  restartCount: 0,
  startedAt: 1,
  finishedAt: null,
  ...over,
})
/** A container that is down, as an inspect gives it. */
const ended = (exitCode: number, over: Partial<ContainerSnapshot> = {}) =>
  container({ state: 'exited', exitCode, lastExitCode: exitCode, ...over })

describe('a container that stopped', () => {
  it('gives its exit code, with what the code means when it means the same for every app', () => {
    const reason = (code: number) => downReason('crashed', ended(code))
    expect(reason(126)).toBe('Its container stopped with exit code 126 (a command in it cannot be run).')
    expect(reason(127)).toBe('Its container stopped with exit code 127 (a command in it was not found).')
    expect(reason(132)).toBe(
      "Its container stopped with exit code 132 (it ran an instruction this server's CPU may not have).",
    )
    expect(reason(134)).toBe('Its container stopped with exit code 134 (it ended itself after an error).')
    expect(reason(137)).toBe('Its container stopped with exit code 137 (it was killed).')
    expect(reason(139)).toBe(
      'Its container stopped with exit code 139 (it crashed with a segmentation fault).',
    )
    expect(reason(143)).toBe('Its container stopped with exit code 143 (it was asked to stop).')
  })

  it('gives any other code without a meaning: it is the app’s own', () => {
    for (const code of [1, 2, 3, 125, 128, 130, 255])
      expect(downReason('crashed', ended(code))).toBe(`Its container stopped with exit code ${code}.`)
  })

  it('names no code that is not known', () => {
    expect(downReason('crashed', null)).toBe('Its container stopped.')
    expect(downReason('crashed', container({ state: 'exited' }))).toBe('Its container stopped.')
    // a snapshot from before the last exit code was kept
    expect(downReason('crashed', container({ state: 'exited', exitCode: 3 }))).toBe(
      'Its container stopped with exit code 3.',
    )
  })
})

describe('a container that Docker keeps restarting', () => {
  const loop = (recentRestarts: number, lastExitCode: number | null, over: Partial<ContainerSnapshot> = {}) =>
    downReason('crashing', container({ recentRestarts, lastExitCode, ...over }))

  it('gives how it ends and how often, also while it runs again', () => {
    expect(loop(14, 3)).toBe(
      'Its container keeps crashing with exit code 3: Docker restarted it 14 times in the last 10 minutes.',
    )
    expect(loop(2, 139)).toBe(
      'Its container keeps crashing with exit code 139 (it crashed with a segmentation fault): Docker restarted it 2 times in the last 10 minutes.',
    )
    expect(loop(2, null)).toBe(
      'Its container keeps crashing: Docker restarted it 2 times in the last 10 minutes.',
    )
  })

  it('makes no loop of one restart', () => {
    expect(loop(1, 3)).toBe('Its container crashed with exit code 3, and Docker restarted it.')
    expect(loop(1, null)).toBe('Its container crashed, and Docker restarted it.')
  })

  it('counts nothing when the restarts are not known, as after a restart of Space station', () => {
    expect(loop(0, 1, { state: 'restarting' })).toBe(
      'Its container keeps crashing with exit code 1, and Docker restarts it.',
    )
    expect(downReason('crashing', container({ state: 'restarting' }))).toBe(
      'Its container keeps crashing, and Docker restarts it.',
    )
  })

  it('calls an end with exit code 0 no crash', () => {
    expect(loop(5, 0)).toBe(
      'Its container keeps ending with exit code 0: Docker restarted it 5 times in the last 10 minutes.',
    )
    expect(loop(1, 0)).toBe('Its container ended with exit code 0, and Docker restarted it.')
    expect(loop(0, 0, { state: 'restarting' })).toBe(
      'Its container keeps ending with exit code 0, and Docker restarts it.',
    )
  })
})

describe('the other problems', () => {
  it('says that it ran out of memory, and how often', () => {
    expect(downReason('oom', ended(137, { oomKilled: true }))).toBe('Its container ran out of memory.')
    expect(downReason('oom', container({ recentRestarts: 1, lastRestartOom: true, lastExitCode: 137 }))).toBe(
      'Its container ran out of memory, and was restarted 1 time in the last 10 minutes.',
    )
    expect(downReason('oom', container({ recentRestarts: 3, lastRestartOom: true }))).toBe(
      'Its container ran out of memory, and was restarted 3 times in the last 10 minutes.',
    )
  })

  it('does not blame the memory for another exit code: Docker marks the run when any process in it is killed', () => {
    expect(downReason('oom', ended(3, { oomKilled: true }))).toBe(
      'Its container stopped with exit code 3, after a process in it was killed for running out of memory.',
    )
    expect(downReason('oom', container({ recentRestarts: 2, lastRestartOom: true, lastExitCode: 3 }))).toBe(
      'Its container stopped with exit code 3, after a process in it was killed for running out of memory, and was restarted 2 times in the last 10 minutes.',
    )
  })

  it('says that a health check fails, or that the container is gone', () => {
    expect(downReason('unhealthy', container({ health: 'unhealthy' }))).toBe(
      'Its container runs, but its health check fails.',
    )
    expect(downReason('missing', null)).toMatch(/^Space station cannot find its container/)
  })

  it('puts a start that Docker refused first, whatever the status reads, and names no code: it is not about it', () => {
    for (const status of DOWN_STATUSES)
      expect(downReason(status, ended(128, { startFailed: true, oomKilled: true, recentRestarts: 4 }))).toBe(
        'Docker could not start its container.',
      )
  })
})

describe('which statuses are a problem', () => {
  it('leaves out a service that works, was stopped, is being deployed or never was', () => {
    expect(serviceStatuses.filter(isDown).sort()).toEqual([
      'crashed',
      'crashing',
      'missing',
      'oom',
      'unhealthy',
    ])
    expect(isDown('ok')).toBe(false)
  })
})
