import type { App } from '#/app.ts'
import { CALL_TIMEOUT_MS } from '#/docker/client.ts'
import { instanceFilter, LABEL } from '#/docker/labels.ts'
import { Semaphore } from '#/engine/locks.ts'

/** One stats reading of a service: the sum over its running containers (two while a start-first deploy overlaps). */
export interface Sample {
  t: number
  /** Percent of one CPU core (200 = two full cores), like `docker stats`. */
  cpu: number
  mem: number
  memLimit: number
  /** Bytes per second since the previous sample. */
  rx: number
  tx: number
}

export interface DockerStats {
  read?: string
  cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number }
  precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number }
  memory_stats?: { usage?: number; limit?: number; stats?: Record<string, number> }
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>
}

export interface Counters {
  containerId: string
  t: number
  rx: number
  tx: number
}

interface MinuteBucket {
  minute: number
  cpu: number
  mem: number
  n: number
  memLimit: number
  rx: number
  tx: number
}

/**
 * How often every running service container is read. `stats({ stream: false })` waits for Docker's next readings,
 * 1–2 s per container: with 8 at a time, 20 services take about 5–6 s of the 10 (measured on Engine 29; a tick that
 * overruns skips the next one). The last hour in memory is 360 samples per service; storage stays one row per
 * service and minute.
 */
export const INTERVAL_MS = 10_000
export const RECENT_MS = 60 * 60_000
/**
 * A service whose newest sample was recorded longer ago than this has no running container. One missed tick is
 * tolerated, even when the next one runs long: a tick records its samples only once all its stats calls are back.
 */
export const STALE_MS = 3 * INTERVAL_MS
/**
 * The traffic between two samples of a container is stored in full up to this gap, which a skipped tick (one that
 * overran) stays within. The bytes of a longer gap, after Docker was unreachable say, would all land in one minute and
 * draw a spike: only this long a share of them is stored.
 */
const MAX_GAP_MS = 3 * INTERVAL_MS
export const KEEP_DAYS = 7
/** Samples a minute holds when every tick lands. */
export const PER_MINUTE = 60_000 / INTERVAL_MS

/** Bytes a service received and sent between two samples. */
export interface Traffic {
  rx: number
  tx: number
}

export function statsToSample(
  s: DockerStats,
  t: number,
  prev: Counters | undefined,
  containerId: string,
): { sample: Sample; counters: Counters; bytes: Traffic } {
  const cpuDelta = (s.cpu_stats?.cpu_usage?.total_usage ?? 0) - (s.precpu_stats?.cpu_usage?.total_usage ?? 0)
  const sysDelta = (s.cpu_stats?.system_cpu_usage ?? 0) - (s.precpu_stats?.system_cpu_usage ?? 0)
  const cpus = s.cpu_stats?.online_cpus || 1
  const cpu = sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0
  // like the docker CLI: page cache that the kernel can drop does not count as used memory
  const st = s.memory_stats?.stats ?? {}
  const cache = st.inactive_file ?? st.total_inactive_file ?? 0
  const mem = Math.max(0, (s.memory_stats?.usage ?? 0) - cache)
  let rxTotal = 0
  let txTotal = 0
  for (const n of Object.values(s.networks ?? {})) {
    rxTotal += n.rx_bytes ?? 0
    txTotal += n.tx_bytes ?? 0
  }
  let rx = 0
  let tx = 0
  const bytes = { rx: 0, tx: 0 }
  // counters restart with every new container
  if (prev && prev.containerId === containerId && t > prev.t) {
    const rxDelta = Math.max(0, rxTotal - prev.rx)
    const txDelta = Math.max(0, txTotal - prev.tx)
    rx = rxDelta / ((t - prev.t) / 1000)
    tx = txDelta / ((t - prev.t) / 1000)
    const share = Math.min(1, MAX_GAP_MS / (t - prev.t))
    bytes.rx = rxDelta * share
    bytes.tx = txDelta * share
  }
  return {
    sample: { t, cpu: Math.round(cpu * 100) / 100, mem, memLimit: s.memory_stats?.limit ?? 0, rx, tx },
    counters: { containerId, t, rx: rxTotal, tx: txTotal },
    bytes,
  }
}

