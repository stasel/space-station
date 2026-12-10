import { defaultFilter } from 'cmdk'

/** An entry of the command palette as its search sees it. */
export interface PaletteEntry {
  /** Unique among the entries: cmdk tells them apart by it. */
  value: string
  /** What the search matches: names, slugs, the project. */
  keywords: readonly string[]
  /**
   * Matched on its words only (`ACTION_MIN_SCORE`): it does something (signs out, opens a dialog) rather than going
   * to a project, service or page, or it has many keywords (a section of a page), whose letters a search would
   * otherwise find strewn across them.
   */
  action?: boolean
}

export interface PaletteGroup<E extends PaletteEntry> {
  heading: string
  entries: E[]
}

/**
 * The words the palette's Project settings action is found by besides its name: what the project's settings page
 * holds, as people look for it (its name and description, its network's subnet and gateway, the shared variables,
 * the compose export and the delete). The palette and its unit test share them.
 */
export const PROJECT_SETTINGS_WORDS =
  'rename description network subnet gateway shared variables export compose delete'

/**
 * The least an action needs to score. cmdk's score drops below it once a letter of the search is found inside a word
 * rather than at its start, so actions match on their words ("sign", "new serv", "env") but not on letters strewn
 * across them: Sign out scores 0.026 for "logto", Shared variables 0.005 for "redis".
 */
export const ACTION_MIN_SCORE = 0.2

/** How well the search matches an entry, 0 for not at all: cmdk's own score over its keywords. */
export function paletteScore(entry: PaletteEntry, search: string): number {
  const score = defaultFilter(entry.keywords.join(' '), search)
  return entry.action && score < ACTION_MIN_SCORE ? 0 : score
}

/**
 * The groups with only their matching entries, best first: the entries of a group by score, the groups by their best
 * entry, ties in the order given. cmdk highlights the first item of the list for Enter, and sorts the items inside a
 * group but never the groups, so the palette ranks them itself. An empty search keeps the order given and drops
 * empty groups.
 */
export function rankGroups<E extends PaletteEntry>(
  groups: readonly PaletteGroup<E>[],
  search: string,
): PaletteGroup<E>[] {
  const query = search.trim()
  if (!query) return groups.filter((g) => g.entries.length > 0)
  // Array.prototype.sort is stable: equal scores keep the order given
  return groups
    .map((g) => {
      const scored = g.entries
        .map((entry) => ({ entry, score: paletteScore(entry, query) }))
        .filter((m) => m.score > 0)
        .sort((a, b) => b.score - a.score)
      return { group: { ...g, entries: scored.map((m) => m.entry) }, best: scored[0]?.score ?? 0 }
    })
    .filter((g) => g.best > 0)
    .sort((a, b) => b.best - a.best)
    .map((g) => g.group)
}
