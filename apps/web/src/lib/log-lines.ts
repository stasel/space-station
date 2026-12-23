/**
 * What a followed log keeps in the browser (features/log-viewer.tsx, deployments.tsx): the newest lines, up to a cap.
 * Pure, so the unit tests import it (no imports from the web app).
 */

/** The most lines a log keeps; the oldest drop off. */
export const MAX_LINES = 20_000

export interface LogLines<T> {
  lines: T[]
  /** How many lines dropped off the front since the log started. */
  dropped: number
}

/** A log before its first line. */
export const EMPTY_LOG: LogLines<never> = { lines: [], dropped: 0 }

/** Appends lines, keeping at most MAX_LINES (the oldest drop off, and are counted). */
export function appendLines<T>(log: LogLines<T>, next: readonly T[]): LogLines<T> {
  if (next.length === 0) return log
  const all = log.lines.concat(next)
  const over = Math.max(0, all.length - MAX_LINES)
  return { lines: over ? all.slice(over) : all, dropped: log.dropped + over }
}

/**
 * How many of the lines the viewer showed dropped off between two states of a log: with a filter on, only those that
 * matched it. None when the log started over (its count of dropped lines starts at 0 again).
 */
export function shownDropped<T>(
  before: LogLines<T>,
  after: LogLines<T>,
  matches: ((line: T) => boolean) | null,
): number {
  const gone = Math.min(before.lines.length, Math.max(0, after.dropped - before.dropped))
  return matches ? before.lines.slice(0, gone).filter(matches).length : gone
}
