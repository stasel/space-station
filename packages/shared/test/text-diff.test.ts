import { describe, expect, it } from 'vitest'
import {
  changedSpans,
  DIFF_CONTEXT,
  type DiffLine,
  diffIsEmpty,
  diffLines,
  type TextDiff,
} from '../src/index.ts'

// The line diff of a file's edit (text-diff.ts), as the history of the Files page shows it: which lines
// were added and removed, the unchanged lines around them, and what is left out in between.

/** A diff as a patch reads: ` same`, `-removed`, `+added`, and `@@ n` for unchanged lines left out. */
function patch(d: TextDiff): string[] {
  const out: string[] = []
  for (const h of d.hunks) {
    if (h.skipped) out.push(`@@ ${h.skipped}`)
    for (const l of h.lines) out.push(`${l.type === 'same' ? ' ' : l.type === 'add' ? '+' : '-'}${l.text}`)
  }
  if (d.tail) out.push(`@@ ${d.tail}`)
  return out
}

/** Applies a diff's lines to the old text: what the new text must be. */
function apply(before: string, d: TextDiff): string[] {
  const old = before === '' ? [] : (before.endsWith('\n') ? before.slice(0, -1) : before).split('\n')
  const out: string[] = []
  let at = 0
  for (const h of d.hunks) {
    out.push(...old.slice(at, at + h.skipped))
    at += h.skipped
    for (const l of h.lines) {
      if (l.type !== 'add') at++
      if (l.type !== 'remove') out.push(l.text)
    }
  }
  out.push(...old.slice(at))
  return out
}

