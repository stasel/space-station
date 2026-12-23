import { StringDecoder } from 'node:string_decoder'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { CALL_TIMEOUT_MS } from '#/docker/client.ts'
import { instanceFilter, LABEL } from '#/docker/labels.ts'
import {
  type Counters,
  combineSamples,
  type DockerStats,
  type Sample,
  statsToSample,
} from '#/metrics/sampler.ts'

/**
 * Live metrics, for the Metrics tab's last 10 minutes: Docker's stats stream of each running container of a service,
 * which Docker sends once a second (the daemon reads every streamed container at that interval), made into a point
 * every 2 seconds: 300 points over the 10 minutes. The sampler's one call per container every 10 s is what the other
 * ranges and the Resources page need; streaming every container all the time would have Docker read them every second
 * for nobody. So a service is streamed only while a browser watches it (`metrics.live`), with one set of streams for
 * every viewer, and for a minute after the last one leaves, so a look at another range and back keeps the points
 * already made. Only reads: no Docker object is changed.
 */

/** What a watch keeps: the live range of the Metrics tab. */
export const LIVE_MS = 10 * 60_000
/** How long the streams outlive the last viewer. */
export const LINGER_MS = 60_000
/** How often the service's running containers are listed again: a deploy or a start brings new ones. */
export const LIST_MS = 5_000
/**
 * How often a point is made of the readings of the service's containers: every 2 s, the average of the two readings
 * Docker sent of each container in that time. Over LIVE_MS, 300 points.
 */
export const TICK_MS = 2_000
/** A reading older than this no longer counts: its container stopped, or its stream stalled. */
const FRESH_MS = 2 * TICK_MS

/** One container's stream: its network counters at the last reading, and its readings for the next point. */
interface Stream {
  ac: AbortController
  counters?: Counters
  /** The readings since the last point. */
  pending: Sample[]
  /** Its readings averaged in the last point: a point without a reading of it counts it so again (FRESH_MS). */
  latest?: Sample
}

class Watch {
  readonly listeners = new Set<(s: Sample) => void>()
  /** The points of the last LIVE_MS, oldest first. */
  readonly samples: Sample[] = []
  /** By container id. */
  readonly streams = new Map<string, Stream>()
  listing = false
  ended = false
  tick: NodeJS.Timeout | undefined
  list: NodeJS.Timeout | undefined
  linger: NodeJS.Timeout | undefined
}

export class LiveMetrics {
  readonly #app: App
  readonly #watches = new Map<string, Watch>()

  constructor(app: App) {
    this.#app = app
  }

