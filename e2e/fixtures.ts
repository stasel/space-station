/**
 * Fixed values of the end-to-end suite, shared by playwright.config.ts, the throwaway panel (server.ts), the global
 * teardown and the specs, plus the free-port lookup of server.ts and the specs. The credentials and the setup token
 * only ever exist on that throwaway instance.
 */
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Fixed, so that a panel left over from an interrupted run makes the next run fail clearly instead of piling up. */
export const PORT = 3917
export const BASE_URL = `http://127.0.0.1:${PORT}`

/** Handed to startPanel like the Docker test harness does; the setup page asks for it. */
export const SETUP_TOKEN = 'e2e-setup-token-for-the-throwaway-panel'
/** The admin account the setup spec creates. */
export const ADMIN = { username: 'e2e-admin', password: 'e2e-throwaway-password' } as const

/**
 * One id per `playwright test` run. The config sets it in the main process; the web server and the workers inherit
 * it. It keeps this run's Docker names (prefix, project slugs) apart from any other panel on the same daemon.
 */
const run = process.env.SPACE_STATION_E2E_RUN || randomBytes(3).toString('hex')
if (!/^[a-z0-9]{1,8}$/.test(run))
  throw new Error(`SPACE_STATION_E2E_RUN must be 1-8 lowercase letters or digits, got ${run}`)
process.env.SPACE_STATION_E2E_RUN = run
export const RUN = run

/** The project the dependent specs share: deploy → rollback → delete, and deploy → palette, volumes, context-menus. */
export const PROJECT = { name: `E2E ${RUN}`, slug: `e2e-${RUN}` } as const
/** The Docker prefix of this run's panel (server.ts): its own Docker objects and its volumes are named with it. */
export const DOCKER_PREFIX = `statione2e${RUN}`
/**
 * busybox's volume (deploy.spec.ts): the name its mount gives, which the Volumes page shows, and its Docker name,
 * `<prefix>_<name>`. Volumes are the server's, so the prefix keeps them apart from other runs. And the file its start
 * command writes there (volumes.spec.ts).
 */
export const DATA_VOLUME = { name: 'data', docker: `${DOCKER_PREFIX}_data` } as const
export const DATA_FILE = { name: 'e2e.txt', content: `written by the e2e busybox of run ${RUN}` } as const

/** Written by server.ts while it runs; read by the global teardown, and by the next run after a hard kill. */
export const STATE_FILE = join(tmpdir(), `space-station-e2e-server-${PORT}.json`)
/**
 * What the e2e panel's Docker Hub answers (server.ts), written by the spec that needs it. `digests` gives a tag's digest
 * by `repository:tag` (`library/busybox:1.37`): a digest, or `local:<tag>` for the one Docker here has for that tag of
 * the repository. A tag not listed is `local:<itself>`, and a tag Docker here doesn't have is missing. `tags` is the tag
 * list by repository, empty when not given.
 */
export const REGISTRY_FILE = join(tmpdir(), `space-station-e2e-registry-${PORT}.json`)
export interface FakeRegistry {
  digests: Record<string, string>
  tags: Record<string, string[]>
}
/**
 * What the e2e panel reads of the server's load and disks (server.ts), written by the spec that needs other numbers than
 * the fixed ones: the fields of a HostReading (apps/server/src/metrics/host.ts) it gives take their place.
 */
export const HOST_FILE = join(tmpdir(), `space-station-e2e-host-${PORT}.json`)
/** Data dirs are made with this prefix in the temp dir; cleanup deletes nothing else. */
export const DATA_DIR_PREFIX = 'space-station-e2e-data-'
/** The admin session, saved by auth.spec.ts for the specs that start signed in. */
export const AUTH_FILE = fileURLToPath(new URL('../test-results/.auth/admin.json', import.meta.url))

/** Pulling an image into an empty Docker cache can take a while. */
export const PULL_TIMEOUT = 180_000
/** A deploy pulls the image, waits for the health check (5 s) and then watches for crashes (30 s). */
export const DEPLOY_TIMEOUT = 240_000
/** Stopping, starting or restarting a container waits on Docker, which a busy machine slows to well past 15 s. */
export const CONTAINER_TIMEOUT = 60_000

/** A TCP port nothing listens on right now: the kernel's pick for 127.0.0.1:0 (so never 80, 443 or 5432). */
export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const srv = createServer()
    srv.once('error', fail)
    srv.listen({ port: 0, host: '127.0.0.1' }, () => {
      const { port } = srv.address() as { port: number }
      srv.close(() => done(port))
    })
  })
}
