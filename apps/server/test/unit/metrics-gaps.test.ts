import { describe, expect, it } from 'vitest'
import { withGaps } from '../../../web/src/features/metrics-ticks.ts'

// The metrics charts drew a straight line through the time no container ran (a stopped service, the minutes between
// a cancelled deploy and the next one), as if the service had run at the last values all along.

const T0 = Date.UTC(2026, 11, 8, 13, 57)
const MIN = 60_000
const point = (t: number) => ({ t, cpu: 1, mem: 2, memLimit: 3, rx: 4, tx: 5 })

describe('withGaps', () => {
  it('breaks the line where the samples stop for a while', () => {
    const before = [point(T0), point(T0 + MIN)]
    const after = [point(T0 + 24 * MIN), point(T0 + 24 * MIN + 10_000)]
    const out = withGaps([...before, ...after], 10)
    expect(out).toHaveLength(5)
    expect(out[2]).toEqual({ t: T0 + 12.5 * MIN, cpu: null, mem: null, rx: null, tx: null })
    expect(out.filter((p) => p.cpu !== null)).toEqual([...before, ...after])
  })

  it('keeps the last hour joined across its one-minute averages and a skipped 10-second tick', () => {
    const minutes = [0, 1, 2].map((m) => point(T0 + m * MIN))
    const recent = [0, 10, 30, 40].map((s) => point(T0 + 4 * MIN + s * 1000))
    expect(withGaps([...minutes, ...recent], 10)).toEqual([...minutes, ...recent])
  })

  it('scales with the averages of the longer ranges', () => {
    const every28 = [0, 28, 56, 84].map((m) => point(T0 + m * MIN))
    expect(withGaps(every28, 28 * 60)).toEqual(every28)
    const out = withGaps([point(T0), point(T0 + 3 * 28 * MIN + MIN)], 28 * 60)
    expect(out).toHaveLength(3)
  })

  it('leaves an empty or single-point series alone', () => {
    expect(withGaps([], 10)).toEqual([])
    expect(withGaps([point(T0)], 10)).toEqual([point(T0)])
  })
})
