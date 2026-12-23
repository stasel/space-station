/**
 * Where service volumes keep their files: one folder per volume in the data dir, `<data dir>/volumes/<volume>`, so
 * they sit next to the database and are backed up, moved and inspected like any folder. Each is a bind-backed Docker
 * volume (engine/infra.ts ensureVolume): a `local` volume whose device is that folder, as Docker sees it.
 *
 * Docker sees it under another path when Space station runs in a container: `/data` there is a folder of the server
 * (deploy/docker-compose.yml mounts SPACE_STATION_HOST_DATA_DIR there). resolveHostDataDir finds that folder, and
 * verifyStorage checks, with a file only Space station could have written, that Docker finds the same folder there
 * before a volume is created in it. A volume made from a wrong path would be an empty folder Docker creates somewhere
 * else, and the data written to it would not be where Space station shows it, backs it up or deletes it.
 */
import { randomBytes } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join, posix, relative, resolve } from 'node:path'
import { SLUG_RE } from '@space-station/shared'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { dockerErrorMessage } from '#/docker/client.ts'
import { emptyFolderAsRoot, HELPER_FOLDER, runFolderHelper } from '#/docker/folder-helper.ts'
import { isOurs, LABEL } from '#/docker/labels.ts'
import { findSelfContainer, inContainer } from '#/docker/self.ts'

/** The folder in the data dir that holds one folder per volume. */
export const VOLUMES_FOLDER = 'volumes'
/** The file verifyStorage writes in the volumes folder and reads back through Docker; removed afterwards. */
export const STORAGE_CHECK_FILE = '.storage-check'
/**
 * What a volume's folder is renamed to while its files are deleted (`.deleting-<volume>-<random>`): out of the
 * volumes' names, which never start with a dot, so a volume of that name never sees half of the old files.
 */
export const DELETING_PREFIX = '.deleting-'

/** Volume storage that cannot be used (yet): the message says what is wrong and what to fix. */
export class StorageError extends Error {
  override name = 'StorageError'
}

/**
 * A file (or anything else that is neither a folder nor a symbolic link) where a volume's folder belongs, which a
 * delete leaves where it is (detachVolumeFolder): the Volumes page promises that a volume without a folder has no
 * files deleted, and the file may be data someone moved aside. `path` is where it is.
 */
export class FileInPlaceError extends StorageError {
  override name = 'FileInPlaceError'
  readonly path: string

  constructor(path: string, volume: string) {
    super(`${path} is a file, not the folder of volume ${volume}. Move it away`)
    this.path = path
  }
}

/** `<data dir>/volumes`, as Space station's own process sees it. */
export function volumesRoot(app: App): string {
  return resolve(app.cfg.dataDir, VOLUMES_FOLDER)
}

/**
 * The path of a volume's folder by its name alone, whatever is there now (nothing, a folder, a link): for checking a
 * name before anything is removed. The name must be a volume name (a slug: no `/`, no `..`); throws StorageError
 * otherwise.
 */
export function volumePath(app: App, volume: string): string {
  if (!SLUG_RE.test(volume)) throw new StorageError(`${JSON.stringify(volume)} is not a volume name`)
  const root = volumesRoot(app)
  const dir = join(root, volume)
  // what the slug rule already guarantees, checked where the path is made: directly in the root, nowhere else
  if (dirname(dir) !== root) throw new StorageError(`${JSON.stringify(volume)} is not a volume name`)
  return dir
}

/**
 * The folder of a volume, `<data dir>/volumes/<volume>`, as Space station's own process sees it. Only a volume name
 * is accepted, so the folder always sits directly in volumesRoot; and when it exists it must be a folder there, not a
 * symbolic link out of it (the volume would hold another folder's files) or a file. Throws StorageError otherwise.
 * Missing is fine: ensureVolume creates it.
 */
export function volumeDir(app: App, volume: string): string {
  const dir = volumePath(app, volume)
  const st = lstatSync(dir, { throwIfNoEntry: false })
  if (st && !st.isDirectory())
    throw new StorageError(
      st.isSymbolicLink()
        ? `The folder of volume ${volume} (${dir}) is a symbolic link. A volume's folder must be a folder of its own: replace the link with a folder`
        : `${dir} is a file, not the folder of volume ${volume}. Move it away`,
    )
  return dir
}

/** The folder of a volume as Docker sees it, given the data dir as Docker sees it. */
export function hostVolumeDir(hostDataDir: string, volume: string): string {
  return posix.join(hostDataDir, VOLUMES_FOLDER, volume)
}

