import { describe, expect, it } from 'vitest'
import {
  MINUTES_BELOW_MS,
  SECONDS_BELOW_MS,
  timeTickFormatter,
} from '../../../web/src/features/metrics-ticks.ts'

// The time axis of the metrics charts (apps/web/src/features/metrics.tsx). A pure function of the web app; it is
// tested here because the unit project runs apps/server/test/unit and packages/*/test. A fixed locale and time zone
// keep the labels the same on every machine.

const T0 = Date.UTC(2026, 11, 6, 14, 3, 5)
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
/** Samples every `step` ms (10 s: the last hour's) from T0 over `ms`. */
const samples = (ms: number, step = 10_000) =>
  Array.from({ length: Math.floor(ms / step) + 1 }, (_, i) => ({ t: T0 + i * step }))
/** The server's averages: 4 minutes apart for the last 24 hours, 28 for the last 7 days (routers/metrics.ts). */
const BUCKET = { '24h': 4 * MIN, '7d': 28 * MIN } as const
const utc = { locale: 'en-GB', timeZone: 'UTC' }

/**
 * The points the server sends for a service that has run all along (routers/metrics.ts): one per group of minutes
 * since the epoch that holds a stored minute of the range, the last whole minute included.
 */
function serverPoints(range: '24h' | '7d', nowMinute: number): { t: number }[] {
  const group = BUCKET[range] / MIN
  const from = nowMinute - (range === '24h' ? DAY : 7 * DAY) / MIN
  const out: { t: number }[] = []
  for (let m = Math.floor(from / group) * group; m < nowMinute; m += group) out.push({ t: m * MIN })
  return out
}

/** d3's time tick steps up to two days (d3-time's tickInterval, behind scaleTime().ticks). */
const TICK_STEPS = [1, 5, 15, 30]
  .map((s) => s * 1000)
  .concat(
    [1, 5, 15, 30].map((m) => m * MIN),
    [1, 3, 6, 12].map((h) => h * HOUR),
    [DAY, 2 * DAY],
  )

/**
 * The ticks recharts gives an XAxis with scale="time" (tickCount 5 by default), as d3 picks them in UTC: the step
 * nearest to a fifth of the span, at its round multiples.
 */
function axisTicks(start: number, stop: number, count = 5): number[] {
  const target = (stop - start) / count
  const i = TICK_STEPS.findIndex((s) => s > target)
  expect(i, 'a step under a second or over two days').toBeGreaterThan(0)
  const prev = TICK_STEPS[i - 1] as number
  const next = TICK_STEPS[i] as number
  const step = target / prev < next / target ? prev : next
  const out: number[] = []
  for (let t = Math.ceil(start / step) * step; t <= stop; t += step) out.push(t)
  return out
}

