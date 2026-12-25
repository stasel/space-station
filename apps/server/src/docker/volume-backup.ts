import { lstat } from 'node:fs/promises'
import { posix } from 'node:path'
import { pipeline, type Readable } from 'node:stream'
import { createGzip } from 'node:zlib'
import { SLUG_RE } from '@space-station/shared'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { checkedStorage, StorageError, volumeDir } from '#/core/volume-storage.ts'
import { ensureImage } from '#/engine/images.ts'
import { sleep } from '#/engine/locks.ts'
import { dockerErrorMessage, isNotFound } from './client.ts'
import { baseLabels, instanceFilter, isOurs, LABEL } from './labels.ts'

/**
 * A helper that old and unknown to this process was left behind by a panel that stopped mid-download. The helpers of
 * the Files page carry the same labels and are unknown here too: they live shorter than this (docker/volume-files.ts).
 */
export const STALE_HELPER_SECONDS = 600

/** A volume that cannot be downloaded: no such volume or no folder (404), or its folder cannot be read now (400). */
export class BackupRefusedError extends Error {
  override name = 'BackupRefusedError'
  readonly status: 400 | 404

  constructor(message: string, status: 400 | 404 = 400) {
    super(message)
    this.status = status
  }
}

/** data-20261205-143000.tar.gz (UTC), named after the volume as mounts name it. */
export function backupFilename(volume: string, at = new Date()): string {
  const stamp = at.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  return `${volume}-${stamp}.tar.gz`
}

/**
 * Downloads of each volume that this process prepares or streams (openVolumeBackup), from their first check until
 * their helper is gone, and deletes of each volume it runs (claimVolumeDelete). The two exclude each other: a delete
 * would cut an archive short, and a download that starts mid-delete would stream a folder whose files are going.
 */
const downloads = new Map<string, number>()
const deletes = new Map<string, number>()

function count(m: Map<string, number>, volume: string, by: 1 | -1): void {
  const n = (m.get(volume) ?? 0) + by
  if (n > 0) m.set(volume, n)
  else m.delete(volume)
}

/** Takes one off the count once, however often it is called. */
function releaser(m: Map<string, number>, volume: string): () => void {
  let done = false
  return () => {
    if (done) return
    done = true
    count(m, volume, -1)
  }
}

/** Whether this process is preparing or streaming a download of the volume now. */
export function backupRunning(volume: string): boolean {
  return downloads.has(volume)
}

/**
 * Marks a volume as being deleted, so that no download of it starts until the returned release is called; null, and
 * nothing marked, while a download of it runs. Synchronous, so a delete and a download of one volume never both pass
 * their checks: the caller claims before its first await (Engine.removeVolume).
 */
export function claimVolumeDelete(volume: string): (() => void) | null {
  if (backupRunning(volume)) return null
  count(deletes, volume, 1)
  return releaser(deletes, volume)
}

/** Whether a delete of the volume runs now (claimVolumeDelete): nothing new of it is read or written meanwhile. */
export function volumeBeingDeleted(volume: string): boolean {
  return deletes.has(volume)
}

const beingDeleted = (volume: string) =>
  new BackupRefusedError(`Volume ${volume} is being deleted: there is nothing to back up`)

/**
 * Checks that a volume can be downloaded, by its name as mounts give it, and returns its folder as Docker sees it.
 * What is downloaded is the folder, `<data dir>/volumes/<volume>`, whether or not its Docker volume exists: a volume
 * whose folder is there but whose Docker volume is not yet (or no longer) is backed up all the same. Throws
 * BackupRefusedError when the name is not a volume's or the folder is missing (404), when something else is in the
 * folder's place (a symbolic link, a file), while the volume is being deleted, and while the storage check fails
 * (400): the helper reads the folder by the path Docker sees, which must lead to the folder Space station shows. Pulls
 * the helper image if needed, so that the download itself starts right away.
 */
export async function prepareVolumeBackup(app: App, volume: string): Promise<string> {
  const { docker } = app.docker.get()
  if (!SLUG_RE.test(volume)) throw new BackupRefusedError(`Volume ${volume} not found`, 404)
  if (deletes.has(volume)) throw beingDeleted(volume)
  let dir: string
  try {
    dir = volumeDir(app, volume)
  } catch (err) {
    if (err instanceof StorageError) throw new BackupRefusedError(err.message)
    throw err
  }
  if (!(await lstat(dir).catch(() => null))?.isDirectory())
    throw new BackupRefusedError(`Volume ${volume} not found: it has no folder (${dir})`, 404)
  const storage = await checkedStorage(app)
  if (storage.error || !storage.hostRoot)
    throw new BackupRefusedError(storage.error ?? 'Docker cannot find the volumes folder')
  await ensureImage(docker, PROBE_IMAGE)
  return posix.join(storage.hostRoot, volume)
}