/**
 * The paths by which a host folder (bind) mount may name a volume's folder: as Docker sees it (hostVolumeDir, `host`
 * from hostDataDir), and, when Docker runs on this machine, as this process has it, before links are resolved
 * (macOS's /var is /private/var). A volume's folder is a folder of the server, which the host folder field offers like
 * any other: Engine.removeVolume refuses while a container mounts it (containersBinding), and core/usage.ts
 * volumeUsers lists the services whose settings do.
 */
export function volumeFolders(app: App, host: HostDataDir, volume: string): string[] {
  return [
    ...new Set([
      hostVolumeDir(host.path, volume),
      ...(host.from === 'local' ? [volumePath(app, volume)] : []),
    ]),
  ]
}

/** A Docker volume as `docker volume inspect` and `docker volume ls` give it, as far as the checks below read it. */
export interface DockerVolumeInfo {
  Labels?: Record<string, string> | null
  Driver?: string
  Options?: Record<string, string> | null
}

/** Whether a Docker volume is the one this install made for `volume`: labelled with its instance id and that volume. */
export function isOwnVolume(info: DockerVolumeInfo, instanceId: string, volume: string): boolean {
  const labels = info.Labels ?? undefined
  return isOurs(labels, instanceId) && labels?.[LABEL.role] === 'volume' && labels[LABEL.volume] === volume
}

/**
 * A Docker volume as `docker volume ls` gives it, with its folder as inspect would: Docker Desktop's volume list (not
 * its inspect) reports a bind volume's device under /host_mnt, the path its VM sees.
 */
export function listedVolume<T extends DockerVolumeInfo>(info: T): T {
  const device = info.Options?.device
  if (!device?.startsWith('/host_mnt/')) return info
  return { ...info, Options: { ...info.Options, device: desktopPath(device) } }
}

/** Whether a Docker volume keeps its files in `device`: a `local` volume bound to that folder, as ensureVolume makes. */
export function isBoundTo(info: DockerVolumeInfo, device: string): boolean {
  const o = info.Options ?? {}
  return info.Driver === 'local' && o.type === 'none' && o.o === 'bind' && o.device === device
}

/** Why a same-named Docker volume this install did not make cannot be a volume's, and what to do. */
export function foreignVolumeProblem(name: string): string {
  return `A Docker volume named ${name} already exists and was not created by this Space station. Use another volume name, or remove the existing volume.`
}

/** Why a volume's Docker volume that is bound to another folder (or none) is refused, and how to fix it. */
export function boundElsewhereProblem(name: string, info: DockerVolumeInfo, device: string): string {
  const found = info.Options?.device
  return `The Docker volume ${name} keeps its files ${found ? `in ${found}` : 'in Docker'}, not in the volume's folder ${device}. Move its files into that folder if you need them, then remove the Docker volume (docker volume rm ${name} leaves the files of a folder where they are) and deploy again.`
}

/** The data dir as Docker sees it, and how that was found (the messages say what to change). */
export interface HostDataDir {
  path: string
  /** SPACE_STATION_HOST_DATA_DIR; the mount of Space station's own container; the data dir itself (no container). */
  from: 'env' | 'mount' | 'local'
}

/** Where resolveHostDataDir looks; the unit tests answer for Docker and the file system. */
export interface HostDataDirSources {
  inContainer: () => boolean
  selfContainer: () => Promise<Docker.ContainerInspectInfo | null>
  realpath: (path: string) => string
}

/**
 * A path as Docker reports it, as it was given: Docker Desktop reports the bind mounts it shares with its VM under
 * /host_mnt (a bind volume's device in its volume list, say), while a volume's device takes the path as given.
 */
export const desktopPath = (p: string): string => p.replace(/^\/host_mnt(?=\/)/, '')

/**
 * The data dir as Docker sees it, in this order:
 * 1. SPACE_STATION_HOST_DATA_DIR, when set;
 * 2. in a container: the source of the bind mount Space station's own container has at the data dir (or above it);
 * 3. not in a container (development, the tests): the data dir itself, symbolic links resolved (macOS's /var is
 *    /private/var), as Docker on the same machine sees it.
 * Throws StorageError when it cannot tell: its own container not found, the data dir not mounted from the server, or
 * mounted from a named Docker volume rather than a folder of the server.
 */
