/**
 * What the System page's Clean up row and its "Clean up now" dialog say (features/cleanup.tsx): the size that can be
 * freed, the last automatic run, the groups of the preview, the confirm button's total and why it cannot act, and the
 * line a run ends with. The server's answers are system.cleanupPreview and system.cleanupRun (engine/cleanup.ts).
 * Pure, so the unit tests import it (no imports from the web app).
 */
import { formatBytes } from '@space-station/shared'

/** An image of the preview (engine/cleanup.ts CleanupImage). */
export interface CleanupImageLike {
  id: string
  tags: string[]
  size: number
  source: 'pulled' | 'backfill' | 'built'
  service: string | null
}

/** The parts of system.cleanupPreview the page reads. */
export interface CleanupPreviewLike {
  images: CleanupImageLike[]
  containers: unknown[]
  networks: unknown[]
  /** What the images take (shared layers counted with each). */
  size: number
  buildCache: { size: number; unavailable: string | null }
  untagged: { images: { id: string }[]; size: number; unavailable: string | null }
  lastRun: { at: number; removed: number; freed: number } | null
  running: boolean
}

/** The two options of the whole Docker host the admin ticked. */
export interface CleanupExtras {
  buildCache: boolean
  untagged: boolean
}

/** What system.cleanupRun answers (engine/cleanup.ts CleanupOutcome). */
export interface CleanupOutcomeLike {
  removed: string[]
  kept: string[]
  images: number
  containers: number
  networks: number
  freed: number
  buildCache: number | null
}

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`

/** "a, b and c". */
function list(parts: string[]): string {
  return parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
}

/** Space station's own objects in the preview: what the button removes without a tick. */
export const ownCount = (p: CleanupPreviewLike): number =>
  p.images.length + p.containers.length + p.networks.length

/** An image by its first tag (and how many more it has), or by its short id when it has none. */
export function imageLabel(img: { id: string; tags: string[] }): string {
  const [first, ...rest] = img.tags
  if (!first) return `untagged image ${img.id.replace(/^sha256:/, '').slice(0, 12)}`
  return rest.length ? `${first} (+${rest.length} more)` : first
}

/** The preview's images by how Space station came by them, in the order the dialog lists them. */
export function imageGroups(p: CleanupPreviewLike): Record<CleanupImageLike['source'], CleanupImageLike[]> {
  const out: Record<CleanupImageLike['source'], CleanupImageLike[]> = { pulled: [], built: [], backfill: [] }
  for (const img of p.images) out[img.source].push(img)
  return out
}

/** Why an option of the whole Docker host cannot be ticked now, or null when it can. */
export function extraUnavailable(p: CleanupPreviewLike, which: keyof CleanupExtras): string | null {
  // the size counts only records nothing uses or shares: at 0 there is nothing worth a rebuild from scratch
  if (which === 'buildCache') return p.buildCache.unavailable ?? (p.buildCache.size === 0 ? 'Empty' : null)
  return p.untagged.unavailable ?? (p.untagged.images.length === 0 ? 'None found' : null)
}

/** What a run with these options would remove: the bytes at most, and how many objects (the build cache as one). */
export function cleanupTotal(p: CleanupPreviewLike, extras: CleanupExtras): { bytes: number; items: number } {
  const cache = extras.buildCache && !extraUnavailable(p, 'buildCache')
  const untagged = extras.untagged && !extraUnavailable(p, 'untagged')
  return {
    bytes: p.size + (cache ? p.buildCache.size : 0) + (untagged ? p.untagged.size : 0),
    items: ownCount(p) + (cache ? 1 : 0) + (untagged ? p.untagged.images.length : 0),
  }
}

/**
 * The confirm button: the bytes it frees at most, or the objects it removes when they take none. At most: an image's
 * size counts the layers it shares with others, and the build cache's figure is an upper bound too.
 */
export function confirmLabel(total: { bytes: number; items: number }): string {
  return total.bytes > 0
    ? `Clean up (up to ${formatBytes(total.bytes)})`
    : `Clean up ${plural(total.items, 'item')}`
}

/** What an option of the whole Docker host would remove at most, with how many images when they are known. */
export function extraAmount(size: number, images?: number): string {
  return images === undefined
    ? `up to ${formatBytes(size)}`
    : `${plural(images, 'image')}, up to ${formatBytes(size)}`
}

/** Why the dialog's confirm button cannot act, or null when it can. */
export function confirmBlocked(p: CleanupPreviewLike, extras: CleanupExtras): string | null {
  if (p.running) return 'A cleanup is running'
  if (cleanupTotal(p, extras).items === 0) return 'Nothing to clean up'
  return null
}

/**
 * Why "Clean up now" on the row cannot open the dialog, or null when it can: there is nothing to show in it until
 * the preview is in, nor while a run goes or nothing at all can be removed.
 */
export function openBlocked(p: CleanupPreviewLike | undefined, state: { docker: boolean; failed: boolean }) {
  if (!state.docker) return 'Docker is not reachable'
  if (!p)
    return state.failed ? 'What can be cleaned up could not be listed' : 'Looking for what can be cleaned up'
  if (p.running) return 'A cleanup is running'
  const extras = { buildCache: true, untagged: true }
  if (cleanupTotal(p, extras).items === 0) return 'Nothing to clean up'
  return null
}

/**
 * The row's headline: what can be freed now among Space station's own objects (at most: shared layers are counted
 * with each image). It says so when there is none of those: the button may still offer the whole host's options.
 */
export function reclaimableText(p: CleanupPreviewLike): string {
  const n = ownCount(p)
  if (n === 0) return "Nothing of Space station's own to clean up"
  return p.size > 0 ? `Up to ${formatBytes(p.size)} reclaimable` : `${plural(n, 'item')} to remove`
}

/** The last automatic run, as "Last automatic run <when> · freed up to <bytes>"; `when` is the caller's (relative). */
export function lastRunText(
  lastRun: CleanupPreviewLike['lastRun'],
  when: (at: number) => string,
): string | null {
  if (!lastRun) return null
  return `Last automatic run ${when(lastRun.at)} · freed up to ${formatBytes(lastRun.freed)}`
}

/** The line a run ends with: what it removed and the bytes that freed at most, or that nothing was removed. */
export function outcomeText(o: CleanupOutcomeLike): string {
  const parts = [
    o.images ? plural(o.images, 'image') : '',
    o.containers ? plural(o.containers, 'container') : '',
    o.networks ? plural(o.networks, 'network') : '',
    o.buildCache !== null ? 'the build cache' : '',
  ].filter(Boolean)
  if (parts.length === 0) return 'Nothing was removed: what was listed is in use again or gone.'
  return `Removed ${list(parts)}. Up to ${formatBytes(o.freed)} freed.`
}