const lines = (n: number, prefix = 'line ') => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`)
const text = (l: string[]) => `${l.join('\n')}\n`

describe('diffLines', () => {
  it('finds nothing in two texts that are the same', () => {
    const d = diffLines('a\nb\n', 'a\nb\n')
    expect(d).toEqual({ hunks: [], tail: 2, added: 0, removed: 0, finalNewline: null, coarse: false })
    expect(diffIsEmpty(d)).toBe(true)
    expect(diffIsEmpty(diffLines('', ''))).toBe(true)
  })

  it('shows a changed line as removed then added, with three lines around it', () => {
    const before = lines(10)
    const after = [...before]
    after[4] = 'line five'
    const d = diffLines(text(before), text(after))
    expect(DIFF_CONTEXT).toBe(3)
    expect(patch(d)).toEqual([
      '@@ 1',
      ' line 2',
      ' line 3',
      ' line 4',
      '-line 5',
      '+line five',
      ' line 6',
      ' line 7',
      ' line 8',
      '@@ 2',
    ])
    expect(d).toMatchObject({ added: 1, removed: 1, coarse: false, finalNewline: null })
    expect(diffIsEmpty(d)).toBe(false)
  })

  it('numbers each line in the text it is in', () => {
    const d = diffLines('a\nb\nc\n', 'a\nx\ny\nc\n')
    const at = (l: DiffLine) => [l.type, l.a, l.b]
    expect(d.hunks[0]?.lines.map(at)).toEqual([
      ['same', 1, 1],
      ['remove', 2, null],
      ['add', null, 2],
      ['add', null, 3],
      ['same', 3, 4],
    ])
  })

  it('adds and removes at the start and at the end', () => {
    expect(patch(diffLines('b\nc\n', 'a\nb\nc\n'))).toEqual(['+a', ' b', ' c'])
    expect(patch(diffLines('a\nb\n', 'a\nb\nc\n'))).toEqual([' a', ' b', '+c'])
    expect(patch(diffLines('a\nb\nc\n', 'b\nc\n'))).toEqual(['-a', ' b', ' c'])
    expect(patch(diffLines('a\nb\nc\n', 'a\nb\n'))).toEqual([' a', ' b', '-c'])
  })

  it('reads a new file as all added and an emptied one as all removed', () => {
    expect(patch(diffLines('', 'a\nb\n'))).toEqual(['+a', '+b'])
    expect(diffLines('', 'a\nb\n')).toMatchObject({ added: 2, removed: 0, finalNewline: 'added' })
    expect(patch(diffLines('a\nb\n', ''))).toEqual(['-a', '-b'])
    expect(diffLines('a\nb\n', '')).toMatchObject({ added: 0, removed: 2, finalNewline: 'removed' })
  })

  it('keeps two changes that are close in one hunk and far ones apart', () => {
    const before = lines(30)
    const near = [...before]
    near[9] = 'x'
    near[14] = 'y'
    // 4 unchanged lines between them: the 3 after the first and the 3 before the second overlap
    expect(diffLines(text(before), text(near)).hunks).toHaveLength(1)
    const far = [...before]
    far[4] = 'x'
    far[24] = 'y'
    const d = diffLines(text(before), text(far))
    expect(d.hunks).toHaveLength(2)
    expect(d.hunks.map((h) => h.skipped)).toEqual([1, 13])
    expect(d.tail).toBe(2)
    // every line is either shown or counted as left out
    const shown = d.hunks.reduce((n, h) => n + h.lines.filter((l) => l.type !== 'add').length, 0)
    expect(shown + d.hunks.reduce((n, h) => n + h.skipped, 0) + d.tail).toBe(30)
  })

  it('finds the fewest changed lines when blocks move', () => {
    const d = diffLines('a\nb\nc\nd\ne\nf\n', 'a\nd\ne\nf\nb\nc\n')
    expect(d.added + d.removed).toBe(4)
    expect(apply('a\nb\nc\nd\ne\nf\n', d)).toEqual(['a', 'd', 'e', 'f', 'b', 'c'])
  })

  it('gives the new text when its lines are applied to the old, whatever the edit', () => {
    const before = lines(200)
    const cases: string[][] = [
      before.filter((_, i) => i % 7 !== 0),
      before.flatMap((l, i) => (i % 9 === 0 ? [l, `new after ${l}`] : [l])),
      before.map((l, i) => (i % 5 === 0 ? `${l}!` : l)),
      [...before.slice(100), ...before.slice(0, 100)],
      [],
      ['only one'],
      // repeated lines, which a diff must not confuse
      before.map((_, i) => (i % 2 ? 'same' : 'other')),
    ]
    for (const after of cases) {
      const d = diffLines(text(before), after.length ? text(after) : '')
      expect(apply(text(before), d)).toEqual(after)
      expect(d.added - d.removed).toBe(after.length - before.length)
    }
  })

  it('says when only the line break at the very end changed', () => {
    const added = diffLines('a\nb', 'a\nb\n')
    expect(added).toMatchObject({ hunks: [], added: 0, removed: 0, finalNewline: 'added' })
    expect(diffIsEmpty(added)).toBe(false)
    expect(diffLines('a\nb\n', 'a\nb')).toMatchObject({ hunks: [], finalNewline: 'removed' })
    // an empty last line is a line: it shows
    expect(patch(diffLines('a\n', 'a\n\n'))).toEqual([' a', '+'])
  })

  it('takes a wider or narrower context', () => {
    const before = lines(20)
    const after = [...before]
    after[9] = 'x'
    expect(patch(diffLines(text(before), text(after), { context: 0 }))).toEqual([
      '@@ 9',
      '-line 10',
      '+x',
      '@@ 10',
    ])
    expect(diffLines(text(before), text(after), { context: 50 }).hunks[0]?.lines).toHaveLength(21)
  })

  it('does not match up two texts that differ in too many lines, and says so', () => {
    const before = lines(40, 'old ')
    const after = lines(30, 'new ')
    const d = diffLines(text(before), text(after), { maxEdits: 20 })
    expect(d).toMatchObject({ coarse: true, added: 30, removed: 40 })
    expect(apply(text(before), d)).toEqual(after)
    // within the limit the same texts are matched as usual
    expect(diffLines(text(before), text(after)).coarse).toBe(false)
    // the lines both start and end with are never part of the count
    const wrapped = diffLines(text(['top', ...before, 'end']), text(['top', ...after, 'end']), {
      maxEdits: 20,
    })
    expect(wrapped.coarse).toBe(true)
    expect(patch(wrapped).at(0)).toBe(' top')
    expect(patch(wrapped).at(-1)).toBe(' end')
  })

  it('handles a long file with a small edit quickly', () => {
    const before = lines(50_000)
    const after = [...before]
    after.splice(25_000, 1, 'changed', 'and one more')
    const started = Date.now()
    const d = diffLines(text(before), text(after))
    expect(Date.now() - started).toBeLessThan(1000)
    expect(d).toMatchObject({ added: 2, removed: 1 })
  })
})

describe('the part two lines differ in', () => {
  it('is marked on a removed line and the added line that replaces it', () => {
    const d = diffLines('listen 80;\nroot /srv;\n', 'listen 8080;\nroot /srv;\n')
    const [from, to] = d.hunks[0]?.lines ?? []
    expect(from).toMatchObject({ type: 'remove', text: 'listen 80;' })
    expect(to).toMatchObject({ type: 'add', text: 'listen 8080;' })
    // "listen 80" and ";" are in both: nothing left of the old line, "80" more in the new one
    expect(from?.span).toEqual([9, 9])
    expect(to?.span).toEqual([9, 11])
    expect(to?.text.slice(...(to?.span ?? [0, 0]))).toBe('80')
  })

  it('pairs the lines of a run only when as many were added as removed', () => {
    const paired = diffLines('port: 1\nhost: a\n', 'port: 2\nhost: b\n').hunks[0]?.lines ?? []
    expect(paired.map((l) => l.span)).toEqual([
      [6, 7],
      [6, 7],
      [6, 7],
      [6, 7],
    ])
    const uneven = diffLines('port: 1\n', 'port: 2\nhost: b\n').hunks[0]?.lines ?? []
    expect(uneven.every((l) => l.span === undefined)).toBe(true)
  })

  it('is left out when two lines share next to nothing', () => {
    expect(changedSpans('abc', 'xyz')).toBeNull()
    expect(changedSpans('a = 1', 'b = 2')).toBeNull()
    expect(changedSpans('server_name a;', 'server_name b;')).toEqual({ a: [12, 13], b: [12, 13] })
    // what both start with is not counted again as what both end with
    expect(changedSpans('aaaa', 'aaaaaa')).toEqual({ a: [4, 4], b: [4, 6] })
  })
})