export async function resolveHostDataDir(
  app: App,
  sources: Partial<HostDataDirSources> = {},
): Promise<HostDataDir> {
  if (app.cfg.hostDataDir) return { path: app.cfg.hostDataDir, from: 'env' }
  const dataDir = resolve(app.cfg.dataDir)
  if ((sources.inContainer ?? inContainer)()) {
    const self = await (sources.selfContainer ?? (() => findSelfContainer(app, app.docker.get().docker)))()
    if (!self)
      throw new StorageError(
        `Space station runs in a container but cannot find it, so it cannot tell which folder of the server holds ${dataDir}. Set SPACE_STATION_HOST_DATA_DIR to that folder, or SPACE_STATION_SELF_CONTAINER to the container's name`,
      )
    const mount = (self.Mounts ?? [])
      .filter((m) => dataDir === m.Destination || dataDir.startsWith(`${m.Destination.replace(/\/$/, '')}/`))
      .sort((a, b) => b.Destination.length - a.Destination.length)[0]
    if (!mount)
      throw new StorageError(
        `${dataDir} is not mounted from the server, so volumes would be lost with the container. Mount a folder of the server there (deploy/docker-compose.yml does) and set SPACE_STATION_HOST_DATA_DIR to it`,
      )
    if (mount.Type !== 'bind')
      throw new StorageError(
        `${dataDir} is the Docker volume ${mount.Name ?? mount.Source}, not a folder of the server, and volumes are folders in it. Mount a folder of the server there (deploy/docker-compose.yml does) and set SPACE_STATION_HOST_DATA_DIR to it`,
      )
    return {
      path: posix.join(desktopPath(mount.Source), relative(mount.Destination, dataDir)),
      from: 'mount',
    }
  }
  try {
    return { path: (sources.realpath ?? realpathSync)(dataDir), from: 'local' }
  } catch (err) {
    throw new StorageError(`Cannot read ${dataDir}: ${(err as Error).message}`)
  }
}

const hostDirs = new WeakMap<App, Promise<HostDataDir>>()

/** resolveHostDataDir, once per process while it succeeds (the mounts of a running container do not change). */
export function hostDataDir(app: App): Promise<HostDataDir> {
  let p = hostDirs.get(app)
  if (!p) {
    p = resolveHostDataDir(app)
    hostDirs.set(app, p)
    p.catch(() => hostDirs.delete(app))
  }
  return p
}

/** What verifyStorage found. */
export interface StorageCheck {
  /** `<data dir>/volumes` as Space station sees it. */
  root: string
  /** `<data dir>/volumes` as Docker sees it, when that could be worked out. */
  hostRoot: string | null
  /** Why no volume can be created, with what to fix; null when Docker sees the same folder. */
  error: string | null
}

/** What to change, by where the data dir's path for Docker came from. */
function storageAdvice(app: App, host: HostDataDir): string {
  const dataDir = resolve(app.cfg.dataDir)
  switch (host.from) {
    case 'env':
      return `SPACE_STATION_HOST_DATA_DIR says the data folder is ${host.path}: set it to the folder of the server that is mounted at ${dataDir} (deploy/.env), or leave it empty to read it from Space station's container`
    case 'mount':
      return `Space station's container mounts ${host.path} at ${dataDir}, but Docker does not find it there (Docker on another machine, or a path Docker sees differently): set SPACE_STATION_HOST_DATA_DIR to the folder as Docker sees it`
    case 'local':
      return `Docker must see ${host.path} at that same path. On Docker Desktop, add it (or a folder above it) under Settings → Resources → File sharing. A Docker daemon on another machine (DOCKER_HOST) cannot store volumes in this folder; set SPACE_STATION_HOST_DATA_DIR if Docker sees it under another path`
  }
}

/** The user the storage check's helper reads as: Space station's own, so it may read the file Space station wrote. */
function ownUser(): string | undefined {
  return process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : undefined
}

/** The check running now, per App: checks take turns, as they share the check file. */
const checking = new WeakMap<App, Promise<unknown>>()

/**
 * Checks that Docker sees the volumes folder where Space station does: writes a random value to
 * `volumes/.storage-check` and reads it back through a helper container that bind-mounts the volumes folder by the
 * path Docker would use (resolveHostDataDir), read-only, as Space station's own user. Never throws for what it finds:
 * `error` says what is wrong and what to fix (SPACE_STATION_HOST_DATA_DIR, Docker Desktop's File sharing). `run` is
 * the helper (the unit tests pass a fake one). Checks of one App run one after the other.
 */
export function verifyStorage(
  app: App,
  opts: { run?: typeof runFolderHelper; host?: HostDataDir } = {},
): Promise<StorageCheck> {
  const result = (checking.get(app) ?? Promise.resolve()).then(() => runCheck(app, opts))
  checking.set(
    app,
    result.catch(() => {}),
  )
  return result
}

