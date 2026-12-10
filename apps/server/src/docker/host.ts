import type { App } from '#/app.ts'
import { CALL_TIMEOUT_MS } from '#/docker/client.ts'

/** The Docker host's CPUs and memory, as `docker info` gives them (NCPU, MemTotal). */
export interface HostResources {
  cpus: number
  memoryBytes: number
}

/**
 * How long an answer is kept. Neither number changes while the daemon runs, but resizing a Docker Desktop VM restarts
 * the daemon behind the same connection: the new size shows within this long.
 */
export const HOST_RESOURCES_TTL_MS = 30_000

/** Per connection (a reconnect asks again): when it was asked, and the answer, shared while it is on its way. */
const asked = new WeakMap<object, { at: number; answer: Promise<HostResources | null> }>()

/**
 * The CPUs and memory of the Docker host: the review refuses a CPU limit above the CPU count, as Docker would
 * (engine/apply.ts), and warns of memory limits above the memory; the resource sliders stop at them
 * (`system.host`), and the System page shows them. Null while Docker is not connected, does not answer within
 * CALL_TIMEOUT_MS, or leaves either number out. A failure is not kept: the next call asks again.
 */
export function hostResources(app: App): Promise<HostResources | null> {
  const conn = app.docker.conn
  if (!conn) return Promise.resolve(null)
  const now = Date.now()
  const kept = asked.get(conn)
  if (kept && now - kept.at < HOST_RESOURCES_TTL_MS) return kept.answer
  // @types/dockerode leaves out info()'s options; dockerode passes the abortSignal on. With a deadline: an answer
  // that never comes would hold up every review and apply of a CPU limit (the project lock too)
  const info = conn.docker.info as (o: {
    abortSignal: AbortSignal
  }) => Promise<{ NCPU?: unknown; MemTotal?: unknown }>
  const entry = {
    at: now,
    answer: Promise.resolve()
      .then(() => info.call(conn.docker, { abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) }))
      .then((r) => {
        const cpus = Number(r.NCPU)
        const memoryBytes = Number(r.MemTotal)
        return cpus > 0 && memoryBytes > 0 ? { cpus, memoryBytes } : null
      })
      .catch(() => {
        if (asked.get(conn) === entry) asked.delete(conn)
        return null
      }),
  }
  asked.set(conn, entry)
  return entry.answer
}
