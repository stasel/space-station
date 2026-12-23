import { describe, expect, it } from 'vitest'
import {
  appendLines,
  EMPTY_LOG,
  type LogLines,
  MAX_LINES,
  shownDropped,
} from '../../../web/src/lib/log-lines.ts'

// What a followed log keeps in the browser (apps/web/src/lib/log-lines.ts): the newest lines, and how many dropped
// off, so the log viewer keeps the text in place under someone who scrolled up to read it.

/** The lines n0 … n(count - 1), counted from `from`. */
const lines = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i)
const even = (n: number) => n % 2 === 0

describe('appendLines', () => {
  it('keeps every line up to the cap', () => {
    const log = appendLines(appendLines<number>(EMPTY_LOG, lines(0, 3)), lines(3, 2))
    expect(log).toEqual({ lines: [0, 1, 2, 3, 4], dropped: 0 })
    // nothing new: the same log, so nothing renders
    expect(appendLines(log, [])).toBe(log)
  })

  it('drops the oldest past the cap and counts them', () => {
    let log: LogLines<number> = appendLines<number>(EMPTY_LOG, lines(0, MAX_LINES))
    expect(log.dropped).toBe(0)
    log = appendLines(log, lines(MAX_LINES, 50))
    log = appendLines(log, lines(MAX_LINES + 50, 30))
    expect(log.lines).toHaveLength(MAX_LINES)
    // the count is the first line's own number
    expect(log.dropped).toBe(80)
    expect(log.lines[0]).toBe(80)
    expect(log.lines.at(-1)).toBe(MAX_LINES + 79)
  })
})

describe('shownDropped', () => {
  const full = appendLines<number>(EMPTY_LOG, lines(0, MAX_LINES))

  it('counts the lines that dropped off, with a filter only those it showed', () => {
    const next = appendLines(full, lines(MAX_LINES, 51))
    expect(shownDropped(full, next, null)).toBe(51)
    expect(shownDropped(full, next, even)).toBe(26)
    // the same line is the same number of lines from the start of what is shown
    const at = (log: LogLines<number>, line: number) => log.lines.filter(even).indexOf(line)
    expect(at(full, 1000) - at(next, 1000)).toBe(26)
  })

  it('counts none below the cap, nor when the log started over', () => {
    const short = appendLines<number>(EMPTY_LOG, lines(0, 10))
    expect(shownDropped(short, appendLines(short, lines(10, 5)), null)).toBe(0)
    const dropped = appendLines(full, lines(MAX_LINES, 50))
    expect(shownDropped(dropped, short, null)).toBe(0)
  })
})