async function runCheck(
  app: App,
  opts: { run?: typeof runFolderHelper; host?: HostDataDir },
): Promise<StorageCheck> {
  const root = volumesRoot(app)
  let host: HostDataDir
  try {
    host = opts.host ?? (await hostDataDir(app))
  } catch (err) {
    return { root, hostRoot: null, error: `Volumes cannot be created: ${(err as Error).message}` }
  }
  const hostRoot = posix.join(host.path, VOLUMES_FOLDER)
  const fail = (problem: string): StorageCheck => ({
    root,
    hostRoot,
    error: `Volumes cannot be created: ${problem}. ${storageAdvice(app, host)}`,
  })
  const file = join(root, STORAGE_CHECK_FILE)
  const nonce = randomBytes(16).toString('hex')
  try {
    mkdirSync(root, { recursive: true, mode: 0o755 })
    writeFileSync(file, nonce, { mode: 0o644 })
  } catch (err) {
    return {
      root,
      hostRoot,
      error: `Volumes cannot be created: cannot write ${file}: ${(err as Error).message}`,
    }
  }
  try {
    const r = await (opts.run ?? runFolderHelper)(app.docker.get().docker, app.instanceId, {
      hostPath: hostRoot,
      readOnly: true,
      script: `cat ${HELPER_FOLDER}/${STORAGE_CHECK_FILE}`,
      user: ownUser(),
    })
    if (r.stdout.trim() === nonce) return { root, hostRoot, error: null }
    return fail(
      r.code === 0
        ? `Docker finds another check file in ${hostRoot}, so it is not the folder Space station writes to (${root})`
        : `Docker finds no check file in ${hostRoot}, so it is not the folder Space station writes to (${root})`,
    )
  } catch (err) {
    return fail(`Docker cannot mount ${hostRoot}: ${dockerErrorMessage(err)}`)
  } finally {
    rmSync(file, { force: true })
  }
}

const checks = new WeakMap<App, Promise<StorageCheck>>()

/**
 * verifyStorage, shared by the callers that ask at the same time, and kept once it passes (until the process ends:
 * its mounts do not change). A failed check is asked again next time, so fixing Docker Desktop's sharing is enough.
 */
export function checkedStorage(app: App): Promise<StorageCheck> {
  let p = checks.get(app)
  if (!p) {
    p = verifyStorage(app)
    checks.set(app, p)
    void p.then((c) => {
      if (c.error && checks.get(app) === p) checks.delete(app)
    })
  }
  return p
}

const isPermissionError = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'EACCES' || code === 'EPERM'
}

/**
 * What removeVolumeFolder did. `removed`: something was at the volume's folder, and its deletion began: the folder
 * left the volume's name, or its files started to go where they are. `error`: why not every file of it could be
 * deleted (some may be already); null when all went.
 */
export interface FolderRemoval {
  removed: boolean
  error: string | null
}

/**
 * Removes the folder of a volume, with everything in it; `removed: false` when there was none. A symbolic link in its
 * place is removed itself, never followed; a file (or anything else that is not a folder or a link) is left where it
 * is, with a FileInPlaceError: the Volumes page says a volume without a folder has no files deleted, and a file there
 * may be data someone moved aside. A folder is first renamed out of the volume's name, in one step (DELETING_PREFIX),
 * then its files are deleted without blocking the server (a database's folder can hold many thousands): a deploy that
 * mounts the name meanwhile, or after a restart halfway, gets a new empty folder, never half of the old files. A
 * folder that is a mount point of its own cannot move, so its files are deleted where they are: Engine.removeVolume
 * keeps deploys of the volume waiting until they are gone. What a restart leaves behind is removed when Space station
 * starts (removeLeftoverFolders). Files Space station's process may not remove (a container wrote them as root or
 * another user) are removed by a root helper (emptyFolderAsRoot), only once verifyStorage has confirmed that Docker's
 * path leads to this very folder.
 *
 * Throws only while nothing was removed (the name is invalid, a file is in the folder's place, the rename failed): the
 * volume is then as it was. Once files start to go, a failure is returned as `error`, never thrown, so the caller
 * records a delete that did happen. What is left of a renamed folder goes at the next start; a folder deleted where it
 * is keeps the rest of its files under the volume's name.
 *
 * Only tests call it: Engine.removeVolume holds a lock until the folder has left the volume's name, so it takes the two
 * steps apart (detachVolumeFolder, then removeDetachedFolder).
 */
export async function removeVolumeFolder(app: App, volume: string): Promise<FolderRemoval> {
  return removeDetachedFolder(app, detachVolumeFolder(app, volume))
}

/**
 * A volume's folder out of the volume's name, its files still to delete: `from` (null: nothing is left to delete).
 * `inPlace`: the folder could not move (a mount point of its own), so its files are deleted under the volume's name,
 * and a caller that keeps deploys of the volume waiting must keep them waiting until they are gone.
 */
