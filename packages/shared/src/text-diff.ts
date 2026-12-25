/**
 * The line diff of two texts, for a file's history and a change to it on the server (the Files page): which lines
 * were added and removed, grouped into hunks with a few unchanged lines around them. Myers' algorithm, which finds
 * the fewest changed lines, after the lines both texts start and end with are set aside (an edit touches a few
 * lines of a file). Texts that differ in more lines than DIFF_MAX_EDITS are not matched up line by line: the diff
 * then says so and shows the old text as removed and the new one as added.
 */

/** Changed lines (added plus removed) matched up at most: beyond it the diff is `coarse`. */
export const DIFF_MAX_EDITS = 2000
/** Unchanged lines shown around each change. */
export const DIFF_CONTEXT = 3

export interface DiffLine {
  type: 'same' | 'add' | 'remove'
  text: string
  /** Its line number in the old text, from 1; null for an added line. */
  a: number | null
  /** Its line number in the new text, from 1; null for a removed line. */
  b: number | null
  /**
   * For a removed line and the added line that replaces it: the part of `text` that differs from the other, as
   * [start, end). Left out when the two have nothing in common, and for lines without such a counterpart.
   */
  span?: [number, number]
}

export interface DiffHunk {
  /** Unchanged lines left out between the hunk before (or the start of the text) and this one. */
  skipped: number
  lines: DiffLine[]
}

export interface TextDiff {
  hunks: DiffHunk[]
  /** Unchanged lines left out after the last hunk. */
  tail: number
  added: number
  removed: number
  /** Whether the new text gained or lost the line break at its very end, which no line shows; null: neither. */
  finalNewline: 'added' | 'removed' | null
  /** The texts differ in too many lines to match them up: every old line reads as removed, every new one as added. */
  coarse: boolean
}

/** A text's lines, and whether it ends with a line break (which then starts no line of its own). */
function splitLines(text: string): { lines: string[]; ends: boolean } {
  if (text === '') return { lines: [], ends: false }
  const ends = text.endsWith('\n')
  const lines = (ends ? text.slice(0, -1) : text).split('\n')
  return { lines, ends }
}

type Op = '=' | '-' | '+'

/**
 * Myers' shortest edit script for two sequences, as the steps from the start to the end: keep a line of both (`=`),
 * drop one of `a` (`-`), take one of `b` (`+`). Null when it would take more than `max` drops and takes.
 */
function shortestEdit(a: Int32Array, b: Int32Array, max: number): Op[] | null {
  const n = a.length
  const m = b.length
  const limit = Math.min(n + m, max)
  // v[off + k]: how far into `a` the furthest path on diagonal k (x - y) has come
  const off = limit + 1
  const v = new Int32Array(2 * limit + 3)
  /** v before each round, cut to the diagonals that round reads (-d-1 to d+1): what the walk back follows. */
  const trace: Int32Array[] = []
  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2))
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && (v[off + k - 1] ?? 0) < (v[off + k + 1] ?? 0))
      let x = down ? (v[off + k + 1] ?? 0) : (v[off + k - 1] ?? 0) + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) return walkBack(trace, d, n, m)
    }
  }
  return null
}

/** The steps of the path that reached the end in round `rounds`, read back from the end. */
function walkBack(trace: Int32Array[], rounds: number, n: number, m: number): Op[] {
  const ops: Op[] = []
  let x = n
  let y = m
  for (let d = rounds; d > 0; d--) {
    const before = trace[d] as Int32Array
    const at = (k: number) => before[k + d + 1] ?? 0
    const k = x - y
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1))
    const fromK = down ? k + 1 : k - 1
    const fromX = at(fromK)
    const fromY = fromX - fromK
    while (x > fromX && y > fromY) {
      ops.push('=')
      x--
      y--
    }
    if (down) {
      ops.push('+')
      y--
    } else {
      ops.push('-')
      x--
    }
  }
  while (x > 0 && y > 0) {
    ops.push('=')
    x--
    y--
  }
  return ops.reverse()
}

/**
 * The part in which two lines differ, for each: what is left once the characters both start with and both end with
 * are taken off. Null when that leaves nothing in common worth showing (less than a few characters shared).
 */
