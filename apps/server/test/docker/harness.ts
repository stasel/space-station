import { mkdtempSync } from 'node:fs'
import { type AddressInfo, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IN_PROGRESS_DEPLOYMENT, SESSION_KEY_HEADER } from '@space-station/shared'
import { createTRPCClient, httpLink } from '@trpc/client'
import { type Panel, startPanel } from '#/bootstrap.ts'
import { loadConfig } from '#/config.ts'
import { removeLocalFolder } from '#/docker/folder-helper.ts'
import { instanceFilter } from '#/docker/labels.ts'
import { fixedHostReader } from '#/metrics/host.ts'
import type { AppRouter } from '#/trpc/router.ts'

const SETUP_TOKEN = 'integration-test-setup-token'

export interface Harness {
  panel: Panel
  api: ReturnType<typeof createTRPCClient<AppRouter>>
  /** The session cookie the API client signed in with, for plain HTTP requests (e.g. downloads). */
  cookie(): string
  /** The session key that goes with the cookie: the session was signed in over plain HTTP (shared/src/session.ts). */
  key(): string
  close(): Promise<void>
}

/**
 * Boots a real panel (own temp data dir and Docker instance id) and signs in through the API like a browser. Its
 * volumes' folders are in the temp data dir, which Docker must see at the same path: on Docker Desktop the temp dir
 * (/var/folders, /private/tmp) is shared by default.
 */
export async function bootPanel(env: Record<string, string> = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'panel-itest-'))
  const cfg = loadConfig({
    ...process.env,
    // the data dir as Docker sees it is the temp dir itself, unless a test says otherwise
    SPACE_STATION_HOST_DATA_DIR: '',
    SPACE_STATION_DATA_DIR: dir,
    SPACE_STATION_HOST: '127.0.0.1',
    SPACE_STATION_PORT: '0',
    NODE_ENV: 'test',
    SPACE_STATION_LOG_LEVEL: 'warn',
    ...env,
  })
  const panel = await startPanel(cfg, {
    setupToken: SETUP_TOKEN,
    retryDocker: false,
    daemonCleanup: false,
    autoCleanup: false,
    updateSchedule: false,
    hostReader: fixedHostReader(),
  })
  let cookie = ''
  let key = ''
  const api = createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: `${panel.url}/api/trpc`,
        headers: () => ({ origin: panel.url, cookie, ...(key ? { [SESSION_KEY_HEADER]: key } : {}) }),
        fetch: async (url, init) => {
          const res = await fetch(url, init as RequestInit)
          const set = res.headers.getSetCookie()
          if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ')
          return res
        },
      }),
    ],
  })
  const setup = await api.auth.setup.mutate({
    token: SETUP_TOKEN,
    username: 'admin',
    password: 'integration-password',
  })
  key = setup.sessionKey ?? ''
  return {
    panel,
    api,
    cookie: () => cookie,
    key: () => key,
    async close() {
      const { docker } = panel.app.docker.get()
      const filters = instanceFilter(panel.app.instanceId)
      for (const c of await docker.listContainers({ all: true, filters }))
        await docker
          .getContainer(c.Id)
          .remove({ force: true })
          .catch(() => {})
      for (const v of (await docker.listVolumes({ filters })).Volumes ?? [])
        await docker
          .getVolume(v.Name)
          .remove()
          .catch(() => {})
      for (const img of await docker.listImages({ filters }))
        await docker
          .getImage(img.Id)
          .remove({ force: true })
          .catch(() => {})
      for (const n of await docker.listNetworks({ filters }))
        await docker
          .getNetwork(n.Id)
          .remove()
          .catch(() => {})
      await panel.close()
      // the volumes' folders too: files a container wrote as root go through a helper (on Linux)
      await removeLocalFolder(docker, panel.app.instanceId, dir)
    },
  }
}

/** Polls until the deployment has finished and returns its final state. */
export async function waitForDeployment(h: Harness, id: string, timeoutMs = 240_000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const d = await h.api.deployments.get.query({ id })
    if (!IN_PROGRESS_DEPLOYMENT.has(d.status)) return d
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`Deployment ${id} did not finish in time`)
}

/** Listens on the port the kernel picks for 127.0.0.1:0. */
function listenOnFreePort(): Promise<Server> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen({ port: 0, host: '127.0.0.1' }, () => resolve(srv))
  })
}

/**
 * TCP ports nothing listens on right now, one per name: the kernel's picks for 127.0.0.1:0, all held until every one
 * is known, so they differ from each other (and are never 80, 443 or 5432). Ask for each port a test needs, such as
 * Caddy's HTTP and HTTPS ports, rather than counting up from one: the next port may well be taken.
 */
export async function findFreePorts<K extends string>(...names: K[]): Promise<Record<K, number>> {
  const held: Server[] = []
  try {
    while (held.length < names.length) held.push(await listenOnFreePort())
    const ports = held.map((s) => (s.address() as AddressInfo).port)
    return Object.fromEntries(names.map((name, i) => [name, ports[i]])) as Record<K, number>
  } finally {
    await Promise.all(held.map((s) => new Promise((r) => s.close(r))))
  }
}

/** A TCP port nothing listens on right now (see findFreePorts). */
export async function findFreePort(): Promise<number> {
  return (await findFreePorts('port')).port
}
