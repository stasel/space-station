/**
 * The server's volumes as the Volumes page lists them: one row per volume name, with what Docker and the data dir
 * hold for it, who uses it, and whether a deploy can mount it. A volume is its folder, `<data dir>/volumes/<volume>`,
 * plus a Docker volume bound to it (core/volume-storage.ts, engine/infra.ts ensureVolume); either can be there without
 * the other, and services may mount a name before either exists. The states follow the checks a deploy makes
 * (ensureVolume, hasOwnVolume), so the page says beforehand what a deploy would refuse, and how to fix it.
 *
 * Only reads: Docker's volume list (every volume, so that a same-named volume of someone else is noticed), the volumes
 * folder (one level), and the services' settings (core/usage.ts: their volume mounts, and host folder mounts of a
 * volume's folder or of a folder in it). Hidden entries of the volumes folder
 * (`.storage-check`, `.deleting-*`) are never volumes: a volume's name is a slug, which never starts with a dot.
 */
import type { Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { SLUG_RE } from '@space-station/shared'
import type { App } from '#/app.ts'
import { LABEL } from '#/docker/labels.ts'
import { volumeName } from './naming.ts'
import { type ResourceUse, usage, volumeUsers } from './usage.ts'
import {
  boundElsewhereProblem,
  type DockerVolumeInfo,
  foreignVolumeProblem,
  type HostDataDir,
  hostDataDir,
  hostVolumeDir,
  isBoundTo,
  isOwnVolume,
  listedVolume,
  volumeDir,
  volumeFolders,
  volumesRoot,
} from './volume-storage.ts'

/**
 * - `ready`: its Docker volume is bound to its folder, and the folder is there.
 * - `pending`: neither exists yet; a service's settings mount it, and its deploy creates both.
 * - `folder-only`: a folder without a Docker volume: files put there by hand, or left by a Docker volume removed by
 *   hand. The next deploy that mounts it adopts the folder with its files; unused, it can be deleted.
 * - `missing-folder`: its Docker volume is there, its folder is not (or something else is in its place): deploys and
 *   starts that mount it fail rather than start on an empty folder.
 * - `elsewhere`: its Docker volume keeps its files in another folder (the data folder moved, say), or in Docker:
 *   deploys refuse it.
 * - `taken`: a Docker volume of that name exists that this install did not create: deploys refuse to use it.
 */
export type VolumeState = 'ready' | 'pending' | 'folder-only' | 'missing-folder' | 'elsewhere' | 'taken'

export interface VolumeRow {
  /** The name mounts use, and the name of its folder. */
  volume: string
  /** Its Docker volume's name, volumeName(volume), whether it exists or not. */
  dockerName: string
  state: VolumeState
  /** What is wrong and what to do, for `missing-folder`, `elsewhere` and `taken`, and when a file is in the folder's place. */
  problem: string | null
  /**
   * Whether its folder is there, a folder of its own (not a link or a file): what a backup reads, a size measures and
   * a delete removes. `elsewhere` and `taken` rows may have one or not; `ready` and `folder-only` always do.
   */
  hasFolder: boolean
  /**
   * For `elsewhere`: the folder its Docker volume keeps its files in instead; null when it keeps them in Docker
   * (no bind), and for every other state. Removing the Docker volume leaves that folder's files where they are, but
   * deletes files kept in Docker.
   */
  boundTo: string | null
  /**
   * The folder as Docker and the server see it (`hostVolumeDir`): what its Docker volume binds, and where to find it
   * on the server. Null while that path is unknown (volumes.storage says why).
   */
  folder: string | null
  /** The same folder as Space station's own process sees it, when that path differs: in Space station's container. */
  ownFolder: string | null
  /** When its Docker volume was created, else when its folder was (when the file system says); null when unknown. */
  createdAt: number | null
  /**
   * The services that use it (core/usage.ts volumeUsers): applied, staged, or only their current deployment; and
   * leaving. Those that mount its folder, or a folder in it, as a host folder are marked `hostFolder`: a delete is
   * refused for them as for the others, and a backup reads files they may be writing.
   */
  users: ResourceUse[]
}

/** The volumes folder's entries that may be volumes: their names are slugs. A missing folder has none. */
async function volumeEntries(app: App): Promise<Map<string, Stats>> {
  const root = volumesRoot(app)
  let names: string[]
  try {
    names = (await readdir(root)).filter((n) => SLUG_RE.test(n))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
    throw err
  }
  const found = new Map<string, Stats>()
  for (const name of names) {
    const st = await lstat(join(root, name)).catch(() => null)
    if (st) found.set(name, st)
  }
  return found
}

/** Why the entry at a volume's folder is not a folder: volumeDir's message (a symbolic link, a file). */
function notAFolder(app: App, volume: string): string {
  try {
    volumeDir(app, volume)
    return `The folder of volume ${volume} is missing`
  } catch (err) {
    return (err as Error).message
  }
}

/** The server's volumes, by name: see the top of this file. */
export async function listVolumes(app: App): Promise<VolumeRow[]> {
  const { docker } = app.docker.get()
  const uses = usage(app)
  // unknown when Space station cannot tell where Docker finds its data folder: volumes.storage says why
  const host: HostDataDir | null = await hostDataDir(app).catch(() => null)
  const listed = ((await docker.listVolumes()).Volumes ?? []) as (DockerVolumeInfo & {
    Name: string
    CreatedAt?: string
  })[]
  const all = listed.map(listedVolume)
  const byName = new Map(all.map((v) => [v.Name, v]))
  // this install's Docker volumes of volumes, named volumeName(<its volume label>): one made under another
  // SPACE_STATION_DOCKER_PREFIX is not the Docker volume this install mounts for that name
  const docked = new Map<string, (typeof all)[number]>()
  for (const v of all) {
    const volume = v.Labels?.[LABEL.volume]
    if (
      volume &&
      SLUG_RE.test(volume) &&
      v.Name === volumeName(volume) &&
      isOwnVolume(v, app.instanceId, volume)
    )
      docked.set(volume, v)
  }
  const entries = await volumeEntries(app)
  const names = new Set([
    ...docked.keys(),
    ...[...entries].filter(([, st]) => st.isDirectory()).map(([name]) => name),
    ...uses.volumes.keys(),
  ])
  const rows: VolumeRow[] = []
  for (const volume of names) {
    const dockerName = volumeName(volume)
    const own = docked.get(volume)
    const foreign = own ? undefined : byName.get(dockerName)
    const entry = entries.get(volume)
    const isFolder = entry?.isDirectory() ?? false
    const local = join(volumesRoot(app), volume)
    const folder = host ? hostVolumeDir(host.path, volume) : null
    let state: VolumeState
    let problem: string | null = null
    if (foreign) {
      state = 'taken'
      problem = foreignVolumeProblem(dockerName)
    } else if (own && folder && !isBoundTo(own, folder)) {
      state = 'elsewhere'
      problem = boundElsewhereProblem(dockerName, own, folder)
    } else if (own && !isFolder) {
      state = 'missing-folder'
      problem = entry
        ? notAFolder(app, volume)
        : `The folder ${folder ?? local} is missing, so services that mount it cannot deploy or start. Put its files back, or create the folder empty to start the volume over: Docker copies the image's files into an empty folder.`
    } else if (own) state = 'ready'
    else if (isFolder) state = 'folder-only'
    else {
      state = 'pending'
      if (entry) problem = notAFolder(app, volume)
    }
    const created = own?.CreatedAt ? Date.parse(own.CreatedAt) : Number.NaN
    const born = isFolder && entry && entry.birthtimeMs > 0 ? entry.birthtimeMs : null
    rows.push({
      volume,
      dockerName,
      state,
      problem,
      hasFolder: isFolder,
      boundTo: state === 'elsewhere' ? (own?.Options?.device ?? null) : null,
      folder,
      ownFolder: !folder || (host?.from !== 'local' && local !== folder) ? local : null,
      createdAt: Number.isFinite(created) ? created : own ? null : born,
      // a host folder mount names the folder as Docker sees it; unknown, only as Space station's process has it
      users: volumeUsers(uses, volume, host ? volumeFolders(app, host, volume) : [local]),
    })
  }
  return rows.sort((a, b) => a.volume.localeCompare(b.volume))
}
