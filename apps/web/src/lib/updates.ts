/**
 * What the web app says about image updates (engine/updates.ts on the server): the arrows of the service card and the
 * sheet's header, the Updates part of the Source section and the Settings page's. Pure, so the unit tests import it.
 */
import { hasReferences, normalizeImageRef, splitImageRef } from '@space-station/shared'
import { listText, plural } from './format.ts'

/** A service's updates as the server reports them (serviceCard's `update`). */
export interface UpdateInfo {
  kind: 'image' | 'github'
  pinned: boolean
  auto: boolean
  checkedAt: number | null
  available: boolean
  deployed: boolean
  version: string | null
  message: string | null
  running: string | null
  newer: string[]
  error: string | null
}

/** What Update installs, in a few words: "1.2.10", "commit abc1234", or "a newer image" when no tag names it. */
export function updateTarget(u: Pick<UpdateInfo, 'kind' | 'version'>): string {
  if (u.kind === 'github') return u.version ? `commit ${u.version}` : 'a newer commit'
  return u.version ?? 'a newer image'
}

/**
 * Which arrow: 'available' when Update installs something within the tag (the accent colour), 'newer' when a version
 * beyond the tag is out, which takes a change of the tag (`--newer`, a colour the accent never has).
 */
export type UpdateTone = 'available' | 'newer'

/**
 * The arrows of the service card and the sheet's header: an update within the tag first, then the versions beyond it,
 * each with its tooltip and accessible name. Empty when there is neither, or the source is pinned.
 */
export function updateArrows(u: UpdateInfo | null | undefined): { tone: UpdateTone; text: string }[] {
  if (!u || u.pinned) return []
  const arrows: { tone: UpdateTone; text: string }[] = []
  if (u.available)
    arrows.push({
      tone: 'available',
      text: `Update available: ${updateTarget(u)}${u.auto ? '. It installs automatically.' : ''}`,
    })
  const newer = newerText(u)
  if (newer) arrows.push({ tone: 'newer', text: newer })
  return arrows
}

/**
 * The tag a check asks the registry about, "latest" for a name without one. `ref` is the name as it resolves, null when
 * that reaches a secret: then the tag as written, or null when a reference can hold it (`acme/${{shared.APP}}`).
 */
export function checkedTag(ref: string | null, written: string): string | null {
  const last = written.slice(written.lastIndexOf('/') + 1)
  if (ref === null && !last.includes(':') && hasReferences(last)) return null
  return splitImageRef(ref ?? normalizeImageRef(written)).tag ?? 'latest'
}

/**
 * The Updates part's lines: `update` is the update within the tag, beside its arrow, or null; `state` says what holds
 * without one ("Up to date", or that the settings name another source than the one deployed: after a failed deploy, or
 * a rollback or change of a variable in the image name). It is null with one,
 * and after a failed check of a deployed source, which found nothing out (its error has a line of its own). `running` is
 * what runs now. `tag` is the tag the settings name ("1.2"), for an update no more specific tag names; null when it is
 * not known here (checkedTag).
 */
export function updateState(
  u: UpdateInfo,
  tag: string | null,
): { update: string | null; state: string | null; running: string | null } {
  const running = u.running ? `Runs ${u.kind === 'github' ? `commit ${u.running}` : u.running}` : null
  if (u.pinned)
    return {
      update: null,
      state:
        u.kind === 'github' ? 'Pinned to a commit: it never changes' : 'Pinned to a digest: it never changes',
      running: null,
    }
  if (u.available)
    return {
      update:
        u.kind === 'image' && !u.version
          ? `A newer ${tag ? `${tag} ` : ''}image is available`
          : `Update available: ${updateTarget(u)}${u.message ? ` "${u.message}"` : ''}`,
      state: null,
      running,
    }
  if (u.checkedAt === null) return { update: null, state: 'Not checked yet', running: null }
  if (!u.deployed)
    return {
      update: null,
      state: `The service uses another ${u.kind === 'github' ? 'source' : 'image'} than its settings name now`,
      running,
    }
  if (u.error) return { update: null, state: null, running }
  return { update: null, state: 'Up to date', running }
}

/**
 * The versions beyond the tag in one sentence, beside their arrow: "1.38 is out: change the tag to move to it", "19 and
 * 18 are out: …"; null when there are none.
 */
export function newerText(u: Pick<UpdateInfo, 'newer' | 'pinned'>): string | null {
  if (u.pinned || u.newer.length === 0) return null
  if (u.newer.length === 1) return `${u.newer[0]} is out: change the tag to move to it`
  return `${listText(u.newer)} are out: change the tag to move to one`
}

/** The intervals Settings offers for the checks (UPDATE_CHECK_HOURS on the server). */
export const CHECK_INTERVALS: readonly { hours: number; label: string }[] = [
  { hours: 1, label: 'Every hour' },
  { hours: 6, label: 'Every 6 hours' },
  { hours: 12, label: 'Every 12 hours' },
  { hours: 24, label: 'Once a day' },
  { hours: 0, label: 'Never' },
]

/** 4 → "04:00". */
export function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`
}

/** When a service that updates automatically is updated, for its switch: "Daily at 04:00 (Europe/Amsterdam)". */
export function autoWhen(hour: number, timeZone: string): string {
  return `Daily at ${hourLabel(hour)} (${timeZone})`
}

/** What the last pass found, after "Last checked …": "3 services, 1 update available, 1 check failed". */
export function lastCheckText(c: { checked: number; available: number; failed: number }): string {
  const parts = [plural(c.checked, 'service')]
  if (c.available) parts.push(`${plural(c.available, 'update')} available`)
  if (c.failed) parts.push(`${plural(c.failed, 'check')} failed`)
  return parts.join(', ')
}