export function changedSpans(a: string, b: string): { a: [number, number]; b: [number, number] } | null {
  const max = Math.min(a.length, b.length)
  let start = 0
  while (start < max && a[start] === b[start]) start++
  let end = 0
  while (end < max - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  if (start + end < 3) return null
  return { a: [start, a.length - end], b: [start, b.length - end] }
}

/** Marks, in a run of removed lines followed by as many added lines, the part each pair differs in. */
function markSpans(lines: DiffLine[]): void {
  for (let i = 0; i < lines.length; ) {
    if (lines[i]?.type !== 'remove') {
      i++
      continue
    }
    let removes = 0
    while (lines[i + removes]?.type === 'remove') removes++
    let adds = 0
    while (lines[i + removes + adds]?.type === 'add') adds++
    if (removes === adds)
      for (let j = 0; j < removes; j++) {
        const from = lines[i + j] as DiffLine
        const to = lines[i + removes + j] as DiffLine
        const spans = changedSpans(from.text, to.text)
        if (spans) {
          from.span = spans.a
          to.span = spans.b
        }
      }
    i += removes + adds
  }
}

/**
 * The line diff from `before` to `after`, as hunks with `context` unchanged lines around each change. Two texts that
 * are the same give no hunks; two that differ only in the line break at the very end give none either, and
 * `finalNewline` says which way.
 */
export function diffLines(
  before: string,
  after: string,
  opts: { context?: number; maxEdits?: number } = {},
): TextDiff {
  const context = opts.context ?? DIFF_CONTEXT
  const a = splitLines(before)
  const b = splitLines(after)
  const finalNewline = a.ends === b.ends ? null : b.ends ? 'added' : 'removed'

  // the lines both start with and both end with are not part of the search
  const most = Math.min(a.lines.length, b.lines.length)
  let head = 0
  while (head < most && a.lines[head] === b.lines[head]) head++
  let foot = 0
  while (foot < most - head && a.lines[a.lines.length - 1 - foot] === b.lines[b.lines.length - 1 - foot])
    foot++
  const midA = a.lines.slice(head, a.lines.length - foot)
  const midB = b.lines.slice(head, b.lines.length - foot)

  let ops: Op[] | null
  if (midA.length === 0) ops = midB.map(() => '+')
  else if (midB.length === 0) ops = midA.map(() => '-')
  else {
    // lines as numbers: comparing two is then one step, however long they are
    const ids = new Map<string, number>()
    const idOf = (line: string) => {
      let id = ids.get(line)
      if (id === undefined) {
        id = ids.size
        ids.set(line, id)
      }
      return id
    }
    ops = shortestEdit(
      Int32Array.from(midA, idOf),
      Int32Array.from(midB, idOf),
      opts.maxEdits ?? DIFF_MAX_EDITS,
    )
  }
  const coarse = ops === null
  ops ??= [...midA.map((): Op => '-'), ...midB.map((): Op => '+')]

  const all: DiffLine[] = []
  let x = 0
  let y = 0
  const same = () => {
    all.push({ type: 'same', text: a.lines[x] as string, a: x + 1, b: y + 1 })
    x++
    y++
  }
  for (let i = 0; i < head; i++) same()
  let added = 0
  let removed = 0
  for (const op of ops) {
    if (op === '=') same()
    else if (op === '-') {
      all.push({ type: 'remove', text: a.lines[x] as string, a: x + 1, b: null })
      x++
      removed++
    } else {
      all.push({ type: 'add', text: b.lines[y] as string, a: null, b: y + 1 })
      y++
      added++
    }
  }
  for (let i = 0; i < foot; i++) same()
  if (!coarse) markSpans(all)

  const hunks: DiffHunk[] = []
  /** The index after the last line already in a hunk. */
  let shown = 0
  let current: DiffHunk | null = null
  for (let i = 0; i < all.length; i++) {
    if (all[i]?.type === 'same') continue
    const from = Math.max(shown, i - context)
    if (!current || from > shown) {
      current = { skipped: from - shown, lines: [] }
      hunks.push(current)
    }
    // the change with what is before it, then the unchanged lines after it, up to the next change
    let to = i + 1
    while (to < all.length && to <= i + context && all[to]?.type === 'same') to++
    current.lines.push(...all.slice(from, to))
    shown = to
    i = to - 1
  }
  return { hunks, tail: all.length - shown, added, removed, finalNewline, coarse }
}

/** Whether a diff shows any change at all: no changed line and the same end of the text. */
export const diffIsEmpty = (d: TextDiff): boolean => d.hunks.length === 0 && d.finalNewline === null
