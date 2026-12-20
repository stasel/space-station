/**
 * Version numbers in image tags, for the update checks (engine/updates.ts). Pure.
 *
 * What a service's tag follows is decided by its digest, not here: `postgres:17` is re-pointed by its publisher when
 * 17.7 comes out, and the check compares digests. These rules answer the two questions a digest cannot:
 *
 * - which tags name a newer version beyond the tag (`newerBeyond`): `18` for `17`, `1.4` and `2.1` for `1.2`. A tag
 *   is compared only with tags of its own kind: as many numbers, the same `v` prefix and a suffix of the same shape
 *   (`17-alpine` with `18-alpine`, `1.27-alpine3.20` with `1.29-alpine3.22`), so a release candidate (`-rc1`, `b2`,
 *   `.dev…`) or another variant never counts as newer than a plain tag. A higher number is not enough: a tag last
 *   pushed long before the current one (`newerByDate`) is the leftover of an old numbering, such as
 *   linuxserver/qbittorrent's `14.3.9` and `20.04.1` beside `5.3.1`, years older.
 * - which more specific tags could name what a floating tag points to now (`specificTags`): `1.2.10` for `1.2`,
 *   `18.1` for `latest`. The check asks the registry for their digests, highest first, and names the first that
 *   matches.
 */

export interface TagVersion {
  tag: string
  /** 'v' when the tag starts with one ("v1.2"), else ''; lower case. */
  prefix: string
  nums: number[]
  /** What follows the numbers ("-alpine", "-rc1", ".dev20240101"), lower case; '' for none. */
  suffix: string
}

/** Newer versions beyond the tag that a check reports, newest first. */
export const MAX_NEWER = 4
/** Tags beyond the tag a check asks the date of, newest first, to leave the old releases among them out. */
export const MAX_DATED = 8
/** A tag last pushed this long before the current one is an older release, whatever its number. */
export const OLDER_RELEASE_MS = 90 * 24 * 3_600_000
/** More specific tags a check asks the digest of, to name the version a floating tag points to. */
export const MAX_SPECIFIC = 3

const VERSION_RE = /^(v?)(\d+(?:\.\d+)*)(.*)$/i
/** A commit SHA or an image digest used as a tag: hex digits, letters among them. */
const HEX_RE = /^[0-9a-f]{7,64}$/i

/**
 * The version a tag names, or null for a tag that names none ("latest", "stable", "alpine", a commit SHA). A suffix
 * must begin with a separator or a letter ("1.2.3-alpine", "2023.4.0b2"), never a digit (a number has none left).
 */
export function parseTag(tag: string): TagVersion | null {
  if (HEX_RE.test(tag) && /[a-f]/i.test(tag)) return null
  const m = VERSION_RE.exec(tag)
  if (!m) return null
  const nums = (m[2] ?? '').split('.').map(Number)
  if (nums.some((n) => !Number.isSafeInteger(n))) return null
  return { tag, prefix: (m[1] ?? '').toLowerCase(), nums, suffix: (m[3] ?? '').toLowerCase() }
}

/** The suffix with its numbers left out: "-alpine3.20" and "-alpine3.21" have the same shape, "-rc1" another. */
const shape = (suffix: string) => suffix.replace(/\d+/g, '#')

/** The numbers in a suffix ("-alpine3.20" → [3, 20]), which order two tags of the same version and shape. */
const suffixNums = (suffix: string) => (suffix.match(/\d+/g) ?? []).map(Number)

/** Compares number lists part by part; a list that goes on where the other ends is the greater ([1, 2, 1] > [1, 2]). */
export function compareNums(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = (a[i] as number) - (b[i] as number)
    if (d !== 0) return Math.sign(d)
  }
  return Math.sign(a.length - b.length)
}

/** Orders two versions by their numbers, then by the numbers in their suffixes (alpine3.21 after alpine3.20). */
export function compareVersions(a: TagVersion, b: TagVersion): number {
  return compareNums(a.nums, b.nums) || compareNums(suffixNums(a.suffix), suffixNums(b.suffix))
}

/** Same kind of tag: as many numbers, the same prefix, a suffix of the same shape. */
function sameKind(a: TagVersion, b: TagVersion): boolean {
  return a.nums.length === b.nums.length && a.prefix === b.prefix && shape(a.suffix) === shape(b.suffix)
}

/**
 * Tags of the same kind that name a newer version than `current`, the newest of each major version (the first number),
 * newest first, at most `limit`: `1.4` and `2.1` for `1.2`, when 1.3, 1.4, 2.0 and 2.1 exist. Empty for a tag that
 * names no version.
 */
export function newerBeyond(current: string, tags: Iterable<string>, limit = MAX_NEWER): string[] {
  const cur = parseTag(current)
  if (!cur) return []
  const best = new Map<number, TagVersion>()
  for (const tag of tags) {
    const v = parseTag(tag)
    if (!v || !sameKind(cur, v) || compareVersions(v, cur) <= 0) continue
    const major = v.nums[0] as number
    const held = best.get(major)
    if (!held || compareVersions(v, held) > 0) best.set(major, v)
  }
  return [...best.values()]
    .sort((a, b) => compareVersions(b, a))
    .slice(0, limit)
    .map((v) => v.tag)
}

/**
 * Whether a tag beyond the current one is a newer release by its date too: not when it was last pushed (or made) more
 * than OLDER_RELEASE_MS before the current tag. Weeks apart are no evidence, as a publisher rebuilds its tags on its
 * own schedule; years are. A date the registry does not give leaves the tag a newer release, as its number says.
 */
export function newerByDate(at: number | null, currentAt: number | null): boolean {
  return at === null || currentAt === null || at >= currentAt - OLDER_RELEASE_MS
}

/**
 * Tags that could name what `current` points to now, highest first, at most MAX_SPECIFIC. For a version tag, the
 * longer versions it starts ("1.2.10", "1.2.9" for "1.2", with its exact suffix). For a tag that names no version,
 * the version tags of that variant ("1.29.3-alpine" for "alpine"), else the plain ones ("18.1" for "latest").
 */
export function specificTags(current: string, tags: Iterable<string>): string[] {
  const all = [...tags].flatMap((t) => {
    const v = parseTag(t)
    return v ? [v] : []
  })
  const cur = parseTag(current)
  let found: TagVersion[]
  if (cur)
    found = all.filter(
      (v) =>
        v.prefix === cur.prefix &&
        v.suffix === cur.suffix &&
        v.nums.length > cur.nums.length &&
        cur.nums.every((n, i) => v.nums[i] === n),
    )
  else {
    const variant = all.filter((v) => v.suffix === `-${current.toLowerCase()}`)
    found = variant.length ? variant : all.filter((v) => v.suffix === '')
  }
  return found
    .sort((a, b) => compareVersions(b, a))
    .slice(0, MAX_SPECIFIC)
    .map((v) => v.tag)
}