/** Helper containers whose archive this process is reading. */
const activeHelpers = new Set<string>()

/** A download of this process is reading a volume through this helper container: it must stay. */
export function helperInUse(id: string): boolean {
  return activeHelpers.has(id)
}

/**
 * A gzipped tar of a volume's folder, streamed. Its entries are relative to the folder (./file), so
 * `tar -xzf … -C <dir>` into an emptied folder restores it (unpacked over the current files, it would keep every file
 * that is newer than the backup). The files are read through a helper container that bind-mounts the folder
 * read-only, by the path Docker sees (prepareVolumeBackup), and is created but never started: Docker mounts a
 * container's mounts for its archive API either way, and reads every file whatever its owner. The helper is labelled
 * with the volume's name (removeStaleHelpers), and removed when the stream ends, fails or is destroyed (a client that
 * went away). The download counts as running from its first check (backupRunning), so a delete of the volume is
 * refused all along, and it is refused itself while a delete runs.
 */
export async function openVolumeBackup(app: App, volume: string): Promise<Readable> {
  if (deletes.has(volume)) throw beingDeleted(volume)
  count(downloads, volume, 1)
  const release = releaser(downloads, volume)
  let helper: Docker.Container
  try {
    const hostPath = await prepareVolumeBackup(app, volume)
    const { docker } = app.docker.get()
    await removeStaleHelpers(app, docker)
    helper = await docker.createContainer({
      Image: PROBE_IMAGE,
      Cmd: ['true'],
      Labels: { ...baseLabels(app.instanceId, 'probe'), [LABEL.volume]: volume },
      NetworkDisabled: true,
      HostConfig: {
        NetworkMode: 'none',
        CapDrop: ['ALL'],
        ReadonlyRootfs: true,
        Mounts: [{ Type: 'bind', Source: hostPath, Target: '/volume', ReadOnly: true }],
      },
    })
  } catch (err) {
    release()
    throw err
  }
  activeHelpers.add(helper.id)
  const done = () =>
    removeHelper(app, helper).finally(() => {
      activeHelpers.delete(helper.id)
      release()
    })
  let tar: Readable
  try {
    // "/volume/." archives what is in the directory: entries are ./file, not volume/file
    tar = (await helper.getArchive({ path: '/volume/.' })) as unknown as Readable
  } catch (err) {
    await done()
    throw err
  }
  const gzip = createGzip()
  // Destroying gzip (Fastify does when the client disconnects) ends the pipeline too, which closes the Docker stream.
  pipeline(tar, gzip, (err) => {
    if (err) app.log.info({ volume, reason: err.message }, 'volume backup ended early')
    void done()
  })
  return gzip
}

/** Force-removes a helper, retrying a passing Docker error; a leftover is cleared by removeStaleHelpers later. */
async function removeHelper(app: App, helper: Docker.Container): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await helper.remove({ force: true })
      return
    } catch (err) {
      if (isNotFound(err)) return
      if (attempt === 3) {
        app.log.warn(
          { container: helper.id, error: dockerErrorMessage(err) },
          'removing a backup helper failed',
        )
        return
      }
      await sleep(1000)
    }
  }
}

/**
 * Removes helpers that a panel which stopped mid-download left behind; never one that this process is using. They
 * are labelled with the volume's name (`opts.volume`). A leftover is a container that was never started and names the
 * volume's folder in its mounts; nothing of a deleted volume should be left, so they go:
 * - at the start of each download, those older than ten minutes;
 * - once Docker is connected at start, all of them: a new process has no download running yet;
 * - before a volume is deleted, those of that volume.
 */
export async function removeStaleHelpers(
  app: App,
  docker: Docker,
  opts: { minAgeSeconds?: number; volume?: string } = {},
): Promise<void> {
  const volume = opts.volume === undefined ? LABEL.volume : `${LABEL.volume}=${opts.volume}`
  const filters = { label: [...instanceFilter(app.instanceId).label, `${LABEL.role}=probe`, volume] }
  const minAge = opts.minAgeSeconds ?? STALE_HELPER_SECONDS
  // no age check at all for 0: Docker's clock (a VM on Docker Desktop) can run a little ahead of this one
  const cutoff = minAge === 0 ? Number.POSITIVE_INFINITY : Date.now() / 1000 - minAge
  for (const c of await docker.listContainers({ all: true, filters }))
    if (isOurs(c.Labels, app.instanceId) && !activeHelpers.has(c.Id) && c.Created < cutoff)
      await docker
        .getContainer(c.Id)
        .remove({ force: true })
        .catch(() => {})
}
