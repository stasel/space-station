/**
 * The server's own load (`app.hostMetrics`, `system.load`): CPU, memory, swap, load, temperature, and the free space of
 * the disks Space station depends on, with the warning before one is full. How it works, and why it is read this way:
 * docs/server-metrics.md.
 *
 * A container sees the server's own /proc and /sys, not numbers of its own: Docker gives it neither a memory nor a CPU
 * namespace (test/docker/server-metrics.test.ts holds that to `docker info`). So this process reads them itself, with
 * no helper container, which would be far too heavy every 10 s.
 */
import { readdir, readFile, statfs } from 'node:fs/promises'
import { cpus, freemem, loadavg, totalmem } from 'node:os'
import { join } from 'node:path'
import type { DiskHolds } from '@space-station/shared'
import type { App } from '#/app.ts'
import { sleep } from '#/engine/locks.ts'
import { INTERVAL_MS, KEEP_DAYS, PER_MINUTE, RECENT_MS, STALE_MS } from '#/metrics/sampler.ts'
import { DISK_LOW, diskKey } from '#/notify/notifier.ts'

const MB = 1024 ** 2
const GB = 1024 ** 3

/** One reading of the server, without its disks. Memory and swap in bytes. */
export interface HostSample {
  t: number
  /** Percent of the whole server, 0 to 100: every core together, unlike a service's percent of one core. */
  cpu: number
  /** The 1-minute load average. */
  load: number
  mem: number
  memTotal: number
  swap: number
  /** 0 on a server without swap. */
  swapTotal: number
  /** The hottest CPU sensor in °C; null without one, as in most virtual machines. */
  temp: number | null
}

/** A folder's disk as the kernel reports it, in bytes. */
export interface DiskReading {
  /** The data folder's disk, or the one Docker keeps images and containers on. */
  id: 'data' | 'docker'
  size: number
  /** What a program that is not root can still write (`df`'s Avail): a database in a container is seldom root. */
  free: number
}

export interface HostReading extends Omit<HostSample, 't'> {
  disks: DiskReading[]
}

/** Where the numbers come from: the server (hostReader), or a test's own (fixedHostReader). */
export interface HostReader {
  /** Whether they are a Linux server's own, or those of the computer Space station is developed on. */
  readonly linux: boolean
  read(): Promise<HostReading>
}

// ── parsing ───────────────────────────────────────────────────────────────────

/** Time all cores together spent since the server started, in ticks of any length. */
export interface CpuTimes {
  idle: number
  total: number
}

/**
 * The first line of /proc/stat. Waiting for a disk counts as idle, as in `top`. The guests' time, the last two numbers,
 * is in `user` and `nice` already.
 */
export function parseCpuTimes(stat: string): CpuTimes {
  const line = /^cpu\s+(.+)$/m.exec(stat)?.[1]
  if (!line) throw new Error('/proc/stat has no line for all cores')
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = line
    .trim()
    .split(/\s+/)
    .map(Number)
  return { idle: idle + iowait, total: user + nice + system + idle + iowait + irq + softirq + steal }
}

/**
 * Percent of the whole server between two readings, held between 0 and 100: the kernel can take back some of the time it
 * called waiting for a disk, which would read as more than 100.
 */
export function cpuPercent(before: CpuTimes, after: CpuTimes): number {
  const total = after.total - before.total
  if (total <= 0) return 0
  const busy = 1 - (after.idle - before.idle) / total
  return Math.round(Math.min(1, Math.max(0, busy)) * 10_000) / 100
}

/**
 * /proc/meminfo. Used memory is what a program could not get: the kernel's estimate of what is available counts the
 * cache it can drop, so a server that has read many files does not look full.
 */
export function parseMemory(meminfo: string): Pick<HostSample, 'mem' | 'memTotal' | 'swap' | 'swapTotal'> {
  const bytes = (name: string): number => {
    const kb = new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(meminfo)?.[1]
    if (kb === undefined) throw new Error(`/proc/meminfo has no ${name}`)
    return Number(kb) * 1024
  }
  const memTotal = bytes('MemTotal')
  const swapTotal = bytes('SwapTotal')
  return {
    mem: Math.max(0, memTotal - bytes('MemAvailable')),
    memTotal,
    swap: Math.max(0, swapTotal - bytes('SwapFree')),
    swapTotal,
  }
}

