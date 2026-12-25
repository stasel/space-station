/**
 * What the volume field of a mount offers and says: the server's volumes to pick from (volumes.list, with their sizes
 * from volumes.sizes), "Create volume <name>" for a new name, and the caption under the row (a new or an existing
 * volume, its state when it is not ready, and the other services that mount it). Volumes are the server's, so a
 * service of another project is named with its project. Pure, so the unit tests import it (no imports from the web
 * app).
 */
import { REFERENCE_RE, SLUG_HINT, SLUG_RE } from '@space-station/shared'
import { sizeText, VOLUME_STATE, type VolumeSize, type VolumeState } from './volumes.ts'

/** A service that uses a volume, as volumes.list gives it. */
export interface PickerUser {
  serviceId: string
  projectSlug: string
  /** `project/service`. */
  label: string
}

/** A row of volumes.list, as far as the picker reads it. */
export interface PickerVolume {
  volume: string
  state: VolumeState
  users: readonly PickerUser[]
}

/** Whose mount the field edits: the service (none yet in the New service dialog) and its project. */
export interface PickerContext {
  serviceId?: string
  projectSlug: string
}

/**
 * The services other than this one that mount the volume: `db` for one of this project, `shop/db` for one of
 * another. The same semantics as the review's warning: applied, staged or only their current deployment.
 */
export function otherUsers(v: PickerVolume | undefined, ctx: PickerContext): string[] {
  if (!v) return []
  const names = v.users
    .filter((u) => u.serviceId !== ctx.serviceId)
    .map((u) => (u.projectSlug === ctx.projectSlug ? (u.label.split('/').pop() ?? u.label) : u.label))
  return [...new Set(names)]
}

/**
 * A volume that is there to share: its folder or Docker volume exists, or another service mounts it already. A name
 * only this service's own staged settings mount is still a new volume, created on its deploy.
 */
export function isExisting(v: PickerVolume | undefined, ctx: PickerContext): v is PickerVolume {
  return !!v && (v.state !== 'pending' || otherUsers(v, ctx).length > 0)
}

export type VolumeChoice =
  | { kind: 'create'; volume: string }
  | {
      kind: 'existing'
      volume: string
      state: VolumeState
      /** The other services that mount it. */
      users: string[]
      /** Its size, when volumes.sizes has measured it. */
      size: string | null
    }

/** At most this many volumes are offered; typing narrows them. */
export const MAX_CHOICES = 100

const sizeOf = (sizes: Readonly<Record<string, VolumeSize>> | undefined, volume: string) => {
  const size = sizes?.[volume]
  return size && size.bytes !== null ? sizeText(size) : null
}

/**
 * What the list offers for the text in the field. `filter` is off right after the field takes the focus, so every
 * volume is offered whatever name it holds (switching a default name to an existing volume), and on once something
 * is typed: then the volumes whose names contain the text, those starting with it first. "Create volume <name>" comes
 * first when the text is a valid name no volume has; an invalid name offers no create. Nothing while `volumes` is
 * undefined (volumes.list loads, or failed): whether a name is new is not known then, and the field says why the list
 * is empty instead.
 */
export function volumeChoices(o: {
  text: string
  volumes: readonly PickerVolume[] | undefined
  sizes?: Readonly<Record<string, VolumeSize>>
  ctx: PickerContext
  filter: boolean
}): VolumeChoice[] {
  const volumes = o.volumes
  if (!volumes) return []
  const text = o.text.trim().toLowerCase()
  const known = volumes.find((v) => v.volume === text)
  const create: VolumeChoice[] =
    text && SLUG_RE.test(text) && !isExisting(known, o.ctx) ? [{ kind: 'create', volume: text }] : []
  const rank = (name: string) => (name === text ? 0 : name.startsWith(text) ? 1 : 2)
  const matching = volumes
    .filter((v) => isExisting(v, o.ctx))
    .filter((v) => !o.filter || !text || v.volume.includes(text))
    .sort((a, b) => (o.filter ? rank(a.volume) - rank(b.volume) : 0) || a.volume.localeCompare(b.volume))
  return [
    ...create,
    ...matching.slice(0, MAX_CHOICES).map(
      (v): VolumeChoice => ({
        kind: 'existing',
        volume: v.volume,
        state: v.state,
        users: otherUsers(v, o.ctx),
        size: sizeOf(o.sizes, v.volume),
      }),
    ),
  ]
}

export interface CaptionLine {
  text: string
  tone: 'muted' | 'warning' | 'danger'
}

/**
 * The lines under a volume row: what the name is (an invalid name, a new volume, or one another service mounts that
 * no deploy has created yet), an existing volume's size once it was measured, its state when that is not ready (in
 * the Volumes page's words), and the other services that mount it. A volume that exists is not called so: the line
 * that says "New volume" is what tells the two apart. Short: the folder a volume is (`volumes/<name>`) is in "How
 * volumes work". Nothing for an empty field (its list offers the volumes and says how to make one), nor while
 * `volumes` is undefined (volumes.list loads, or failed, which the list says): new or existing is not known then.
 */
export function volumeCaption(o: {
  volume: string
  volumes: readonly PickerVolume[] | undefined
  sizes?: Readonly<Record<string, VolumeSize>>
  ctx: PickerContext
}): CaptionLine[] {
  const name = o.volume
  if (!name) return []
  if (!SLUG_RE.test(name)) return [{ text: `A volume name is ${SLUG_HINT}`, tone: 'danger' }]
  if (!o.volumes) return []
  const v = o.volumes.find((x) => x.volume === name)
  if (!isExisting(v, o.ctx)) return [{ text: 'New volume, created on deploy', tone: 'muted' }]
  const size = sizeOf(o.sizes, name)
  const lines: CaptionLine[] = []
  // pending and shared: another service's settings name it, and the first deploy that mounts it creates it
  if (v.state === 'pending')
    lines.push({ text: 'Shared volume, created by the first deploy that mounts it', tone: 'muted' })
  else if (size) lines.push({ text: size, tone: 'muted' })
  if (v.state !== 'ready' && v.state !== 'pending') {
    const s = VOLUME_STATE[v.state]
    lines.push({ text: `${s.label}: ${s.hint}`, tone: s.tone === 'danger' ? 'danger' : 'muted' })
  }
  const users = otherUsers(v, o.ctx)
  if (users.length)
    lines.push({
      text: `Already used by ${users.join(', ')}: both read and write the same files`,
      tone: 'warning',
    })
  return lines
}

/**
 * A typed volume name in lower case, as volume names are, but for its `${{…}}` references: a variable's name keeps
 * its case (`${{global.MEDIA_VOLUME}}`).
 */
export function lowerVolumeName(text: string): string {
  let out = ''
  let at = 0
  for (const m of text.matchAll(REFERENCE_RE)) {
    const start = m.index ?? 0
    out += text.slice(at, start).toLowerCase() + m[0]
    at = start + m[0].length
  }
  return out + text.slice(at).toLowerCase()
}
