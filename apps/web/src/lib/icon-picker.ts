import { ICON_GROUPS, type IconEntry, type IconGroup, searchIcons } from './icon-catalog.ts'

/**
 * The icon picker's grid (features/icon-picker.tsx): the icons a search finds, by group, and where the arrow keys
 * move. Kept apart from the component, and free of `@/` imports, so unit tests can import it.
 */

/** Icons per row. The grid's CSS (`grid-cols-8`) must say the same, or Up and Down land on the wrong icon. */
export const ICON_COLUMNS = 8

export type IconSection = { group: IconGroup; entries: IconEntry[] }

/** The icons the query finds, in the catalogue's groups and order; a group with none is left out. */
export function iconSections(query: string): IconSection[] {
  const found = searchIcons(query)
  return ICON_GROUPS.map((group) => ({ group, entries: found.filter((e) => e.group === group) })).filter(
    (s) => s.entries.length > 0,
  )
}

type Cell = { id: string; row: number; col: number }

/** Each icon's row and column: a group starts a new row, so a short group's row is short. */
function cells(sections: IconSection[]): Cell[] {
  const out: Cell[] = []
  let row = 0
  for (const s of sections) {
    for (const [i, e] of s.entries.entries())
      out.push({ id: e.id, row: row + Math.floor(i / ICON_COLUMNS), col: i % ICON_COLUMNS })
    row += Math.ceil(s.entries.length / ICON_COLUMNS)
  }
  return out
}

/**
 * The icon a key moves to from `id`, or undefined when the key does not move (or there is nowhere to go). Left and
 * Right go to the previous and next icon, across rows and groups; Up and Down to the row above or below, in the same
 * column or the last icon of a shorter row; Home and End to the first and last icon.
 */
export function gridMove(sections: IconSection[], id: string, key: string): string | undefined {
  const all = cells(sections)
  const i = all.findIndex((c) => c.id === id)
  const here = all[i]
  if (!here) return undefined
  const inRow = (row: number) => all.filter((c) => c.row === row)
  const vertical = (row: number) => {
    const target = inRow(row)
    return (target.find((c) => c.col === here.col) ?? target.at(-1))?.id
  }
  switch (key) {
    case 'ArrowRight':
      return all[i + 1]?.id
    case 'ArrowLeft':
      return i > 0 ? all[i - 1]?.id : undefined
    case 'ArrowDown':
      return vertical(here.row + 1)
    case 'ArrowUp':
      return vertical(here.row - 1)
    case 'Home':
      return all[0]?.id
    case 'End':
      return all.at(-1)?.id
    default:
      return undefined
  }
}