/** The 1-minute load average, the first number of /proc/loadavg. */
export function parseLoad(text: string): number {
  const load = Number.parseFloat(text)
  if (!Number.isFinite(load)) throw new Error('/proc/loadavg has no load average')
  return load
}

/** A temperature input of /sys, as it is there: its chip or thermal zone, its label, and thousandths of a degree. */
export interface Sensor {
  chip: string
  label: string | null
  value: string
}

/**
 * The drivers and thermal zones that measure the CPU: Intel's cores and package, AMD's and VIA's chips, and the zones
 * of a Raspberry Pi and other ARM boards, which are named after the part of the chip (`cpu-thermal`, or `CPU-therm` and
 * `BCPU-therm` on an NVIDIA Jetson). Not a board's own sensors
 * (acpitz, nct6775), which can be anywhere on it, and not a disk's or a network card's.
 */
const CPU_CHIP =
  /^(coretemp|x86_pkg_temp|k8temp|k10temp|zenpower|via_cputemp)$|^([bm]?cpu[a-z0-9]*|(soc|bigcore|littlecore)\d*)([-_]|$)/i

export const isCpuChip = (name: string): boolean => CPU_CHIP.test(name)

/**
 * The hottest CPU sensor in °C, to a tenth; null without one. AMD's Tctl steers the fan, and some chips add up to 27
 * degrees to it: it counts only where the chip does not give the real one, Tdie, too. A sensor that is not connected
 * or not ready reads as 0, below it, or far above what a CPU survives.
 */
export function hottestCpu(sensors: readonly Sensor[]): number | null {
  const dies = new Set(sensors.filter((s) => s.label === 'Tdie').map((s) => s.chip))
  const degrees = sensors
    .filter((s) => isCpuChip(s.chip) && !(s.label === 'Tctl' && dies.has(s.chip)))
    .map((s) => (s.value.trim() === '' ? Number.NaN : Number(s.value) / 1000))
    .filter((c) => c > 0 && c < 150)
  return degrees.length ? Math.round(Math.max(...degrees) * 10) / 10 : null
}

// ── disks ─────────────────────────────────────────────────────────────────────

/** Nearly full: less free than this, or than this share of the disk, whichever is smaller. A first guess. */
export const LOW_BYTES = 10 * GB
export const LOW_SHARE = 0.1
/** Fine again above this many times the limit: a value that moves around one limit would be told at every turn. */
export const ROOM_AGAIN = 1.5
/**
 * Two folders on one disk give the same size, and the same free space unless something wrote between the two reads:
 * up to this much is that, and no second disk.
 */
export const SAME_DISK_SLACK = 64 * MB

/** `was`: whether it was nearly full until now. */
export function isNearlyFull(disk: { size: number; free: number }, was: boolean): boolean {
  const limit = Math.min(LOW_BYTES, disk.size * LOW_SHARE)
  return was ? disk.free <= limit * ROOM_AGAIN : disk.free < limit
}

export interface ServerDisk {
  holds: DiskHolds
  size: number
  free: number
  nearlyFull: boolean
}

/** The server's disks: one when both folders are on it. `wasLow` says of each whether it was nearly full until now. */
export function serverDisks(
  readings: readonly DiskReading[],
  wasLow: (holds: DiskHolds) => boolean,
): ServerDisk[] {
  const data = readings.find((d) => d.id === 'data')
  const docker = readings.find((d) => d.id === 'docker')
  const one =
    data && docker && data.size === docker.size && Math.abs(data.free - docker.free) <= SAME_DISK_SLACK
  const disks: { holds: DiskHolds; size: number; free: number }[] = one
    ? [{ holds: 'both', size: data.size, free: Math.min(data.free, docker.free) }]
    : [data, docker].flatMap((d) => (d ? [{ holds: d.id, size: d.size, free: d.free }] : []))
  return disks.map((d) => ({ ...d, nearlyFull: isNearlyFull(d, wasLow(d.holds)) }))
}

