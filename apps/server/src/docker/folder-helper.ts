import { lstatSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import type Docker from 'dockerode'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { ensureImage } from '#/engine/images.ts'
import { type ExecResult, execCollect } from './exec.ts'
import { baseLabels } from './labels.ts'

/** Where a helper sees the folder it was given. */
export const HELPER_FOLDER = '/folder'
/** How long a script in a helper may run, unless the caller says otherwise. */
const SCRIPT_TIMEOUT_MS = 5_000

export interface FolderHelperOptions {
  /** A folder on the Docker host (the path Docker sees, not Space station's own when it runs in a container). */
  hostPath: string
  readOnly: boolean
  /** Run by `sh -c` in the helper, with the folder at HELPER_FOLDER. */
  script: string
  /** `uid:gid`; root when left out. */
  user?: string
  /**
   * Capabilities on top of none. Root without capabilities is held to the files' permissions like any user, so
   * removing what a container wrote as another user needs DAC_OVERRIDE (and FOWNER in sticky folders).
   */
  capAdd?: string[]
  /**
   * Without SELinux's confinement of containers, on a server that has it: its older policies hide files under /dev.
   * Only for a look at what is there, with `readOnly`; the other limits of a helper stay.
   */
  noSelinux?: boolean
  /** How long the script may run (SCRIPT_TIMEOUT_MS when left out). */
  timeoutMs?: number
  /**
   * How long Docker may take to create the helper, to start it and to remove it, each; no limit when left out. Docker
   * looks at the folder as it creates the helper and mounts it as it starts it, and either may hang on a network mount
   * that is down. A deadline that passes is a timeout error (isTimeout).
   */
  callTimeoutMs?: number
}

/**
 * What the script printed and how it ended. `stdoutBytes` is always there from a real helper; the unit tests' fake
 * helpers may leave it out, and readers fall back to `stdout`.
 */
export type FolderHelperResult = Omit<ExecResult, 'stdoutBytes'> & { stdoutBytes?: Buffer }

/**
 * Runs a shell script in a throwaway busybox helper (PROBE_IMAGE) that bind-mounts one folder of the Docker host: to
 * read what Docker sees there (the storage check of core/volume-storage.ts, the host folder suggestions of
 * docker/host-folders.ts, the graphics cards of docker/gpu-cards.ts), and to remove files Space station's own process may not (a container wrote them as root or
 * another user). The mount is a `Mounts` entry without CreateMountpoint, so Docker refuses a folder that is not there
 * ("bind source path does not exist") rather than create it as root, as `Binds` would. Like the port probe
 * (docker/probe.ts): no network, no capabilities beyond those asked for, a read-only root, labelled with the instance
 * id, removed when the script ends, and it sleeps only a little longer than the script may take and removes itself
 * when it exits, so a Space station that stops halfway does not leave it behind for long.
 *
 * It takes the instance id rather than the App, so the scripts and test cleanups that have no App (dev-reset,
 * e2e/instance.ts) use the same helper. Docker's errors (a folder it cannot mount, say) are thrown as they are.
 */
export async function runFolderHelper(
  docker: Docker,
  instanceId: string,
  o: FolderHelperOptions,
): Promise<FolderHelperResult> {
  const timeoutMs = o.timeoutMs ?? SCRIPT_TIMEOUT_MS
  /** A new deadline for each call; nothing without one, as dockerode would send an undefined option to Docker. */
  const deadline = () => (o.callTimeoutMs ? { abortSignal: AbortSignal.timeout(o.callTimeoutMs) } : {})
  await ensureImage(docker, PROBE_IMAGE)
  const helper = await docker.createContainer({
    Image: PROBE_IMAGE,
    Cmd: ['sleep', String(Math.ceil(timeoutMs / 1000) + 20)],
    User: o.user ?? '0:0',
    Labels: baseLabels(instanceId, 'probe'),
    NetworkDisabled: true,
    StopTimeout: 1,
    HostConfig: {
      NetworkMode: 'none',
      CapDrop: ['ALL'],
      CapAdd: o.capAdd?.length ? o.capAdd : undefined,
      SecurityOpt: o.noSelinux && o.readOnly ? ['label=disable'] : undefined,
      ReadonlyRootfs: true,
      AutoRemove: true,
      LogConfig: { Type: 'none', Config: {} },
      Mounts: [{ Type: 'bind', Source: o.hostPath, Target: HELPER_FOLDER, ReadOnly: o.readOnly }],
    },
    ...deadline(),
  })
  try {
    await helper.start(deadline())
    return await execCollect(docker, helper, ['sh', '-c', o.script], { timeoutMs, user: o.user ?? '0:0' })
  } finally {
    // AutoRemove may be removing it already; one that is left exits and removes itself after its sleep. The remove waits
    // for a start that hangs, so it needs its deadline too
    await helper.remove({ force: true, ...deadline() }).catch(() => {})
  }
}

/**
 * Empties a folder on the Docker host through a helper running as root, with the capabilities that removing other
 * users' files takes: for the files a container wrote that Space station's own process may not remove (root-owned
 * ones, when Space station runs as a user). Removes what is in the folder, never the folder itself (its parent is
 * not mounted), and never follows a symbolic link: `find -delete` removes the link. Throws with the helper's output
 * when anything is left. `run` is the helper (the unit tests pass a fake one).
 */
export async function emptyFolderAsRoot(
  docker: Docker,
  instanceId: string,
  hostPath: string,
  run: typeof runFolderHelper = runFolderHelper,
): Promise<void> {
  const r = await run(docker, instanceId, {
    hostPath,
    readOnly: false,
    // busybox's find exits 0 when it could not delete something: the folder must be empty afterwards
    script: `find ${HELPER_FOLDER} -mindepth 1 -delete; test -z "$(ls -A ${HELPER_FOLDER})"`,
    capAdd: ['DAC_OVERRIDE', 'FOWNER'],
    timeoutMs: 60_000,
  })
  if (r.code !== 0)
    throw new Error(`Could not empty ${hostPath}: ${r.stderr.trim() || 'files are left in it'}`)
}

/**
 * Removes a folder of this machine with everything in it, for the cleanups that run on the Docker host itself (the
 * Docker test harness, the e2e cleanup, dev-reset): Node first, and what Node may not remove (files a container wrote
 * as root, when this process runs as a user) is emptied through emptyFolderAsRoot at the same path, then removed. A
 * missing folder is fine; a symbolic link is removed, never followed. Only for paths Docker sees as this machine does:
 * `noRootHelper` says why Docker may not (rootHelperProblem), and then such files are left, with that reason, rather
 * than the folder of that path on the Docker host emptied as root. `run` is the helper (the unit tests pass a fake
 * one). fs.promises.rm, not rmSync: rmSync reports a file it may not remove deep in the folder as ENOTEMPTY of the
 * folder on macOS, where the permission error is what tells the helper's case apart.
 */
export async function removeLocalFolder(
  docker: Docker,
  instanceId: string,
  dir: string,
  run: typeof runFolderHelper = runFolderHelper,
  opts: { noRootHelper?: string | null } = {},
): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true })
    return
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // only a folder's contents go through the helper: a link in its place is never followed to its target
    if ((code !== 'EACCES' && code !== 'EPERM') || !lstatSync(dir).isDirectory()) throw err
    if (opts.noRootHelper)
      throw new Error(
        `Some files in ${dir} belong to another user, and ${opts.noRootHelper}. Remove them yourself (sudo rm -r ${dir})`,
        { cause: err },
      )
  }
  await emptyFolderAsRoot(docker, instanceId, realpathSync(dir), run)
  await rm(dir, { recursive: true, force: true })
}

/**
 * Why removeLocalFolder must not empty folders of the data dir `dataDir` through its root helper, or null when it may:
 * the helper bind-mounts a folder by the path this process has for it, which is that folder only where Docker sees
 * the data dir at the same path. Not when SPACE_STATION_HOST_DATA_DIR (`hostDataDir`) names another path for it
 * (Docker on another machine, or in a VM that mounts it elsewhere): the same path there may be another folder, whose
 * files the helper would delete as root.
 */
export function rootHelperProblem(dataDir: string, hostDataDir: string | null): string | null {
  if (!hostDataDir) return null
  const own = resolve(dataDir)
  let real = own
  try {
    real = realpathSync(own)
  } catch {
    // not there (yet): compared as written
  }
  if (hostDataDir === own || hostDataDir === real) return null
  return `Docker sees the data folder as ${hostDataDir} (SPACE_STATION_HOST_DATA_DIR), not as ${own}, so the helper that removes such files as root would mount another folder`
}