  /**
   * Streams the service, or joins its streams, and calls `fn` with each new point. Returns the points of the last
   * 10 minutes made so far, and `off`, which the caller calls once it stops watching.
   */
  watch(serviceId: string, fn: (s: Sample) => void): { samples: Sample[]; off: () => void } {
    let w = this.#watches.get(serviceId)
    if (!w) {
      w = new Watch()
      this.#watches.set(serviceId, w)
      this.#start(serviceId, w)
    }
    clearTimeout(w.linger)
    w.linger = undefined
    w.listeners.add(fn)
    const watch = w
    let left = false
    return {
      samples: [...w.samples],
      off: () => {
        if (left) return
        left = true
        watch.listeners.delete(fn)
        if (watch.listeners.size > 0 || watch.ended) return
        watch.linger = setTimeout(() => this.#end(serviceId, watch), LINGER_MS)
        watch.linger.unref()
      },
    }
  }

  /** The services streamed now, viewers or not (tests). */
  watched(): string[] {
    return [...this.#watches.keys()]
  }

  /** Ends every stream: the server stops. */
  stop(): void {
    for (const [serviceId, w] of this.#watches) this.#end(serviceId, w)
  }

  #start(serviceId: string, w: Watch): void {
    w.tick = setInterval(() => this.#point(w), TICK_MS)
    w.tick.unref()
    w.list = setInterval(() => void this.#list(serviceId, w), LIST_MS)
    w.list.unref()
    void this.#list(serviceId, w)
  }

  #end(serviceId: string, w: Watch): void {
    w.ended = true
    clearInterval(w.tick)
    clearInterval(w.list)
    clearTimeout(w.linger)
    for (const s of w.streams.values()) s.ac.abort()
    w.streams.clear()
    if (this.#watches.get(serviceId) === w) this.#watches.delete(serviceId)
  }

  /** Opens a stream for each running container of the service that has none, and ends those of the others. */
  async #list(serviceId: string, w: Watch): Promise<void> {
    const conn = this.#app.docker.conn
    if (!conn || w.listing || w.ended) return
    w.listing = true
    try {
      const filters = instanceFilter(this.#app.instanceId)
      const list = await conn.docker.listContainers({
        filters: {
          status: ['running'],
          label: [...filters.label, `${LABEL.role}=service`, `${LABEL.serviceId}=${serviceId}`],
        },
        // the next listing waits for this one
        abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      })
      if (w.ended) return
      const running = new Set(list.map((c) => c.Id))
      for (const [id, s] of w.streams)
        if (!running.has(id)) {
          s.ac.abort()
          w.streams.delete(id)
        }
      for (const id of running) if (!w.streams.has(id)) this.#open(conn.docker, id, w)
    } catch (err) {
      this.#app.log.debug({ err }, 'live metrics: listing containers failed')
    } finally {
      w.listing = false
    }
  }

  /** Reads the container's stats stream until it ends (the container stopped) or is aborted. */
  #open(docker: Docker, containerId: string, w: Watch): void {
    const s: Stream = { ac: new AbortController(), pending: [] }
    w.streams.set(containerId, s)
    void (async () => {
      try {
        // @types/dockerode leaves out abortSignal, which dockerode passes on to the request
        const raw = (await docker
          .getContainer(containerId)
          .stats({ stream: true, abortSignal: s.ac.signal } as { stream: true })) as NodeJS.ReadableStream & {
          destroy(): void
        }
        if (s.ac.signal.aborted) {
          raw.destroy()
          return
        }
        s.ac.signal.addEventListener('abort', () => raw.destroy(), { once: true })
        const decoder = new StringDecoder('utf8')
        let rest = ''
        raw.on('data', (chunk: Buffer) => {
          // one JSON object a line
          const lines = (rest + decoder.write(chunk)).split('\n')
          rest = lines.pop() ?? ''
          for (const line of lines) if (line.trim()) this.#reading(s, containerId, line)
        })
        await new Promise<void>((resolve) => {
          raw.on('end', resolve)
          raw.on('close', resolve)
          raw.on('error', resolve)
        })
      } catch (err) {
        if (!s.ac.signal.aborted) this.#app.log.debug({ err }, 'live metrics: reading stats failed')
      } finally {
        // the next listing opens a new stream if the container still runs
        if (w.streams.get(containerId) === s) w.streams.delete(containerId)
      }
    })()
  }

  #reading(s: Stream, containerId: string, line: string): void {
    let stats: DockerStats
    try {
      stats = JSON.parse(line) as DockerStats
    } catch {
      return
    }
    const { sample, counters } = statsToSample(stats, Date.now(), s.counters, containerId)
    s.counters = counters
    // a stream's first reading has nothing to measure CPU against: Docker leaves its precpu_stats empty
    if (stats.precpu_stats?.system_cpu_usage) s.pending.push(sample)
  }

  /**
   * A point of the readings since the last one, once a container has one: each container's averaged, and while a
   * start-first deploy overlaps, the old and the new container added up, as in the sampler. A container without a
   * reading this time (its stream runs late) counts as it did in the last point.
   */
  #point(w: Watch): void {
    const now = Date.now()
    let fresh = false
    const shares = [...w.streams.values()].flatMap((s) => {
      const [first, ...rest] = s.pending
      if (first) {
        s.latest = averageSamples([first, ...rest])
        s.pending = []
        fresh = true
      }
      return s.latest && now - s.latest.t <= FRESH_MS ? [s.latest] : []
    })
    const [first, ...others] = shares
    if (!fresh || !first) return
    const point = combineSamples([first, ...others])
    w.samples.push(point)
    while (w.samples.length && (w.samples[0] as Sample).t <= point.t - LIVE_MS) w.samples.shift()
    for (const fn of w.listeners) fn(point)
  }
}

/** One container's readings as one: usage and rates averaged, timed by the newest. */
export function averageSamples(samples: [Sample, ...Sample[]]): Sample {
  const n = samples.length
  const sum = combineSamples(samples)
  return {
    t: sum.t,
    cpu: Math.round((sum.cpu / n) * 100) / 100,
    mem: Math.round(sum.mem / n),
    memLimit: sum.memLimit,
    rx: sum.rx / n,
    tx: sum.tx / n,
  }
}
