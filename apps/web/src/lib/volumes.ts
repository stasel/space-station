/**
 * What the Volumes page says about each volume: its state's pill and explanation, its size ("at least" when it was
 * measured only in part), the total, and why a backup or a delete is not offered. The server's answers are
 * volumes.list (core/volume-list.ts) and volumes.sizes (core/volume-sizes.ts). Pure, so the unit tests import it (no
 * imports from the web app).
 */
import { formatBytes, type Tone } from '@space-station/shared'

/** core/volume-list.ts VolumeState. */
export type VolumeState = 'ready' | 'pending' | 'folder-only' | 'missing-folder' | 'elsewhere' | 'taken'

/** A service that uses a volume, as core/usage.ts lists it (lib/usage.ts usageMark marks it). */
export interface VolumeUser {
  label: string
  via: 'applied' | 'staged' | 'deployment'
  leaving: boolean
  /** It mounts the volume's folder, or a folder in it, as a host folder (core/usage.ts volumeUsers). */
  hostFolder?: true
}

/** A row of volumes.list, as far as these helpers read it. */
export interface VolumeRowLike {
  volume: string
  /** Its Docker volume's name, whether it exists or not. */
  dockerName: string
  state: VolumeState
  /** Its folder is there: what a backup reads, a size measures and a delete removes. */
  hasFolder: boolean
  users: readonly VolumeUser[]
}

/** A size from volumes.sizes. */
export interface VolumeSize {
  bytes: number | null
  complete: boolean
  incomplete: string | null
}

export const VOLUME_STATE: Record<VolumeState, { label: string; tone: Tone; hint: string }> = {
  ready: {
    label: 'ready',
    tone: 'success',
    hint: 'Its folder and its Docker volume are there.',
  },
  pending: {
    label: 'created on deploy',
    tone: 'staged',
    hint: 'A service mounts it: the next deploy of that service creates its folder and its Docker volume.',
  },
  'folder-only': {
    label: 'folder only',
    tone: 'info',
    hint: 'A folder without a Docker volume. The next deploy that mounts it uses the folder with the files in it.',
  },
  'missing-folder': {
    label: 'folder missing',
    tone: 'danger',
    hint: 'Its Docker volume is there, its folder is not.',
  },
  elsewhere: {
    label: 'bound elsewhere',
    tone: 'danger',
    hint: 'Its Docker volume keeps its files in another folder.',
  },
  taken: {
    label: 'name taken',
    tone: 'danger',
    hint: 'A Docker volume of that name was not created by this Space station.',
  },
}

/**
 * The size column: `–` for a volume without a folder, `?` while unknown, `at least …` for a folder measured only in
 * part. `size` is volumes.sizes' entry for the volume (none for a volume without a folder).
 */
export function sizeText(size: VolumeSize | undefined): string {
  if (!size || size.bytes === null) return '?'
  return size.complete ? formatBytes(size.bytes) : `at least ${formatBytes(size.bytes)}`
}

/**
 * The total of the volumes' sizes, only when every folder's size is exact: `{ bytes }`. Otherwise `{ missing }` says
 * which volumes keep it from being one, so a sum of what is known never reads as the whole. Volumes without a folder
 * (created on deploy, folder missing, a Docker volume alone) take no space here and count for nothing.
 */
export function volumesTotal(
  rows: readonly VolumeRowLike[],
  sizes: Readonly<Record<string, VolumeSize>>,
): { bytes: number } | { missing: string } {
  const unknown: string[] = []
  const partial: string[] = []
  let bytes = 0
  for (const r of rows) {
    const size = sizes[r.volume]
    if (!size) {
      if (r.hasFolder) unknown.push(r.volume)
      continue
    }
    if (size.bytes === null) unknown.push(r.volume)
    else if (!size.complete) partial.push(r.volume)
    else bytes += size.bytes
  }
  if (!unknown.length && !partial.length) return { bytes }
  const parts = [
    partial.length ? `${list(partial)} ${partial.length === 1 ? 'is' : 'are'} measured only in part` : '',
    unknown.length ? `the size of ${list(unknown)} is unknown` : '',
  ].filter(Boolean)
  return { missing: `No total: ${parts.join(', and ')}` }
}

const list = (names: string[]) =>
  names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`

/**
 * The line under a volume's name about its Docker volume: its name, and for a volume that has none yet, that a deploy
 * creates it.
 */
export function dockerVolumeText(v: VolumeRowLike): string {
  if (v.state === 'pending') return `Docker volume ${v.dockerName}, created on deploy`
  if (v.state === 'folder-only')
    return `No Docker volume yet: the next deploy that mounts it creates ${v.dockerName}`
  return `Docker volume ${v.dockerName}`
}

/**
 * Why the volume cannot be downloaded now; null when it can. A backup reads its folder through a helper container,
 * by the path Docker sees, so it needs the folder and the storage check (`storageError`: volumes.storage's error).
 */
export function backupBlocked(v: VolumeRowLike, storageError: string | null = null): string | null {
  if (v.state === 'pending') return 'Nothing to back up yet: its folder is created on deploy'
  if (v.state === 'missing-folder') return 'Its folder is missing: there is nothing to back up'
  if (!v.hasFolder) return 'It has no folder: there is nothing to back up'
  if (storageError) return 'Backups need the storage check to pass: see the message above'
  return null
}

const its = (n: number) => (n === 1 ? 'its' : 'their')

/**
 * Why the volume cannot be deleted now, in words; null when it can. A service that still mounts it (or its folder, as
 * a host folder), applied or staged, needs the mount removed; one that only keeps it until its next deploy (the
 * removal is staged, or its settings dropped it and the deploy without it has not gone live) needs only that deploy.
 */
export function deleteBlocked(v: VolumeRowLike): string | null {
  if (v.users.length) {
    const name = (u: VolumeUser) => (u.hostFolder ? `${u.label} (host folder)` : u.label)
    const mounting = v.users.filter((u) => !u.leaving).map(name)
    const leaving = v.users.filter((u) => u.leaving).map(name)
    return [
      mounting.length
        ? `Used by ${list(mounting)}: remove the mount on ${its(mounting.length)} Volumes tab and deploy first`
        : '',
      leaving.length
        ? `${mounting.length ? 'Also used' : 'Used'} by ${list(leaving)} until ${its(leaving.length)} next deploy: deploy first`
        : '',
    ]
      .filter(Boolean)
      .join('. ')
  }
  if (v.state === 'pending') return 'Nothing to delete: it does not exist yet'
  if (v.state === 'taken')
    return 'The Docker volume of this name was not created by this Space station, which never deletes it'
  return null
}
