import { describe, expect, it } from 'vitest'
import {
  bytesTick,
  degreesTick,
  LIVE_MS,
  liveWindow,
  percentTick,
  withGaps,
  withLive,
} from '../../../web/src/features/metrics-ticks.ts'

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
    expect(out[2]).toEqual({ t: T0 + 12.5 * MIN, cpu: null, mem: null, rx: null, tx: null, temp: null })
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

// The Metrics tab's last 10 minutes: metrics.service's 10-second samples, then the live stream's point every 2 s.
describe('withLive', () => {
  const NOW = T0 + 30 * MIN
  /** Every `step` ms from `from` to `to` (ms before NOW), both included. */
  const every = (step: number, from: number, to: number) =>
    Array.from({ length: (from - to) / step + 1 }, (_, i) => point(NOW - from + i * step))

  it('draws the samples before the first live point, then the live points', () => {
    const samples = every(10_000, 10 * MIN, 0)
    const live = every(2000, 60_000, 0)
    const out = withLive(samples, live)
    // the sample exactly 10 minutes before the newest point is out
    expect(out).toEqual([...samples.filter((p) => p.t > NOW - 10 * MIN && p.t < NOW - 60_000), ...live])
    expect(out[0]?.t).toBe(NOW - 10 * MIN + 10_000)
  })

  it('keeps 10 minutes before the newest point, 300 live points at most', () => {
    const live = every(2000, 12 * MIN, 0)
    const out = withLive(every(10_000, 15 * MIN, 0), live)
    expect(out).toHaveLength(300)
    expect(out[0]?.t).toBe(NOW - LIVE_MS + 2000)
    expect(liveWindow(live)).toEqual(out)
  })

  it('is the samples alone without live points, or the live points alone without samples', () => {
    const samples = every(10_000, 5 * MIN, 0)
    expect(withLive(samples, [])).toEqual(samples)
    expect(withLive([], samples)).toEqual(samples)
    expect(withLive([], [])).toEqual([])
  })
})

// The value axes said "2%, 1%, 1%, 0%, 0%" and "2 MB, 2 MB, 1 MB" for a small service: labels rounded to whole units.
describe('axis labels', () => {
  /** The steps Recharts puts between an axis's ticks (getAdaptiveStep): twentieths of a power of ten. */
  const steps = (from: number, to: number) => {
    const out: number[] = []
    for (let power = from; power <= to; power++)
      for (let i = 1; i <= 20; i++) out.push(Number((i * 0.05 * 10 ** power).toPrecision(4)))
    return out
  }
  /** An axis has five ticks, from 0 up. */
  const ticks = (step: number) => [0, 1, 2, 3, 4].map((i) => Number((i * step).toPrecision(6)))

  it('writes the ticks of an idle service out', () => {
    expect(ticks(0.5).map(percentTick)).toEqual(['0%', '0.5%', '1%', '1.5%', '2%'])
    expect(ticks(12.5).map(percentTick)).toEqual(['0%', '12.5%', '25%', '37.5%', '50%'])
    expect(ticks(300).map(percentTick)).toEqual(['0%', '300%', '600%', '900%', '1200%'])
    expect(ticks(650_000).map(bytesTick)).toEqual(['0 B', '635 KB', '1.2 MB', '1.9 MB', '2.5 MB'])
    expect(ticks(0.5 * 1024 ** 2).map(bytesTick)).toEqual(['0 B', '512 KB', '1 MB', '1.5 MB', '2 MB'])
    expect(ticks(30e6).map(bytesTick)).toEqual(['0 B', '29 MB', '57 MB', '86 MB', '114 MB'])
  })

  it('writes a temperature axis in degrees', () => {
    expect([0, 25, 50, 75, 100].map(degreesTick)).toEqual(['0 °C', '25 °C', '50 °C', '75 °C', '100 °C'])
  })

  it('never gives two ticks of an axis the same label', () => {
    // 0.01% of a core to 32 cores
    for (const step of steps(-2, 3)) {
      const labels = ticks(step).map(percentTick)
      expect(new Set(labels).size, labels.join(', ')).toBe(5)
      // nor rounds one
      expect(labels.map((l) => Number.parseFloat(l))).toEqual(ticks(step))
    }
    // a byte (a second) to terabytes
    for (const step of steps(0, 12)) {
      const labels = ticks(step).map(bytesTick)
      expect(new Set(labels).size, labels.join(', ')).toBe(5)
    }
  })
})