/**
 * One point per service and tick. While a start-first deploy runs the old and the new container side by side, the
 * service uses what both use: CPU, memory and traffic add up.
 */
export function combineSamples(samples: [Sample, ...Sample[]]): Sample {
  return samples.reduce((a, s) => ({
    t: Math.max(a.t, s.t),
    cpu: Math.round((a.cpu + s.cpu) * 100) / 100,
    mem: a.mem + s.mem,
    memLimit: Math.max(a.memLimit, s.memLimit),
    rx: a.rx + s.rx,
    tx: a.tx + s.tx,
  }))
}

/**
 * Reads `docker stats` of every running service container every 10 s. Keeps the last hour in memory for live charts
 * and stores one-minute averages for a week. Docker's calls have a deadline (CALL_TIMEOUT_MS): a tick waits for all of
 * them and the next one for the tick, so one that is never answered would end the metrics of every service.
 */
export class MetricsSampler {
  readonly #app: App
  readonly #recent = new Map<string, Sample[]>()
  /** Network counters by container id: each container's counters start at zero. */
  readonly #counters = new Map<string, Counters>()
  readonly #buckets = new Map<string, MinuteBucket>()
  /** When each service's newest sample was recorded (at the end of its tick), for current(). */
  readonly #recordedAt = new Map<string, number>()
  #timer: NodeJS.Timeout | undefined
  #running = false
  #lastPrune = 0

  constructor(app: App) {
    this.#app = app
  }

  start(): void {
    this.#timer = setInterval(() => void this.tick(), INTERVAL_MS)
    this.#timer.unref()
    void this.tick()
  }

