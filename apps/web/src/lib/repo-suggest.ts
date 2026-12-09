/**
 * The Repository field's suggestions: what the typed text asks for, and which repositories match it, in what order.
 * Pure, so the unit tests import it (no imports from the web app).
 *
 * Once an owner and a slash are typed ("stasel/a", or a github.com URL that far) the field lists that owner's
 * repositories; before the slash it can only filter the repositories of the connected token.
 */
import { GITHUB_OWNER_RE } from '@space-station/shared'

/** The most suggestions the field shows; typing more of the name narrows them. */
export const SUGGEST_LIMIT = 20

/** What a repository needs to be suggested: GitHub's answers (`GhRepo`) have it. */
export interface RepoLike {
  fullName: string
  pushedAt: number | null
}

/** "stasel/a" → the owner and the start of a repository name. */
export interface RepoQuery {
  owner: string
  prefix: string
}

/**
 * The typed text without the start of a github.com address, as `parseGithubRepo` takes them: a web address with or
 * without https:// and www., or an SSH remote. "https://github.com/stasel/a" → "stasel/a".
 */
export function bareRepoText(input: string): string {
  return input
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/^(?:ssh:\/\/)?git@github\.com[:/]/i, '')
}

/**
 * The owner and the start of the name, once the text has a valid owner and a slash; null before the slash, and for
 * an owner GitHub would not allow. More of an address after the name (a page of the repository) is ignored, and so
 * is a trailing ".git".
 */
export function parseRepoQuery(input: string): RepoQuery | null {
  const m = /^([^/\s]+)\/([^/\s?#]*)/.exec(bareRepoText(input))
  if (!m?.[1] || !GITHUB_OWNER_RE.test(m[1])) return null
  return { owner: m[1], prefix: (m[2] ?? '').replace(/\.git$/i, '') }
}

/** Both lists, each repository once (GitHub ignores case in names), the first list's entry kept. */
export function mergeRepos<T extends RepoLike>(first: readonly T[], second: readonly T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const r of [...first, ...second]) {
    const key = r.fullName.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(r)
  }
  return out
}

/** Most recently pushed first, then by name; never pushed (an empty repository) last. */
function newerFirst(a: RepoLike, b: RepoLike): number {
  return (b.pushedAt ?? -1) - (a.pushedAt ?? -1) || a.fullName.localeCompare(b.fullName)
}

/**
 * The repositories to suggest for the typed text, at most `limit`, best first. Case does not matter.
 * - "owner/prefix": that owner's repositories whose name starts with the prefix, then those whose name contains it.
 * - text without a slash: repositories whose full name starts with it or whose name does, then those containing it.
 * - nothing typed: the most recently pushed.
 * Within each group the most recently pushed comes first.
 */
export function suggestRepos<T extends RepoLike>(
  input: string,
  repos: readonly T[],
  limit = SUGGEST_LIMIT,
): T[] {
  const q = parseRepoQuery(input)
  const text = bareRepoText(input).toLowerCase()
  /** 0 = starts with, 1 = contains, null = no match */
  const rank = (r: T): number | null => {
    const full = r.fullName.toLowerCase()
    const slash = full.indexOf('/')
    const owner = full.slice(0, slash)
    const name = full.slice(slash + 1)
    if (q) {
      if (owner !== q.owner.toLowerCase()) return null
      const prefix = q.prefix.toLowerCase()
      return name.startsWith(prefix) ? 0 : name.includes(prefix) ? 1 : null
    }
    // a slash with an owner GitHub would not allow: nothing of theirs can be suggested
    if (text.includes('/')) return full.startsWith(text) ? 0 : null
    return full.startsWith(text) || name.startsWith(text) ? 0 : full.includes(text) ? 1 : null
  }
  return repos
    .map((r) => ({ r, rank: rank(r) }))
    .filter((x): x is { r: T; rank: number } => x.rank !== null)
    .sort((a, b) => a.rank - b.rank || newerFirst(a.r, b.r))
    .slice(0, limit)
    .map((x) => x.r)
}
