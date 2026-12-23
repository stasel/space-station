/**
 * The state file of the throwaway panel and its cleanup, shared by server.ts (on SIGTERM/SIGINT, and for what an
 * interrupted run left behind) and the global teardown (when the server could not clean up after itself).
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import { connectDocker, dockerErrorMessage, isNotFound } from '../apps/server/src/docker/client.ts'
import { isOurs, LABEL } from '../apps/server/src/docker/labels.ts'
import { DATA_DIR_PREFIX, STATE_FILE } from './fixtures.ts'

export interface InstanceState {
  /** The server.ts process. */
  pid: number
  /** The panel's instance id: every Docker object it creates carries it as a label. */
  instanceId: string
  dataDir: string
  url: string
  /** Where its managed Caddy publishes HTTP and HTTPS once a domain exists: free ports, never 80 and 443. */
  caddyPorts: { http: number; https: number }
}

export function readState(): InstanceState | null {
  if (!existsSync(STATE_FILE)) return null
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as InstanceState
  } catch {
    return null
  }
}

export function writeState(state: InstanceState): void {
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
}

export function removeState(): void {
  rmSync(STATE_FILE, { force: true })
}

/** Whether a process with this pid is still running. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The Docker the e2e panel runs on, for what a spec or the cleanup looks up and changes there itself. */
export async function dockerApi() {
  return (await connectDocker(process.env.SPACE_STATION_DOCKER_HOST ?? process.env.DOCKER_HOST)).docker
}

/**
 * Removes the instance's containers, volumes, built images and networks (in that order, like the Docker test
 * harness), then its data dir with the volumes' folders in it. Only objects labelled space-station.managed=true with
 * this instance id are touched, and only a data dir the e2e server made in the temp dir is deleted; files a container
 * wrote as root there go through a helper container (removeLocalFolder). Returns what was removed; throws if anything
 * is left.
 */
export async function removeInstance(state: InstanceState): Promise<string[]> {
  const id = state.instanceId
  if (!/^[0-9a-f]{12}$/.test(id)) throw new Error(`Not a panel instance id: ${id}`)
  const docker = await dockerApi()
  const filters = { label: [`${LABEL.managed}=true`, `${LABEL.instance}=${id}`] }
  const removed: string[] = []
  const failed: string[] = []
  const attempt = async (what: string, fn: () => Promise<unknown>) => {
    try {
      await fn()
      removed.push(what)
    } catch (err) {
      if (isNotFound(err)) return
      failed.push(`${what}: ${dockerErrorMessage(err)}`)
    }
  }

  for (const c of await docker.listContainers({ all: true, filters }))
    if (isOurs(c.Labels, id))
      await attempt(`container ${c.Names[0]?.replace(/^\//, '') ?? c.Id}`, () =>
        docker.getContainer(c.Id).remove({ force: true }),
      )
  for (const v of (await docker.listVolumes({ filters })).Volumes ?? [])
    if (isOurs(v.Labels, id)) await attempt(`volume ${v.Name}`, () => docker.getVolume(v.Name).remove())
  for (const img of await docker.listImages({ filters }))
    if (isOurs(img.Labels, id))
      await attempt(`image ${img.RepoTags?.[0] ?? img.Id}`, () =>
        docker.getImage(img.Id).remove({ force: true }),
      )
  for (const n of await docker.listNetworks({ filters }))
    if (isOurs(n.Labels, id)) await attempt(`network ${n.Name}`, () => docker.getNetwork(n.Id).remove())

  const dir = resolve(state.dataDir)
  if (dirname(dir) === resolve(tmpdir()) && basename(dir).startsWith(DATA_DIR_PREFIX) && existsSync(dir)) {
    // Imported here, not at the top: the server module loads this file before it sets its Docker prefix, which the
    // folder helper's imports read once, when they first load (and it calls this only after setting it).
    const { removeLocalFolder } = await import('../apps/server/src/docker/folder-helper.ts')
    await attempt(`data dir ${dir}`, () => removeLocalFolder(docker, id, dir))
  }

  if (failed.length) throw new Error(`Could not remove ${failed.join('; ')}`)
  return removed
}
