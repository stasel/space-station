/**
 * What the Duplicate dialog (features/service-actions.tsx) suggests for a copy of a service: its name and its slug,
 * and the names of the new empty volumes it gets in place of the original's. A copy of a copy is numbered rather than
 * called "copy copy". Pure, so the unit tests import it (no imports from the web app).
 */
import { uniqueSlug, uniqueVolumeName } from '@space-station/shared'

const NAME_MAX = 64
const SLUG_MAX = 32

/** `s` cut to `max` characters, without the dashes the cut leaves at its end. */
const fit = (s: string, max: number) => s.slice(0, max).replace(/-+$/, '')

/** "API" → "API copy"; "API copy" → "API copy 2" when that is taken, and so on. Names need not be unique: a hint. */
export function copyName(name: string, taken: ReadonlySet<string> = new Set()): string {
  const stem = name.replace(/ copy(?: \d+)?$/, '') || name
  const base = `${stem.slice(0, NAME_MAX - ' copy'.length).trimEnd()} copy`
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const suffix = ` ${n}`
    const candidate = `${base.slice(0, NAME_MAX - suffix.length).trimEnd()}${suffix}`
    if (!taken.has(candidate)) return candidate
  }
}

/** "api" → "api-copy"; "api-copy" → "api-copy-2" when that is taken; at most 32 characters. */
export function copySlug(slug: string, taken: ReadonlySet<string>): string {
  const stem = slug.replace(/-copy(?:-\d+)?$/, '') || slug
  return uniqueSlug(`${fit(stem, SLUG_MAX - '-copy'.length)}-copy`, taken)
}

/**
 * New volume names for a copy, by the original's volume: named after the copy's slug as the New service dialog names
 * them after a new service's. A name that starts with the original's slug gets the copy's instead (api-data →
 * api-copy-data); another gets the copy's slug in front (pgdata → db-copy-pgdata). None is a volume of the server
 * (`taken`: every volume name, applied, staged or only a folder), nor another of the copy's.
 */
export function copyVolumes(
  volumes: readonly string[],
  fromSlug: string,
  toSlug: string,
  taken: ReadonlySet<string>,
): Record<string, string> {
  const used = new Set(taken)
  const prefix = toSlug || 'copy'
  const out: Record<string, string> = {}
  for (const v of new Set(volumes)) {
    const rest = v === fromSlug ? '' : v.startsWith(`${fromSlug}-`) ? v.slice(fromSlug.length + 1) : v
    const name = uniqueVolumeName(fit(rest ? `${prefix}-${rest}` : prefix, SLUG_MAX), used)
    used.add(name)
    out[v] = name
  }
  return out
}
