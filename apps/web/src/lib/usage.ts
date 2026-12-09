/**
 * How a service that uses a volume or a network is marked: on the Volumes page, on the Networks page and in a
 * network's members table (features/network-settings.tsx), with the same words for the same state. The states are
 * core/usage.ts's (`via` and `leaving`). Pure, so the unit tests import it (no imports from the web app).
 */
import type { Tone } from '@space-station/shared'

/** A service's use of a volume or a network, as core/usage.ts lists it, as far as usageMark reads it. */
export interface UsageLike {
  via: 'applied' | 'staged' | 'deployment'
  leaving: boolean
}

/**
 * A use's pill: `staged` when only the staged changes add it, `until the next deploy` when only the current
 * deployment still has it, and when the staged changes end it, `removal staged` (as the Domains page says of an
 * address) or, for a service staged for deletion whose staged changes added it, `staged, leaving`. None for a use
 * the applied settings have and keep.
 */
export function usageMark(u: UsageLike): { label: string; tone: Tone } | null {
  if (u.via === 'deployment') return { label: 'until the next deploy', tone: 'warning' }
  if (u.leaving) return { label: u.via === 'staged' ? 'staged, leaving' : 'removal staged', tone: 'danger' }
  if (u.via === 'staged') return { label: 'staged', tone: 'staged' }
  return null
}