/** The disk a folder is on; none when the kernel does not say, or knows no size (some network and test mounts). */
async function readDisk(id: DiskReading['id'], folder: string): Promise<DiskReading[]> {
  try {
    const s = await statfs(folder)
    // the blocks are counted in fragments, which most file systems, but not all, make as large as a block
    const unit = s.frsize || s.bsize
    return s.blocks > 0 ? [{ id, size: s.blocks * unit, free: s.bavail * unit }] : []
  } catch {
    return []
  }
}

// ── reading ───────────────────────────────────────────────────────────────────

/** CPU use is the difference of two readings: the first one waits this long for its second. */
const FIRST_CPU_MS = 1_000

/** Percent of the server since the last call; the first call takes FIRST_CPU_MS. */
function cpuMeter(times: () => CpuTimes | Promise<CpuTimes>): () => Promise<number> {
  let last: CpuTimes | undefined
  return async () => {
    if (!last) {
      last = await times()
      await sleep(FIRST_CPU_MS)
    }
    const now = await times()
    const percent = cpuPercent(last, now)
    last = now
    return percent
  }
}

const text = (path: string): Promise<string> => readFile(path, 'utf8')
/** A file or a folder of /sys that may not be there, or that its driver refuses to read just now. */
const orNone = <T>(p: Promise<T>, none: T): Promise<T> => p.catch(() => none)

/**
 * The CPU's sensors, from the hardware monitors and the thermal zones: a Raspberry Pi has both, some boards only the
 * zones. Only the CPU's are read, which can matter: reading a disk's would wake it up.
 */
export async function readCpuSensors(sys: string): Promise<Sensor[]> {
  const hwmon = join(sys, 'class/hwmon')
  const thermal = join(sys, 'class/thermal')
  const [monitors, zones] = await Promise.all([
    orNone(readdir(hwmon), []),
    orNone(readdir(thermal), []).then((names) => names.filter((n) => n.startsWith('thermal_zone'))),
  ])
  const found = await Promise.all([
    ...monitors.map(async (m): Promise<Sensor[]> => {
      const chip = (await orNone(text(join(hwmon, m, 'name')), '')).trim()
      if (!isCpuChip(chip)) return []
      const inputs = (await orNone(readdir(join(hwmon, m)), [])).filter((f) => /^temp\d+_input$/.test(f))
      return Promise.all(
        inputs.map(async (f) => ({
          chip,
          label: (await orNone(text(join(hwmon, m, f.replace('_input', '_label'))), '')).trim() || null,
          value: await orNone(text(join(hwmon, m, f)), ''),
        })),
      )
    }),
    ...zones.map(async (z): Promise<Sensor[]> => {
      const chip = (await orNone(text(join(thermal, z, 'type')), '')).trim()
      if (!isCpuChip(chip)) return []
      return [{ chip, label: null, value: await orNone(text(join(thermal, z, 'temp')), '') }]
    }),
  ])
  return found.flat()
}

/**
 * A Linux server's own numbers. `/` in Space station's container is on Docker's disk: its overlay reports the disk
 * below it. The folders are others in the tests.
 */
export function linuxHostReader(
  dataDir: string,
  { proc = '/proc', sys = '/sys', root = '/' } = {},
): HostReader {
  const cpu = cpuMeter(async () => parseCpuTimes(await text(join(proc, 'stat'))))
  return {
    linux: true,
    async read() {
      const percent = await cpu()
      const [meminfo, load, sensors, data, docker] = await Promise.all([
        text(join(proc, 'meminfo')),
        text(join(proc, 'loadavg')),
        readCpuSensors(sys),
        // the two right after each other: they are compared (SAME_DISK_SLACK)
        readDisk('data', dataDir),
        readDisk('docker', root),
      ])
      return {
        cpu: percent,
        load: parseLoad(load),
        ...parseMemory(meminfo),
        temp: hottestCpu(sensors),
        disks: [...data, ...docker],
      }
    },
  }
}

/**
 * Development on a Mac: the Mac's own numbers, not those of the virtual machine Docker Desktop runs in, which this
 * process cannot see. Without a temperature, swap or Docker's disk, which node:os and the file system do not give.
 */