  stop(): void {
    clearInterval(this.#timer)
    this.#flush(Number.POSITIVE_INFINITY)
  }

  /** The last hour. A service that stopped gets no new samples, so its buffer is never trimmed by #record. */
  recent(serviceId: string): Sample[] {
    const cut = Date.now() - RECENT_MS
    return (this.#recent.get(serviceId) ?? []).filter((s) => s.t >= cut)
  }

  /** The newest sample while the service runs; null once it stopped (or the panel cannot read its stats). */
  current(serviceId: string): Sample | null {
    const last = this.#recent.get(serviceId)?.at(-1)
    const at = this.#recordedAt.get(serviceId) ?? 0
    return last && Date.now() - at <= STALE_MS ? last : null
  }

  async tick(): Promise<void> {
    const conn = this.#app.docker.conn
    if (!conn || this.#running) return
    this.#running = true
    try {
      const filters = instanceFilter(this.#app.instanceId)
      const list = await conn.docker.listContainers({
        filters: { ...filters, status: ['running'], label: [...filters.label, `${LABEL.role}=service`] },
        abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      })
      const sem = new Semaphore(8)
      const byService = new Map<string, [Sample, ...Sample[]]>()
      const traffic = new Map<string, Traffic>()
      await Promise.all(
        list.map((c) =>
          sem.run(async () => {
            const serviceId = c.Labels?.[LABEL.serviceId]
            if (!serviceId) return
            try {
              // @types/dockerode leaves out abortSignal, which dockerode passes on to the request
              const stats = (await conn.docker.getContainer(c.Id).stats({
                stream: false,
                abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS),
              } as { stream: false })) as DockerStats
              const { sample, counters, bytes } = statsToSample(
                stats,
                Date.now(),
                this.#counters.get(c.Id),
                c.Id,
              )
              this.#counters.set(c.Id, counters)
              const samples = byService.get(serviceId)
              if (samples) samples.push(sample)
              else byService.set(serviceId, [sample])
              const sum = traffic.get(serviceId) ?? { rx: 0, tx: 0 }
              traffic.set(serviceId, { rx: sum.rx + bytes.rx, tx: sum.tx + bytes.tx })
            } catch {
              // the container stopped between list and stats, or Docker did not answer in time
            }
          }),
        ),
      )
      const running = new Set(list.map((c) => c.Id))
      for (const id of [...this.#counters.keys()]) if (!running.has(id)) this.#counters.delete(id)
      for (const [serviceId, samples] of byService)
        this.#record(serviceId, combineSamples(samples), traffic.get(serviceId) ?? { rx: 0, tx: 0 })
      // a service that stopped over an hour ago has nothing left to show
      const cut = Date.now() - RECENT_MS
      for (const [serviceId, recent] of this.#recent)
        if ((recent.at(-1)?.t ?? 0) < cut) {
          this.#recent.delete(serviceId)
          this.#recordedAt.delete(serviceId)
        }
      this.#flush(Math.floor(Date.now() / 60_000))
      if (Date.now() - this.#lastPrune > 3_600_000) {
        this.#lastPrune = Date.now()
        // metrics_1m has no foreign key: this is also what removes the rows of deleted services
        this.#app.db.run(
          'DELETE FROM metrics_1m WHERE minute < :cut OR service_id NOT IN (SELECT id FROM services)',
          {
            cut: Math.floor(Date.now() / 60_000) - KEEP_DAYS * 1440,
          },
        )
      }
    } catch (err) {
      this.#app.log.debug({ err }, 'metrics sampling failed')
    } finally {
      this.#running = false
    }
  }

  #record(serviceId: string, sample: Sample, bytes: Traffic): void {
    const { t } = sample
    const recent = this.#recent.get(serviceId) ?? []
    recent.push(sample)
    while (recent.length && (recent[0] as Sample).t < t - RECENT_MS) recent.shift()
    this.#recent.set(serviceId, recent)
    this.#recordedAt.set(serviceId, Date.now())

    const minute = Math.floor(t / 60_000)
    let b = this.#buckets.get(serviceId)
    if (b && b.minute !== minute) {
      this.#write(serviceId, b)
      b = undefined
    }
    b ??= { minute, cpu: 0, mem: 0, n: 0, memLimit: 0, rx: 0, tx: 0 }
    b.cpu += sample.cpu
    b.mem += sample.mem
    b.n++
    b.memLimit = sample.memLimit
    // the bytes moved since the previous sample (a skipped tick's too), so the minute's total is the sum
    b.rx += bytes.rx
    b.tx += bytes.tx
    this.#buckets.set(serviceId, b)
  }

  /** Writes buckets of minutes before `beforeMinute`. */
  #flush(beforeMinute: number): void {
    for (const [serviceId, b] of this.#buckets)
      if (b.minute < beforeMinute) {
        this.#write(serviceId, b)
        this.#buckets.delete(serviceId)
      }
  }

  /**
   * Adds the minute to what is stored of it: a panel restart within a minute (stop() stores the part before it) leaves
   * a row that the new process's samples of that minute add to. The row keeps no sample count: its samples count as
   * the minute's ticks that this process did not take.
   */
  #write(serviceId: string, b: MinuteBucket): void {
    if (b.n === 0) return
    try {
      this.#app.db.run(
        `INSERT INTO metrics_1m (service_id, minute, cpu_pct, mem_bytes, mem_limit, net_rx, net_tx)
         VALUES (:s, :m, :cpu, :mem, :lim, :rx, :tx)
         ON CONFLICT (service_id, minute) DO UPDATE SET
           cpu_pct = (cpu_pct * :stored + excluded.cpu_pct * :n) / (:stored + :n),
           mem_bytes = CAST(ROUND((mem_bytes * :stored + excluded.mem_bytes * :n) / (:stored + :n)) AS INTEGER),
           mem_limit = excluded.mem_limit, net_rx = net_rx + excluded.net_rx, net_tx = net_tx + excluded.net_tx`,
        {
          s: serviceId,
          m: b.minute,
          cpu: b.cpu / b.n,
          mem: Math.round(b.mem / b.n),
          lim: b.memLimit,
          rx: Math.round(b.rx),
          tx: Math.round(b.tx),
          n: b.n,
          stored: Math.max(1, PER_MINUTE - b.n),
        },
      )
    } catch (err) {
      // the database is closing, say
      this.#app.log.debug({ err }, 'storing metrics failed')
    }
  }
}
