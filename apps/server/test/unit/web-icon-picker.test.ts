import { describe, expect, it } from 'vitest'
import { ICON_CATALOG } from '../../../web/src/lib/icon-catalog.ts'
import { gridMove, ICON_COLUMNS, iconSections } from '../../../web/src/lib/icon-picker.ts'

// The icon picker's grid (apps/web/src/lib/icon-picker.ts): a search keeps the catalogue's groups and order, and the
// arrow keys move by icon and by row, where each group starts a row of its own.

describe('iconSections', () => {
  it('lists every icon, by group, when the search is empty', () => {
    const sections = iconSections('')
    expect(sections.flatMap((s) => s.entries)).toHaveLength(ICON_CATALOG.length)
    expect(sections.every((s) => s.entries.length > 0)).toBe(true)
  })

  it('leaves out the groups a search finds nothing in', () => {
    const sections = iconSections('grafana')
    expect(sections.flatMap((s) => s.entries.map((e) => e.id))).toContain('logo-grafana')
    expect(iconSections('no icon is called this')).toEqual([])
  })
})

describe('gridMove', () => {
  const sections = iconSections('')
  const [first, second] = sections
  if (!first || !second) throw new Error('the catalogue has at least two groups')
  const ids = (s: typeof first) => s.entries.map((e) => e.id)

  it('moves by one icon across a group boundary, and stops at the ends', () => {
    const lastOfFirst = ids(first).at(-1) as string
    expect(gridMove(sections, lastOfFirst, 'ArrowRight')).toBe(ids(second)[0])
    expect(gridMove(sections, ids(second)[0] as string, 'ArrowLeft')).toBe(lastOfFirst)
    expect(gridMove(sections, ids(first)[0] as string, 'ArrowLeft')).toBeUndefined()
    expect(gridMove(sections, ids(first)[3] as string, 'Home')).toBe(ids(first)[0])
    expect(gridMove(sections, ids(first)[0] as string, 'End')).toBe(ICON_CATALOG.at(-1)?.id)
  })

  it('moves by row in the same column, or to the end of a shorter row', () => {
    expect(gridMove(sections, ids(first)[1] as string, 'ArrowDown')).toBe(ids(first)[ICON_COLUMNS + 1])
    expect(gridMove(sections, ids(first)[ICON_COLUMNS + 1] as string, 'ArrowUp')).toBe(ids(first)[1])
    // a short last row: from the column past its end, Down lands on its last icon
    const small = [
      { group: first.group, entries: first.entries.slice(0, ICON_COLUMNS + 2) },
      { group: second.group, entries: second.entries.slice(0, 3) },
    ]
    expect(gridMove(small, ids(first)[5] as string, 'ArrowDown')).toBe(ids(first)[ICON_COLUMNS + 1])
    // the next group starts a row: Down from its group's last row goes there
    expect(gridMove(small, ids(first)[ICON_COLUMNS] as string, 'ArrowDown')).toBe(ids(second)[0])
    expect(gridMove(small, ids(second)[2] as string, 'ArrowDown')).toBeUndefined()
    expect(gridMove(small, ids(first)[0] as string, 'Tab')).toBeUndefined()
  })
})