export function computerReader(dataDir: string): HostReader {
  const cpu = cpuMeter(() => {
    const all = cpus().map((c) => c.times)
    const sum = (of: (t: (typeof all)[number]) => number) => all.reduce((a, t) => a + of(t), 0)
    return { idle: sum((t) => t.idle), total: sum((t) => t.user + t.nice + t.sys + t.idle + t.irq) }
  })
  return {
    linux: false,
    async read() {
      const memTotal = totalmem()
      return {
        cpu: await cpu(),
        load: loadavg()[0] ?? 0,
        mem: memTotal - freemem(),
        memTotal,
        swap: 0,
        swapTotal: 0,
        temp: null,
        disks: await readDisk('data', dataDir),
      }
    },
  }
}

export const hostReader = (dataDir: string): HostReader =>
  process.platform === 'linux' ? linuxHostReader(dataDir) : computerReader(dataDir)

/** The same numbers every time, for test, e2e and smoke starts: nothing there depends on the machine they run on. */
export const fixedHostReader = (over: Partial<HostReading> = {}): HostReader => ({
  linux: true,
  read: async () => ({
    cpu: 12.5,
    load: 0.42,
    mem: 6 * GB,
    memTotal: 16 * GB,
    swap: 0,
    swapTotal: 0,
    temp: 48.5,
    disks: [
      { id: 'data', size: 500 * GB, free: 320 * GB },
      { id: 'docker', size: 100 * GB, free: 60 * GB },
    ],
    ...over,
  }),
})

// ── sampling ──────────────────────────────────────────────────────────────────

/** The samples of a minute that is not over: sums, and what the newest one read of what is not averaged. */
interface MinuteBucket {
  minute: number
  n: number
  cpu: number
  load: number
  mem: number
  swap: number
  temp: number
  /** Samples with a temperature. */
  temps: number
  last: HostReading
}

/**
 * Reads the server every 10 s, on the services' rhythm (metrics/sampler.ts): the last hour in memory, one-minute
 * averages for a week. Every reading also says which disks are nearly full, and tells the notifier.
 *
 * A disk that never answers (a network mount that is down) ends the samples and nothing else: the next tick waits for
 * the one before, rather than give the few threads Node reads files with to the same disk one after the other.
 */
export class HostSampler {
  readonly #app: App
  readonly #reader: HostReader
  readonly #recent: HostSample[] = []
  #disks: ServerDisk[] = []
  #bucket: MinuteBucket | undefined
  /** When the newest reading was recorded. */
  #recordedAt = 0
  #timer: NodeJS.Timeout | undefined
  #running = false
  #stopped = false
  #lastPrune = 0

  constructor(app: App, reader: HostReader) {
    this.#app = app
    this.#reader = reader
  }

  /** Whether the numbers are a Linux server's own (HostReader.linux). */
  get linux(): boolean {
    return this.#reader.linux
  }

  start(): void {
    this.#timer = setInterval(() => void this.tick(), INTERVAL_MS)
    this.#timer.unref()
    void this.tick()
  }

  stop(): void {
    this.#stopped = true
    clearInterval(this.#timer)
    this.#flush(Number.POSITIVE_INFINITY)
  }

  /** The samples of the last hour. */
  recent(): HostSample[] {
    const cut = Date.now() - RECENT_MS
    return this.#recent.filter((s) => s.t >= cut)
  }

  /** The newest sample; null while there is none, or none lately. */
  current(): HostSample | null {
    return this.#fresh() ? (this.#recent.at(-1) ?? null) : null
  }

  /** The disks as last read; none while they were not read lately. */
  disks(): ServerDisk[] {
    return this.#fresh() ? this.#disks : []
  }

  #fresh(): boolean {
    return Date.now() - this.#recordedAt <= STALE_MS
  }

  async tick(): Promise<void> {
    if (this.#running || this.#stopped) return
    this.#running = true
    try {
      const reading = await this.#reader.read()
      if (this.#stopped) return
      this.#record(reading)
      this.#flush(Math.floor(Date.now() / 60_000))
      // what was told last is the memory of the two limits, so it survives a restart, and the page and the message
      // never disagree
      this.#disks = serverDisks(
        reading.disks,
        (holds) => this.#app.notify.told(diskKey(holds))?.state === DISK_LOW,
      )
      this.#app.notify.disksChecked(this.#disks)
      if (Math.abs(Date.now() - this.#lastPrune) > 3_600_000) {
        this.#lastPrune = Date.now()
        this.#app.db.run('DELETE FROM host_metrics_1m WHERE minute < :cut', {
          cut: Math.floor(Date.now() / 60_000) - KEEP_DAYS * 1440,
        })
      }
    } catch (err) {
      this.#app.log.debug({ err }, "sampling the server's load failed")
    } finally {
      this.#running = false
    }
  }

