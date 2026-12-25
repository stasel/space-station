import { type GpuCard, type HostGpus, noGpuReason } from '@space-station/shared'
import type { App } from '#/app.ts'
import { CALL_TIMEOUT_MS, compareApiVersions } from '#/docker/client.ts'
import { gpuCards } from '#/docker/gpu-cards.ts'

/** The Docker host's CPUs and memory, as `docker info` gives them (NCPU, MemTotal). */
export interface HostResources {
  cpus: number
  memoryBytes: number
}

/**
 * How long an answer is kept. The numbers do not change while the daemon runs, but resizing a Docker Desktop VM
 * restarts the daemon behind the same connection, and so does setting up the NVIDIA Container Toolkit: the change
 * shows within this long.
 */
export const HOST_RESOURCES_TTL_MS = 30_000

/** The API whose `docker info` lists the CDI devices Docker found (DiscoveredDevices). */
const CDI_LIST_API = '1.50'

/** What is read of `docker info`; @types/dockerode types the whole answer as any. */
interface DockerInfo {
  NCPU?: unknown
  MemTotal?: unknown
  MemoryLimit?: unknown
  SwapLimit?: unknown
  PidsLimit?: unknown
  Runtimes?: Record<string, unknown> | null
  DiscoveredDevices?: { Source?: string; ID?: string }[] | null
}

/** Per connection (a reconnect asks again): when it was asked, and the answer, shared while it is on its way. */
const asked = new WeakMap<object, { at: number; answer: Promise<DockerInfo | null> }>()

/**
 * `docker info`, kept for HOST_RESOURCES_TTL_MS and shared by the readers below. Null while Docker is not connected or
 * does not answer within CALL_TIMEOUT_MS. A failure is not kept: the next call asks again.
 */
function dockerInfo(app: App): Promise<DockerInfo | null> {
  const conn = app.docker.conn
  if (!conn) return Promise.resolve(null)
  const now = Date.now()
  const kept = asked.get(conn)
  if (kept && now - kept.at < HOST_RESOURCES_TTL_MS) return kept.answer
  // @types/dockerode leaves out info()'s options; dockerode passes the abortSignal on. With a deadline: an answer
  // that never comes would hold up every review and apply of a CPU limit (the project lock too)
  const info = conn.docker.info as (o: { abortSignal: AbortSignal }) => Promise<DockerInfo>
  const entry = {
    at: now,
    answer: Promise.resolve()
      .then(() => info.call(conn.docker, { abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) }))
      .catch(() => {
        if (asked.get(conn) === entry) asked.delete(conn)
        return null
      }),
  }
  asked.set(conn, entry)
  return entry.answer
}

/**
 * The CPUs and memory of the Docker host: the review refuses a CPU limit above the CPU count, as Docker would
 * (engine/apply.ts), and warns of memory limits above the memory; the resource sliders stop at them
 * (`system.host`), and the System page shows them. Null while Docker cannot be asked (dockerInfo), or leaves either
 * number out.
 */
export async function hostResources(app: App): Promise<HostResources | null> {
  const info = await dockerInfo(app)
  const cpus = Number(info?.NCPU)
  const memoryBytes = Number(info?.MemTotal)
  return cpus > 0 && memoryBytes > 0 ? { cpus, memoryBytes } : null
}

/** Which container limits the server's kernel has, as `docker info` says. */
export interface HostLimits {
  /** The memory limit and reservation: off on a Raspberry Pi OS whose memory cgroup is not turned on, say. */
  memory: boolean
  /** The limit of memory and swap together, which needs swap accounting. */
  swap: boolean
  pids: boolean
}

/**
 * The limits Docker can apply here. It does not refuse one the kernel lacks: it creates the container without it, with
 * a warning in the answer. So the review says it (engine/apply.ts), and the drift check does not offer a redeploy for
 * it (engine/drift.ts). Only a plain "no" counts as one: a Docker that leaves a flag out says nothing. Null while
 * Docker cannot be asked.
 */
export async function hostLimits(app: App): Promise<HostLimits | null> {
  const info = await dockerInfo(app)
  if (!info) return null
  return {
    memory: info.MemoryLimit !== false,
    swap: info.SwapLimit !== false,
    pids: info.PidsLimit !== false,
  }
}

/**
 * The server's graphics cards (docker/gpu-cards.ts) and what Docker says about GPUs (gpuWarnings in
 * packages/shared/src/gpus.ts): the review warns when a service asks for one the server does not seem to have, and
 * the GPUs field of the Advanced tab offers what is there (`system.gpus`). Null while Docker cannot be asked.
 */
export async function hostGpus(app: App): Promise<HostGpus | null> {
  const [info, cards] = await Promise.all([dockerInfo(app), gpuCards(app)])
  if (!info) return null
  // from API 1.50 on, no list means Docker found no device; before, that it cannot say
  const lists = compareApiVersions(app.docker.conn?.apiVersion ?? '0', CDI_LIST_API) >= 0
  return {
    runtimes: Object.keys(info.Runtimes ?? {}),
    cdiDevices:
      lists || info.DiscoveredDevices
        ? // only CDI devices are listed today; one of another source is not a name a CDI request takes
          (info.DiscoveredDevices ?? []).flatMap((d) => (d.ID && (d.Source ?? 'cdi') === 'cdi' ? [d.ID] : []))
        : null,
    cards,
  }
}

/**
 * What to fix when Docker refuses a container for its GPUs, to add to the error; null for any other error. Space
 * station sends device requests only for GPUs, so an error about one is always about them. `cards`: the server's, as
 * far as they are known (knownGpuCards).
 */
export function gpuHint(message: string, cards: readonly GpuCard[] | null = null): string | null {
  // the named devices are not in the server's CDI specs
  if (/CDI device injection failed/i.test(message))
    return "Docker has no CDI device of that name on this server: choose the GPUs `docker info` lists on the service's Advanced tab"
  // CDI is off, as it is by default up to Engine 28.1: the toolkit may well be there
  if (/no CDI device driver registered/i.test(message))
    return "CDI is off in this server's Docker, which gives its GPUs through it: turn CDI on (see GPUs in docs/server-setup.md)"
  if (/could not select device driver "cdi"/i.test(message))
    return "CDI is off in this server's Docker: name the GPU by its number or UUID on the service's Advanced tab, or turn CDI on (see GPUs in docs/server-setup.md)"
  // from Engine 29.3 on, one that found no NVIDIA toolkit as it started asks AMD's driver, which looks for a vendor in
  // the CDI files. This one is about a file of NVIDIA's: the toolkit wrote it, most likely after Docker started, and its
  // names work without a restart. On a server whose cards are all others, the file is left from a card that is gone
  const othersOnly = !!cards?.length && cards.every((c) => c.vendor !== 'nvidia')
  if (/AMD CDI spec not found/i.test(message) && !othersOnly)
    return "Docker did not find the NVIDIA Container Toolkit when it started: restart Docker, or choose the GPU by its CDI name (nvidia.com/gpu=all) on the service's Advanced tab. If neither helps, install the toolkit again (see GPUs in docs/server-setup.md)"
  // no driver for the request, or no CDI file of a vendor AMD's driver knows: the toolkit is missing, or was installed
  // after Docker started
  if (/could not select device driver|failed to discover GPU vendor|AMD CDI spec not found/i.test(message)) {
    const { why, fix } = noGpuReason(cards)
    return `${why}. ${fix} (see GPUs in docs/server-setup.md), or set GPUs to None on the service's Advanced tab`
  }
  return null
}