describe('timeTickFormatter', () => {
  it('adds seconds to the short ranges while the samples span less than 10 minutes', () => {
    for (const range of ['1h', '6h'] as const) {
      const tick = timeTickFormatter(range, samples(3 * MIN), utc)
      expect(tick(T0)).toBe('14:03:05')
      // ten seconds apart: without seconds both would read 14:03
      expect(tick(T0 + 10_000)).toBe('14:03:15')
    }
  })

  // the live range spans about 10 minutes: around the limit, the axis would switch formats from one point to the next
  it('always adds seconds to the last 10 minutes', () => {
    for (const span of [MIN, SECONDS_BELOW_MS - 2000, SECONDS_BELOW_MS, SECONDS_BELOW_MS + 2000])
      expect(timeTickFormatter('10m', samples(span, 2000), utc)(T0)).toBe('14:03:05')
  })

  it('shows hours and minutes once the samples span 10 minutes or more', () => {
    expect(timeTickFormatter('1h', samples(SECONDS_BELOW_MS - 10_000), utc)(T0)).toBe('14:03:05')
    expect(timeTickFormatter('1h', samples(SECONDS_BELOW_MS), utc)(T0)).toBe('14:03')
    expect(timeTickFormatter('1h', samples(59 * MIN), utc)(T0)).toBe('14:03')
    expect(timeTickFormatter('6h', samples(5 * 60 * MIN), utc)(T0)).toBe('14:03')
  })

  it('shows hours and minutes in the long ranges while the samples span less than half a day', () => {
    for (const range of ['24h', '7d'] as const) {
      expect(timeTickFormatter(range, samples(BUCKET[range], BUCKET[range]), utc)(T0)).toBe('14:03')
      expect(timeTickFormatter(range, samples(40 * MIN, BUCKET[range]), utc)(T0)).toBe('14:03')
      expect(
        timeTickFormatter(range, [{ t: T0 }, { t: T0 + MINUTES_BELOW_MS - BUCKET[range] }], utc)(T0),
      ).toBe('14:03')
      // never seconds: the samples are minutes apart
      expect(timeTickFormatter(range, samples(MIN), utc)(T0 + 10_000)).toBe('14:03')
    }
  })

  it('shows weekday and hour once the samples span half a day or more, never seconds', () => {
    for (const range of ['24h', '7d'] as const) {
      expect(timeTickFormatter(range, [{ t: T0 }, { t: T0 + MINUTES_BELOW_MS }], utc)(T0)).toBe('Sun, 14')
      expect(timeTickFormatter(range, [{ t: T0 }, { t: T0 + DAY }], utc)(T0 + 10_000)).toBe('Sun, 14')
    }
    expect(timeTickFormatter('7d', samples(7 * DAY - BUCKET['7d'], BUCKET['7d']), utc)(T0)).toBe('Sun, 14')
  })

  // The full last 24 hours spans a day, or a day less one average, depending on the minute: one format for both, or
  // the axis would switch between them from one refresh (every minute) to the next.
  it('keeps one format for the full range of a service that has run all along, whatever the minute', () => {
    const nowMinute = Math.floor(T0 / MIN)
    for (const range of ['24h', '7d'] as const) {
      const group = BUCKET[range] / MIN
      const labels = Array.from({ length: group }, (_, k) =>
        timeTickFormatter(range, serverPoints(range, nowMinute + k), utc)(T0),
      )
      expect(new Set(labels), `${range}: ${labels.join(' | ')}`).toEqual(new Set(['Sun, 14']))
    }
  })

  // The axis runs from the first sample to the last (scale="time"), with the ticks d3 picks for it; minTickGap only
  // leaves some out. Labels that repeat leave the axis unreadable.
  it('labels the ticks of any span in the long ranges each differently', () => {
    for (const range of ['24h', '7d'] as const) {
      const step = BUCKET[range]
      const longest = range === '24h' ? DAY : 7 * DAY
      // from an odd time, and from a round one that a tick falls on at both ends
      for (const start of [T0, Date.UTC(2026, 11, 6, 18)]) {
        for (let span = step; span <= longest; span += step) {
          const tick = timeTickFormatter(range, [{ t: start }, { t: start + span }], utc)
          const labels = axisTicks(start, start + span).map(tick)
          expect(new Set(labels).size, `${range}, ${span / MIN} min, ${labels.join(' | ')}`).toBe(
            labels.length,
          )
        }
      }
    }
  })

  it('counts one sample, or none, as a span of zero', () => {
    expect(timeTickFormatter('1h', [{ t: T0 }], utc)(T0)).toBe('14:03:05')
    expect(timeTickFormatter('1h', [], utc)(T0)).toBe('14:03:05')
  })

  it('uses the given locale and time zone', () => {
    const tick = timeTickFormatter('1h', samples(30 * MIN), { locale: 'en-GB', timeZone: 'Europe/Amsterdam' })
    expect(tick(T0)).toBe('15:03')
    expect(timeTickFormatter('24h', samples(MIN), { locale: 'en-US', timeZone: 'UTC' })(T0)).toMatch(
      /^02:03\sPM$/,
    )
    expect(
      timeTickFormatter('7d', samples(2 * DAY, BUCKET['7d']), { locale: 'en-US', timeZone: 'UTC' })(T0),
    ).toMatch(/^Sun\s02\sPM$/)
  })
})
