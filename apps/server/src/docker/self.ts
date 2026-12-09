import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'

/** Whether this process runs in a container: Docker puts /.dockerenv in every container it starts. */
export function inContainer(): boolean {
  return existsSync('/.dockerenv')
}

/**
 * Space station's own container, when it runs in one: the one SPACE_STATION_SELF_CONTAINER names
 * (deploy/docker-compose.yml sets it), else the one named by the hostname, which Docker sets to the short container
 * id. Null outside a container (development), and when it cannot be found, which is logged. The proxy uses it to put
 * Space station on its network; volume storage reads where Docker got the data folder from (core/volume-storage.ts).
 * Callers keep what they need of the answer: the container does not change while this process runs.
 */
export async function findSelfContainer(
  app: App,
  docker: Docker,
): Promise<Docker.ContainerInspectInfo | null> {
  if (!inContainer()) return null
  const ref = process.env.SPACE_STATION_SELF_CONTAINER || hostname()
  const info = await docker
    .getContainer(ref)
    .inspect()
    .catch(() => null)
  if (!info)
    app.log.warn({ ref }, 'running in a container, but cannot find it; set SPACE_STATION_SELF_CONTAINER')
  return info
}