export interface DetachedFolder {
  removed: boolean
  from: string | null
  inPlace: boolean
}

/**
 * removeVolumeFolder's first step, at once: removes a symbolic link in the folder's place, refuses a file there
 * (FileInPlaceError), and renames a folder out of the volume's name (or, for a mount point of its own, which cannot
 * move, leaves it where it is for removeDetachedFolder to empty: `inPlace`). Throws only while nothing was removed.
 */
export function detachVolumeFolder(app: App, volume: string): DetachedFolder {
  const dir = volumePath(app, volume)
  const st = lstatSync(dir, { throwIfNoEntry: false })
  if (!st) return { removed: false, from: null, inPlace: false }
  if (st.isSymbolicLink()) {
    unlinkSync(dir)
    return { removed: true, from: null, inPlace: false }
  }
  if (!st.isDirectory()) throw new FileInPlaceError(dir, volume)
  const trash = join(volumesRoot(app), `${DELETING_PREFIX}${volume}-${randomBytes(4).toString('hex')}`)
  try {
    renameSync(dir, trash)
    return { removed: true, from: trash, inPlace: false }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // a folder that is a mount point of its own cannot move: its files are deleted where they are
    if (code !== 'EBUSY' && code !== 'EXDEV') throw err
    return { removed: true, from: dir, inPlace: true }
  }
}

/** removeVolumeFolder's second step: deletes what detachVolumeFolder left to delete. Never throws. */
export async function removeDetachedFolder(app: App, d: DetachedFolder): Promise<FolderRemoval> {
  if (!d.from) return { removed: d.removed, error: null }
  try {
    await removeFolder(app, d.from)
    return { removed: true, error: null }
  } catch (err) {
    return { removed: true, error: (err as Error).message }
  }
}

/**
 * Deletes a folder directly in volumesRoot with everything in it, without blocking the event loop; through the root
 * helper for what Space station's process may not remove (see removeVolumeFolder).
 */
async function removeFolder(app: App, dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true })
  } catch (err) {
    if (!isPermissionError(err)) throw err
    const storage = await checkedStorage(app)
    if (storage.error || !storage.hostRoot)
      throw new StorageError(
        `Some files in ${dir} belong to another user, and the helper container that removes those needs the storage check to pass: ${storage.error}`,
      )
    await emptyFolderAsRoot(
      app.docker.get().docker,
      app.instanceId,
      posix.join(storage.hostRoot, basename(dir)),
    )
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Deletes the folders a volume delete renamed but did not finish (Space station stopped halfway, or the root helper
 * failed): run in the background when Space station connects to Docker. Only DELETING_PREFIX folders directly in
 * volumesRoot; what fails is logged and tried again at the next start.
 */
export async function removeLeftoverFolders(app: App): Promise<void> {
  const root = volumesRoot(app)
  let names: string[]
  try {
    names = readdirSync(root).filter((n) => n.startsWith(DELETING_PREFIX))
  } catch {
    return
  }
  for (const name of names) {
    const dir = join(root, name)
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue
    try {
      await removeFolder(app, dir)
      app.log.info({ folder: dir }, 'removed the folder of a deleted volume')
    } catch (err) {
      app.log.warn({ err, folder: dir }, 'cannot remove the folder of a deleted volume')
    }
  }
}

/**
 * What to fix when a Docker error says it could not mount a volume's folder, to add to the deploy's error; null for
 * any other error. "No such file or directory" means Docker finds no folder at that path: it is gone (a disk that is
 * not mounted, a folder moved away), or, on Docker Desktop, outside the folders it shares.
 */
export function volumeMountHint(message: string): string | null {
  if (!/error while mounting volume|failed to mount local volume/.test(message)) return null
  const raw = /mount (\/\S+?):\/var\/lib\/docker\//.exec(message)?.[1]
  const path = raw ? desktopPath(raw) : null
  const where =
    "Docker must see Space station's data folder at the path Space station gives it: on Docker Desktop, add the folder under Settings → Resources → File sharing; when Space station runs in a container, set SPACE_STATION_HOST_DATA_DIR to the folder of the server mounted at /data"
  if (/no such file or directory/i.test(message))
    return `Docker finds no folder for the volume${path ? ` at ${path}` : ''}. If the folder is gone, put its files back, or create it empty to start the volume over (Docker copies the image's files into an empty folder). If it is there, ${where}`
  return `Docker could not mount the folder of a volume${path ? ` (${path})` : ''}. ${where}`
}
