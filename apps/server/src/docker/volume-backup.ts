import { pipeline, type Readable } from 'node:stream'
import { createGzip } from 'node:zlib'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { ensureImage } from '#/engine/images.ts'
import { sleep } from '#/engine/locks.ts'
import { dockerErrorMessage, isNotFound } from './client.ts'
import { baseLabels, instanceFilter, isOurs, LABEL } from './labels.ts'

/** Docker's rule for volume names. It also keeps a name safe in an API path and in a file name. */
const VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/
/** A helper that old and unknown to this process was left behind by a panel that stopped mid-download. */
const STALE_HELPER_SECONDS = 600

/** A volume that cannot be downloaded: missing (404), or not one of the panel's service volumes (400). */
export class BackupRefusedError extends Error {
  override name = 'BackupRefusedError'
  readonly status: 400 | 404

  constructor(message: string, status: 400 | 404 = 400) {
    super(message)
    this.status = status
  }
}

/** shop_data-20261205-143000.tar.gz (UTC). */
export function backupFilename(volume: string, at = new Date()): string {
  const stamp = at.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  return `${volume}-${stamp}.tar.gz`
}

/**
 * Throws BackupRefusedError unless the volume exists, this panel created it, and it is not one of Caddy's (they hold
 * its certificates and keys). Pulls the helper image if needed, so that the download itself starts right away.
 */
export async function prepareVolumeBackup(app: App, name: string): Promise<void> {
  const { docker } = app.docker.get()
  if (!VOLUME_NAME_RE.test(name)) throw new BackupRefusedError(`Volume ${name} not found`, 404)
  let labels: Record<string, string> | null | undefined
  try {
    labels = ((await docker.getVolume(name).inspect()) as { Labels?: Record<string, string> | null }).Labels
  } catch (err) {
    if (isNotFound(err)) throw new BackupRefusedError(`Volume ${name} not found`, 404)
    throw err
  }
  if (!isOurs(labels, app.instanceId))
    throw new BackupRefusedError('This volume was not created by Space station')
  if (labels?.[LABEL.role] === 'caddy')
    throw new BackupRefusedError(
      "The proxy's volumes hold its certificates and keys; they cannot be downloaded",
    )
  await ensureImage(docker, PROBE_IMAGE)
}

/** Helper containers whose archive this process is reading. */
const activeHelpers = new Set<string>()

/**
 * A gzipped tar of a panel volume, streamed. Its entries are relative to the volume's root (./file), so
 * `tar -xzf … -C <dir>` into an emptied volume restores it (unpacked over the current files, it would keep every file
 * that is newer than the backup). The files are read through a helper container that mounts the volume read-only
 * and is created but never started: Docker mounts a container's volumes for its archive API either way. The helper
 * is removed when the stream ends, fails or is destroyed (a client that went away).
 */
export async function openVolumeBackup(app: App, name: string): Promise<Readable> {
  await prepareVolumeBackup(app, name)
  const { docker } = app.docker.get()
  await removeStaleHelpers(app, docker)
  const helper = await docker.createContainer({
    Image: PROBE_IMAGE,
    Cmd: ['true'],
    Labels: { ...baseLabels(app.instanceId, 'probe'), [LABEL.volume]: name },
    NetworkDisabled: true,
    HostConfig: {
      NetworkMode: 'none',
      Mounts: [{ Type: 'volume', Source: name, Target: '/volume', ReadOnly: true }],
    },
  })
  activeHelpers.add(helper.id)
  const done = () => removeHelper(app, helper).finally(() => activeHelpers.delete(helper.id))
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
    if (err) app.log.info({ volume: name, reason: err.message }, 'volume backup ended early')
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
 * Removes helpers that a panel which stopped mid-download left behind; never one that this process is using. A
 * leftover pins its volume (Docker refuses to remove a volume that a container mounts, even one never started), so:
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
