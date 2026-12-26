/**
 * The ranges of the metrics charts, a service's (`metrics.service`) and the server's (`system.load`): the last hour
 * and less come from the 10-second samples in memory, with the stored minutes from before a restart; longer ones from
 * the stored minutes, grouped to keep about 360 points.
 */

export interface RangeWindow {
  /** The minute it is, and the range's first one (minutes since the epoch, as the tables store them). */
  nowMinute: number
  from: number
  /** How many stored minutes make a point. */
  group: number
}

/** The window of the last `minutes`. */
export function rangeWindow(minutes: number, now: number): RangeWindow {
  const nowMinute = Math.floor(now / 60_000)
  return { nowMinute, from: nowMinute - minutes, group: Math.max(1, Math.round(minutes / 360)) }
}

/** The stored minutes up to a minute before the first sample in memory, then the samples: nothing is drawn twice. */
export function withRecent<P extends { t: number }>(stored: readonly P[], recent: readonly P[]): P[] {
  const firstRecent = recent[0]?.t ?? Number.POSITIVE_INFINITY
  return [...stored.filter((p) => p.t < firstRecent - 60_000), ...recent]
}