  #record(r: HostReading): void {
    const t = Date.now()
    const { disks: _disks, ...sample } = r
    // a clock set back: the samples of the time that comes again go, or the chart would run backwards
    while ((this.#recent.at(-1)?.t ?? 0) >= t) this.#recent.pop()
    this.#recent.push({ t, ...sample })
    while (this.#recent.length && (this.#recent[0] as HostSample).t < t - RECENT_MS) this.#recent.shift()
    this.#recordedAt = t

    const minute = Math.floor(t / 60_000)
    if (this.#bucket && this.#bucket.minute !== minute) this.#flush(Number.POSITIVE_INFINITY)
    this.#bucket ??= { minute, n: 0, cpu: 0, load: 0, mem: 0, swap: 0, temp: 0, temps: 0, last: r }
    const b = this.#bucket
    b.n++
    b.cpu += r.cpu
    b.load += r.load
    b.mem += r.mem
    b.swap += r.swap
    if (r.temp !== null) {
      b.temp += r.temp
      b.temps++
    }
    b.last = r
  }

  /** Stores the minute in the making once it is over (`beforeMinute`). */
  #flush(beforeMinute: number): void {
    const b = this.#bucket
    if (!b || b.minute >= beforeMinute) return
    this.#bucket = undefined
    this.#write(b)
  }

  /**
   * Adds the minute to what is stored of it, as the services' sampler does: a restart within a minute leaves a row, whose
   * samples count as the minute's ticks that this process did not take.
   */
  #write(b: MinuteBucket): void {
    const disk = (id: DiskReading['id']) => b.last.disks.find((d) => d.id === id)
    try {
      this.#app.db.run(
        `INSERT INTO host_metrics_1m (minute, cpu_pct, load_avg, mem_bytes, mem_total, swap_bytes, swap_total, temp_c,
                                      data_size, data_free, docker_size, docker_free)
         VALUES (:minute, :cpu, :load, :mem, :memTotal, :swap, :swapTotal, :temp,
                 :dataSize, :dataFree, :dockerSize, :dockerFree)
         ON CONFLICT (minute) DO UPDATE SET
           cpu_pct = (cpu_pct * :stored + excluded.cpu_pct * :n) / (:stored + :n),
           load_avg = (load_avg * :stored + excluded.load_avg * :n) / (:stored + :n),
           mem_bytes = CAST(ROUND((mem_bytes * :stored + excluded.mem_bytes * :n) / (:stored + :n)) AS INTEGER),
           mem_total = excluded.mem_total,
           swap_bytes = CAST(ROUND((swap_bytes * :stored + excluded.swap_bytes * :n) / (:stored + :n)) AS INTEGER),
           swap_total = excluded.swap_total,
           temp_c = COALESCE((temp_c * :stored + excluded.temp_c * :n) / (:stored + :n), excluded.temp_c, temp_c),
           data_size = excluded.data_size, data_free = excluded.data_free,
           docker_size = excluded.docker_size, docker_free = excluded.docker_free`,
        {
          minute: b.minute,
          cpu: b.cpu / b.n,
          load: b.load / b.n,
          mem: Math.round(b.mem / b.n),
          memTotal: b.last.memTotal,
          swap: Math.round(b.swap / b.n),
          swapTotal: b.last.swapTotal,
          temp: b.temps ? b.temp / b.temps : null,
          dataSize: disk('data')?.size ?? null,
          dataFree: disk('data')?.free ?? null,
          dockerSize: disk('docker')?.size ?? null,
          dockerFree: disk('docker')?.free ?? null,
          n: b.n,
          stored: Math.max(1, PER_MINUTE - b.n),
        },
      )
    } catch (err) {
      // the disk is full, or the database is closing
      this.#app.log.debug({ err }, "storing the server's load failed")
    }
  }
}
