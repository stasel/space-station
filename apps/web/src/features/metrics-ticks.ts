/** The axes of the metrics charts (metric-charts.tsx). No imports: the unit tests load it outside the web app. */

export type MetricsRange = '10m' | '1h' | '6h' | '24h' | '7d'

/** The live range, the last 10 minutes (`LIVE_MS` of the server's metrics/live.ts). */
export const LIVE_MS = 10 * 60_000
/** How often the live range gains a point (`TICK_MS` of metrics/live.ts): 300 points over the 10 minutes. */
export const LIVE_SECONDS = 2

/** Samples spanning less than this (a new container) get ticks with seconds in the short ranges. */
export const SECONDS_BELOW_MS = 10 * 60_000

/**
 * Samples spanning less than this get ticks with hours and minutes in the long ranges too. Half a day, well below
 * the span of a full last 24 hours: that span is a day, or a day less one 4-minute average, depending on the minute,
 * and a limit there would switch the axis between the two formats from one refresh to the next.
 */
export const MINUTES_BELOW_MS = 12 * 3_600_000

/**
 * How the charts of a range label their time axis: hours and minutes, or weekday and hour once the samples of the
 * last 24 hours or 7 days span half a day or more. The axis runs from the first sample to the last, whatever the
 * range, and its ticks are round times about a fifth of that apart (d3's time ticks: a minute, 5 or 15 minutes, an
 * hour, 3 hours…): for a service that has run for an hour, ticks minutes apart would otherwise all show the same
 * weekday and hour. For the same reason the short ranges add seconds while the samples span less than 10 minutes;
 * the long ranges never do, as their samples are 4 minutes apart or more. The last 10 minutes always do: their span
 * is about 10 minutes, and the axis would switch formats from one second to the next. The browser's locale and time
 * zone unless given.
 */
export function timeTickFormatter(
  range: MetricsRange,
  points: readonly { t: number }[],
  { locale, timeZone }: { locale?: string; timeZone?: string } = {},
): (t: number) => string {
  const short = range === '10m' || range === '1h' || range === '6h'
  const span = (points.at(-1)?.t ?? 0) - (points[0]?.t ?? 0)
  const seconds = range === '10m' || (short && span < SECONDS_BELOW_MS)
  const format = new Intl.DateTimeFormat(locale, {
    timeZone,
    ...(short || span < MINUTES_BELOW_MS
      ? { hour: '2-digit', minute: '2-digit', ...(seconds && { second: '2-digit' }) }
      : { weekday: 'short', hour: '2-digit' }),
  })
  return (t) => format.format(t)
}

/**
 * A CPU axis label. Recharts puts five ticks at even steps from 0, and a step has two digits at most (0.5, 0.65, 25):
 * three digits write each tick out, where whole percents would show the ticks of an idle service as 2%, 2%, 1%, 1%.
 */
export function percentTick(v: number): string {
  return `${Number(v.toPrecision(3))}%`
}

/**
 * A label of an axis in bytes: whole numbers from 10 of a unit on, two digits below that (1.5 MB, not 2 MB). A tick is
 * a third or more above the one before it, so no two labels of one axis are the same.
 */
export function bytesTick(v: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let n = v
  let u = 0
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024
    u++
  }
  return `${n < 10 ? Number(n.toPrecision(2)) : Math.round(n)} ${units[u]}`
}

/** A label of a temperature axis, whose five ticks are whole numbers from 0 to 100. */
export const degreesTick = (v: number): string => `${v} °C`

/** A break in a chart's lines: Recharts does not join the points on either side of a point without values. */
export interface ChartGap {
  t: number
  cpu: null
  mem: null
  rx: null
  tx: null
  /** The server's charts have a temperature, a service's ignore it. */
  temp: null
}

/**
 * The points with a gap wherever no container ran (stopped, between deployments) or the panel was down, so the
 * charts do not draw a line through that time as if the service had run at the last values. Points further apart
 * than three of their own spacing count as a gap: `intervalSeconds` as metrics.service reports it (10 s for the last
 * hour, whose older part is one-minute averages, so a minute at least; the group of minutes for longer ranges).
 */
export function withGaps<P extends { t: number }>(
  points: readonly P[],
  intervalSeconds: number,
): (P | ChartGap)[] {
  const gapMs = 3 * Math.max(60, intervalSeconds) * 1000
  const out: (P | ChartGap)[] = []
  points.forEach((p, i) => {
    const prev = points[i - 1]
    if (prev && p.t - prev.t > gapMs)
      out.push({ t: Math.round((prev.t + p.t) / 2), cpu: null, mem: null, rx: null, tx: null, temp: null })
    out.push(p)
  })
  return out
}

/** The points of the live range before the newest one, which it ends with: 300 live points at most. */
export function liveWindow<P extends { t: number }>(points: readonly P[]): P[] {
  const cut = (points.at(-1)?.t ?? 0) - LIVE_MS
  return points.filter((p) => p.t > cut)
}

/**
 * The last 10 minutes as the charts draw them: metrics.service's points (10-second samples, or stored minutes from
 * before a restart) up to the first point of the live stream, then the stream's, a point every 2 seconds. Both are
 * timed by the server's clock. Without live points, metrics.service's alone.
 */
export function withLive<P extends { t: number }>(points: readonly P[], live: readonly P[]): P[] {
  const first = live[0]?.t ?? Number.POSITIVE_INFINITY
  return liveWindow([...points.filter((p) => p.t < first), ...live])
}
