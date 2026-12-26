import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DiskHolds } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { Bus } from '#/bus.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import {
  computerReader,
  cpuPercent,
  fixedHostReader,
  type HostReader,
  type HostReading,
  HostSampler,
  hostReader,
  hottestCpu,
  isCpuChip,
  isNearlyFull,
  LOW_BYTES,
  linuxHostReader,
  parseCpuTimes,
  parseLoad,
  parseMemory,
  ROOM_AGAIN,
  readCpuSensors,
  SAME_DISK_SLACK,
  serverDisks,
} from '#/metrics/host.ts'
import { INTERVAL_MS, STALE_MS } from '#/metrics/sampler.ts'
import { listInbox } from '#/notify/inbox.ts'
import { DISK_LOW, Notifier } from '#/notify/notifier.ts'
import { appRouter } from '#/trpc/router.ts'

// The server's own load (apps/server/src/metrics/host.ts): what is read of /proc and /sys, the two limits around a disk
// that is nearly full, the samples and their minutes, and what system.load answers. No Docker, no HTTP.

// the real one, unless a test gives the numbers of a disk
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  return { ...real, statfs: vi.fn(real.statfs) }
})

const KB = 1024
const MB = 1024 ** 2
const GB = 1024 ** 3
const MIN = 60_000

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
  vi.useRealTimers()
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'space-station-host-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Writes files, by their path below a new folder, which it returns. */
function tree(files: Record<string, string>): string {
  const dir = tempDir()
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

// ── /proc ─────────────────────────────────────────────────────────────────────

/** Read in a container on Docker Desktop 29.10, whose virtual machine is a Linux server without a sensor. */
const VM = {
  stat: `cpu  2814104 605 2670502 491180720 311509 0 774626 0 0 0
cpu0 267998 463 299868 48998103 32995 0 474211 0 0 0
cpu1 285584 33 261969 49111690 39980 0 154626 0 0 0
intr 1385733271 0 124 0 0
ctxt 2602177034
btime 1766313606
`,
  meminfo: `MemTotal:       16353280 kB
MemFree:         7223540 kB
MemAvailable:   14834716 kB
Buffers:          513236 kB
Cached:          7093132 kB
SwapCached:            0 kB
SwapTotal:       1048572 kB
SwapFree:        1048572 kB
`,
  loadavg: '0.17 0.41 0.77 2/342 10\n',
}

/** The examples of the kernel's own documentation (filesystems/proc), of an x86 server without swap. */
const X86 = {
  stat: 'cpu  237902850 368826709 106375398 1873517540 1135548 0 14507935 0 0 0\n',
  meminfo: `MemTotal:       32858820 kB
MemFree:        21001236 kB
MemAvailable:   27214312 kB
Buffers:          581092 kB
Cached:          5587612 kB
SwapTotal:             0 kB
SwapFree:              0 kB
`,
}

describe('/proc', () => {
  it('gives the time all cores were idle, waiting for a disk included, and all of it', () => {
    expect(parseCpuTimes(VM.stat)).toEqual({ idle: 491_180_720 + 311_509, total: 497_752_066 })
    expect(parseCpuTimes(X86.stat)).toEqual({ idle: 1_873_517_540 + 1_135_548, total: 2_602_265_980 })
  })

  it('counts a guest once, as its time is in user already, and time the host of a virtual machine took as busy', () => {
    //                                user nice sys idle iowait irq softirq steal guest guest_nice
    const t = parseCpuTimes('cpu  100 10 20 800 40 5 5 20 60 10\ncpu0 1 1 1 1 1 1 1 1 1 1\n')
    expect(t).toEqual({ idle: 840, total: 1000 })
  })

  it('says how busy the whole server was between two readings, from 0 to 100', () => {
    const at = (idle: number, total: number) => ({ idle, total })
    expect(cpuPercent(at(800, 1000), at(1550, 2000))).toBe(25)
    expect(cpuPercent(at(0, 0), at(1, 3))).toBe(66.67)
    expect(cpuPercent(at(0, 0), at(0, 10))).toBe(100)
    expect(cpuPercent(at(0, 0), at(10, 10))).toBe(0)
    // nothing passed; and the kernel took back some of the time it had called waiting for a disk
    expect(cpuPercent(at(5, 10), at(5, 10))).toBe(0)
    expect(cpuPercent(at(100, 200), at(98, 210))).toBe(100)
    expect(cpuPercent(at(100, 200), at(115, 210))).toBe(0)
  })

  it('takes the memory a program could not get as used, not the cache', () => {
    expect(parseMemory(VM.meminfo)).toEqual({
      mem: (16_353_280 - 14_834_716) * KB,
      memTotal: 16_353_280 * KB,
      swap: 0,
      swapTotal: 1_048_572 * KB,
    })
    expect(parseMemory(X86.meminfo)).toEqual({
      mem: (32_858_820 - 27_214_312) * KB,
      memTotal: 32_858_820 * KB,
      swap: 0,
      swapTotal: 0,
    })
    expect(parseMemory(VM.meminfo.replace(/(SwapFree:\s+)\d+/, '$1548572')).swap).toBe(500_000 * KB)
  })

  it('takes the first load average', () => {
    expect(parseLoad(VM.loadavg)).toBe(0.17)
  })

  it('refuses text that is not what it should be, rather than call the server idle and empty', () => {
    expect(() => parseCpuTimes('cpu0 1 2 3 4\n')).toThrow('/proc/stat')
    expect(() => parseMemory('MemTotal: 5 kB\n')).toThrow('/proc/meminfo')
    expect(() => parseLoad('')).toThrow('/proc/loadavg')
  })
})

// ── /sys ──────────────────────────────────────────────────────────────────────

const monitor = (n: number, name: string, inputs: Record<string, string>) =>
  Object.fromEntries([
    [`class/hwmon/hwmon${n}/name`, `${name}\n`],
    ...Object.entries(inputs).map(([file, text]) => [`class/hwmon/hwmon${n}/${file}`, `${text}\n`]),
  ])
const zone = (n: number, type: string, temp: string) => ({
  [`class/thermal/thermal_zone${n}/type`]: `${type}\n`,
  [`class/thermal/thermal_zone${n}/temp`]: `${temp}\n`,
})
const temperature = async (files: Record<string, string>) => hottestCpu(await readCpuSensors(tree(files)))

/** An Intel server: a board sensor and a disk that are hotter than the CPU, whose cores differ. */
const INTEL = {
  ...monitor(0, 'acpitz', { temp1_input: '27800' }),
  ...monitor(1, 'nvme', { temp1_input: '71850', temp1_label: 'Composite' }),
  ...monitor(2, 'coretemp', {
    temp1_input: '52000',
    temp1_label: 'Package id 0',
    temp1_max: '80000',
    temp1_crit: '100000',
    temp2_input: '49000',
    temp2_label: 'Core 0',
    temp3_input: '54000',
    temp3_label: 'Core 1',
  }),
  ...monitor(3, 'nct6775', { temp1_input: '88000', temp1_label: 'SYSTIN', fan1_input: '900' }),
  ...zone(0, 'acpitz', '27800'),
  ...zone(1, 'x86_pkg_temp', '53000'),
  'class/thermal/cooling_device0/type': 'Processor\n',
}

const RASPBERRY_PI = {
  ...monitor(0, 'cpu_thermal', { temp1_input: '48312', temp1_crit: '110000' }),
  ...monitor(1, 'rp1_adc', { temp1_input: '51000', in1_input: '1470' }),
  ...zone(0, 'cpu-thermal', '48312'),
}

describe('the hottest CPU sensor', () => {
  it('is the hottest core of an Intel server, not its board, its disk or a limit', async () => {
    expect(await temperature(INTEL)).toBe(54)
  })

  it("is a Raspberry Pi's one sensor, which is there as a monitor and as a zone", async () => {
    expect(await temperature(RASPBERRY_PI)).toBe(48.3)
    // some boards have the zone only
    expect(await temperature(zone(0, 'cpu-thermal', '61200'))).toBe(61.2)
    expect(
      await temperature({ ...zone(0, 'soc-thermal', '40000'), ...zone(1, 'gpu-thermal', '70000') }),
    ).toBe(40)
  })

  it('is the real temperature of an AMD chip that also gives the one its fan goes by', async () => {
    const ryzen = { temp1_input: '75250', temp1_label: 'Tctl', temp2_input: '55250', temp2_label: 'Tdie' }
    expect(await temperature(monitor(2, 'k10temp', ryzen))).toBe(55.3)
    const later = { temp1_input: '61000', temp1_label: 'Tctl', temp3_input: '58500', temp3_label: 'Tccd1' }
    expect(await temperature(monitor(2, 'k10temp', later))).toBe(61)
  })

  it('is none on a virtual machine: no folder at all, empty ones, or sensors of other things', async () => {
    expect(await temperature({ 'class/net/eth0/mtu': '1500' })).toBeNull()
    expect(await temperature({ 'class/thermal/cooling_device0/type': 'Processor\n' })).toBeNull()
    expect(await temperature(monitor(0, 'acpitz', { temp1_input: '16800' }))).toBeNull()
  })

  it('leaves out a sensor that is not ready, gives nonsense or cannot be read', async () => {
    const input = (value: string) => temperature(monitor(0, 'coretemp', { temp1_input: value }))
    for (const value of ['', '0', '-273000', '255000', 'n/a']) expect(await input(value), value).toBeNull()
    expect(await input('100000')).toBe(100)
    // a driver that refuses the read: here a folder in the file's place
    const sys = tree(monitor(0, 'coretemp', { temp2_input: '45000' }))
    mkdirSync(join(sys, 'class/hwmon/hwmon0/temp1_input'))
    expect(hottestCpu(await readCpuSensors(sys))).toBe(45)
  })

  it('reads no sensor but the CPU’s, as a disk would wake up for it', async () => {
    const sys = tree({ ...INTEL, ...monitor(4, 'drivetemp', { temp1_input: '33000' }) })
    const chips = (await readCpuSensors(sys)).map((s) => s.chip)
    expect(new Set(chips)).toEqual(new Set(['coretemp', 'x86_pkg_temp']))
    for (const name of [
      'cpu_thermal',
      'cpu0-thermal',
      'bigcore1-thermal',
      'zenpower',
      'CPU-therm',
      'BCPU-therm',
    ])
      expect(isCpuChip(name), name).toBe(true)
    for (const name of [
      '',
      'nvme',
      'iwlwifi_1',
      'gpu_thermal',
      'GPU-therm',
      'amdgpu',
      'pch_cannonlake',
      'socket_board',
    ])
      expect(isCpuChip(name), name).toBe(false)
  })
})

// ── the readers ───────────────────────────────────────────────────────────────

describe('the readers', () => {
  it('of a Linux server reads /proc, /sys and both disks, and takes CPU use from two readings', async () => {
    vi.useFakeTimers()
    const proc = tree({ stat: 'cpu  0 0 100 900 0 0 0 0 0 0\n', meminfo: VM.meminfo, loadavg: VM.loadavg })
    const data = tempDir()
    const reader = linuxHostReader(data, { proc, sys: tree(INTEL), root: data })
    const read = async (stat: string, ms: number) => {
      const reading = reader.read()
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(ms ? 1 : 0))
      writeFileSync(join(proc, 'stat'), stat)
      await vi.advanceTimersByTimeAsync(ms)
      return reading
    }
    // the first one waits a second for something to compare with
    const first = await read('cpu  0 0 140 960 0 0 0 0 0 0\n', 1000)
    expect(first).toMatchObject({ cpu: 40, load: 0.17, memTotal: 16_353_280 * KB, temp: 54 })
    // both folders are on the disk this test runs on
    expect(first.disks.map((d) => d.id)).toEqual(['data', 'docker'])
    expect(serverDisks(first.disks, () => false)).toMatchObject([{ holds: 'both' }])
    // the next ones compare with the one before
    writeFileSync(join(proc, 'stat'), 'cpu  0 0 150 1050 0 0 0 0 0 0\n')
    expect((await reader.read()).cpu).toBe(10)
  })

  it('asks for the data folder and the root folder, counts in fragments, and leaves root its part', async () => {
    const proc = tree({ stat: VM.stat, meminfo: VM.meminfo, loadavg: VM.loadavg })
    // blocks of a megabyte, as Docker Desktop's shared folders have, counted in fragments of 4 KB
    const disk = {
      type: 0,
      bsize: MB,
      frsize: 4 * KB,
      blocks: 1000,
      bfree: 400,
      bavail: 300,
      files: 1,
      ffree: 1,
    }
    const asked = vi.mocked(statfs)
    asked.mockClear()
    asked.mockResolvedValueOnce(disk as never).mockResolvedValueOnce({ ...disk, blocks: 0 } as never)
    const reader = linuxHostReader('/data', { proc, sys: tempDir() })
    // the second gives no size: a mount that has none is no disk
    expect((await reader.read()).disks).toEqual([{ id: 'data', size: 4000 * KB, free: 1200 * KB }])
    expect(asked.mock.calls).toEqual([['/data'], ['/']])
  })

  it('are the Linux one on a server and the other one on a developer’s computer', () => {
    const own = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
    try {
      const linux = (platform: string) => {
        Object.defineProperty(process, 'platform', { ...own, value: platform })
        return hostReader('/data').linux
      }
      expect([linux('linux'), linux('darwin')]).toEqual([true, false])
    } finally {
      Object.defineProperty(process, 'platform', own)
    }
  })

  it('leaves out a disk that cannot be read, and gives the rest', async () => {
    const proc = tree({ stat: VM.stat, meminfo: VM.meminfo, loadavg: VM.loadavg })
    const reader = linuxHostReader('/no/such/folder', { proc, sys: tempDir(), root: proc })
    expect(await reader.read()).toMatchObject({ temp: null, disks: [{ id: 'docker' }] })
  })

  it("of a developer's computer gives its CPU, its memory and the data folder's disk, and no more", async () => {
    const reader = computerReader(tempDir())
    const r = await reader.read()
    expect(reader.linux).toBe(false)
    expect(r.cpu).toBeGreaterThanOrEqual(0)
    expect(r.cpu).toBeLessThanOrEqual(100)
    expect(r.mem).toBeGreaterThan(0)
    expect(r.mem).toBeLessThan(r.memTotal)
    expect(r).toMatchObject({ temp: null, disks: [{ id: 'data' }] })
    expect(r.disks).toHaveLength(1)
  })
})

// ── disks ─────────────────────────────────────────────────────────────────────

describe('a disk that is nearly full', () => {
  it('has less than 10 GB free, or less than a tenth of a smaller disk', () => {
    const big = (free: number) => isNearlyFull({ size: 500 * GB, free }, false)
    expect([big(10 * GB), big(10 * GB - 1)]).toEqual([false, true])
    const small = (free: number) => isNearlyFull({ size: 30 * GB, free }, false)
    expect([small(3 * GB), small(3 * GB - 1)]).toEqual([false, true])
    // where the two meet
    expect(isNearlyFull({ size: 100 * GB, free: 10 * GB }, false)).toBe(false)
  })

  it('has room again only above one and a half times that', () => {
    expect([LOW_BYTES, ROOM_AGAIN]).toEqual([10 * GB, 1.5])
    const big = (free: number) => isNearlyFull({ size: 500 * GB, free }, true)
    expect([big(10 * GB), big(15 * GB), big(15 * GB + 1)]).toEqual([true, true, false])
    const small = (free: number) => isNearlyFull({ size: 30 * GB, free }, true)
    expect([small(4.5 * GB), small(4.5 * GB + 1)]).toEqual([true, false])
  })
})

describe("the server's disks", () => {
  const data = (size: number, free: number) => ({ id: 'data' as const, size, free })
  const docker = (size: number, free: number) => ({ id: 'docker' as const, size, free })
  const none = () => false

  it('are one when both folders give the same size and free space', () => {
    const one = [{ holds: 'both', size: 100 * GB, free: 60 * GB, nearlyFull: false }]
    expect(serverDisks([data(100 * GB, 60 * GB), docker(100 * GB, 60 * GB)], none)).toEqual(one)
    // something wrote between the two reads
    const written = 60 * GB + SAME_DISK_SLACK
    expect(serverDisks([data(100 * GB, written), docker(100 * GB, 60 * GB)], none)).toEqual(one)
    expect(serverDisks([data(100 * GB, 60 * GB), docker(100 * GB, written)], none)).toEqual(one)
  })

  it('are two when either differs, each judged by itself', () => {
    const holds = (free: number, size = 100 * GB) =>
      serverDisks([data(size, free), docker(100 * GB, 60 * GB)], none).map((d) => d.holds)
    expect(holds(60 * GB + SAME_DISK_SLACK + 1)).toEqual(['data', 'docker'])
    expect(holds(4 * GB)).toEqual(['data', 'docker'])
    expect(holds(60 * GB, 100 * GB + 4096)).toEqual(['data', 'docker'])
    const low = serverDisks([data(500 * GB, 300 * GB), docker(100 * GB, 4 * GB)], none)
    expect(low.map((d) => [d.holds, d.nearlyFull])).toEqual([
      ['data', false],
      ['docker', true],
    ])
    // between the two limits, only the one that was nearly full still is
    const was = serverDisks([data(500 * GB, 12 * GB), docker(100 * GB, 12 * GB)], (h) => h === 'docker')
    expect(was.map((d) => d.nearlyFull)).toEqual([false, true])
  })

  it('are what could be read', () => {
    expect(serverDisks([docker(100 * GB, 60 * GB)], none).map((d) => d.holds)).toEqual(['docker'])
    expect(serverDisks([], none)).toEqual([])
  })
})

// ── the sampler ───────────────────────────────────────────────────────────────

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} }
/** The start of a minute. */
const START = Date.UTC(2026, 11, 26, 12)

interface Row {
  minute: number
  cpu_pct: number
  load_avg: number
  mem_bytes: number
  mem_total: number
  swap_bytes: number
  swap_total: number
  temp_c: number | null
  data_size: number | null
  data_free: number | null
  docker_size: number | null
  docker_free: number | null
}

describe('the sampler', () => {
  let db: Db
  let app: App
  /** What the server reads as now; a test changes it. */
  let over: Partial<HostReading>
  let reads: number

  const reader: HostReader = {
    linux: true,
    read: () => {
      reads++
      return fixedHostReader(over).read()
    },
  }
  /** Starts the sampler, or another process's one on the same database. */
  const start = async () => {
    app.notify = new Notifier(app, async () => ({ ok: true, message: '' }))
    app.hostMetrics = new HostSampler(app, reader)
    app.hostMetrics.start()
    await vi.advanceTimersByTimeAsync(0)
  }
  const stop = async () => {
    app.hostMetrics.stop()
    await app.notify.stop()
  }
  const ticks = (n: number) => vi.advanceTimersByTimeAsync(n * INTERVAL_MS)
  const rows = () => db.all<Row>('SELECT * FROM host_metrics_1m ORDER BY minute')
  const titles = () =>
    listInbox(app, null, 50)
      .map((i) => i.title)
      .reverse()
  const load = (range?: '1h' | '6h' | '24h' | '7d') =>
    appRouter
      .createCaller({
        app,
        user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
        token: 't',
        ip: '127.0.0.1',
        userAgent: 'test',
        secure: false,
        reply: {} as never,
      })
      .system.load({ range })

  beforeEach(() => {
    vi.useFakeTimers({ now: START })
    const dir = tempDir()
    migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
    db = new Db(join(dir, 'space-station.db'))
    cleanup.push(() => db.close())
    app = {
      db,
      log: quiet,
      bus: new Bus(),
      settings: new Settings(db),
      cfg: { port: 3000 },
    } as unknown as App
    over = {}
    reads = 0
    cleanup.push(() => stop())
  })

  it('reads at the start and every 10 s, and keeps the last hour in memory', async () => {
    await start()
    expect(reads).toBe(1)
    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1)
    expect(reads).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(reads).toBe(2)
    await ticks(400)
    const recent = app.hostMetrics.recent()
    expect(recent).toHaveLength(361)
    expect(recent[0]?.t).toBe(Date.now() - 60 * MIN)
    expect(recent.at(-1)).toEqual({
      t: Date.now(),
      cpu: 12.5,
      load: 0.42,
      mem: 6 * GB,
      memTotal: 16 * GB,
      swap: 0,
      swapTotal: 0,
      temp: 48.5,
    })
  })

  it('stores a minute once it is over: averages, and the disks as last read', async () => {
    over = { cpu: 10, load: 1, mem: 4 * GB, swap: 0, swapTotal: 2 * GB, temp: 40 }
    await start()
    await ticks(2)
    // three samples of the first kind, three of the second
    over = {
      cpu: 40,
      load: 2,
      mem: 6 * GB,
      swap: GB,
      swapTotal: 2 * GB,
      temp: 60,
      disks: [
        { id: 'data', size: 500 * GB, free: 200 * GB },
        { id: 'docker', size: 100 * GB, free: 50 * GB },
      ],
    }
    await ticks(3)
    expect(rows()).toEqual([])
    await ticks(1)
    expect(rows()).toEqual([
      {
        minute: START / MIN,
        cpu_pct: 25,
        load_avg: 1.5,
        mem_bytes: 5 * GB,
        mem_total: 16 * GB,
        swap_bytes: GB / 2,
        swap_total: 2 * GB,
        temp_c: 50,
        data_size: 500 * GB,
        data_free: 200 * GB,
        docker_size: 100 * GB,
        docker_free: 50 * GB,
      },
    ])
  })

  it('stores no temperature without a sensor, no disk it could not read, and an average of the readings with one', async () => {
    over = { temp: null, disks: [{ id: 'data', size: 100 * GB, free: 50 * GB }] }
    await start()
    await ticks(6)
    expect(rows()[0]).toMatchObject({
      temp_c: null,
      data_free: 50 * GB,
      docker_size: null,
      docker_free: null,
    })
    over = { temp: 44 }
    await ticks(6)
    // the second minute's first reading had none
    expect(rows()[1]).toMatchObject({ temp_c: 44 })
  })

  it('adds the rest of a minute that a restart cut in two', async () => {
    const disksOf = (free: number): Partial<HostReading> => ({
      disks: [
        { id: 'data', size: 500 * GB, free: free * GB },
        { id: 'docker', size: 100 * GB, free: free * GB },
      ],
    })
    over = {
      cpu: 10,
      load: 1,
      mem: 3 * GB,
      memTotal: 8 * GB,
      swap: 0,
      swapTotal: GB,
      temp: 40,
      ...disksOf(60),
    }
    await start()
    await ticks(1)
    await stop()
    over = { cpu: 40, load: 4, mem: 6 * GB, swap: 3 * MB, swapTotal: 2 * GB, temp: 55, ...disksOf(50) }
    await start()
    await ticks(3)
    await stop()
    // four samples after the restart, two before it; the totals and the disks as last read
    const row = {
      minute: START / MIN,
      cpu_pct: 30,
      load_avg: 3,
      mem_bytes: 5 * GB,
      mem_total: 16 * GB,
      swap_bytes: 2 * MB,
      swap_total: 2 * GB,
      temp_c: 50,
      data_size: 500 * GB,
      data_free: 50 * GB,
      docker_size: 100 * GB,
      docker_free: 50 * GB,
    }
    expect(rows()).toEqual([row])
    // a reading without a temperature leaves the one there is
    over = { temp: null }
    await start()
    await stop()
    expect(rows()).toMatchObject([{ temp_c: 50 }])
  })

  it('takes the temperature of the part of a minute that has one', async () => {
    over = { temp: null }
    await start()
    await stop()
    over = { temp: 50 }
    await start()
    await stop()
    expect(rows()).toMatchObject([{ temp_c: 50 }])
  })

  it('removes minutes older than 7 days, at the start and every hour', async () => {
    const minute = START / MIN - 7 * 1440
    const add = (m: number) =>
      db.run(
        `INSERT INTO host_metrics_1m (minute, cpu_pct, load_avg, mem_bytes, mem_total, swap_bytes, swap_total)
         VALUES (:m, 1, 1, 1, 1, 0, 0)`,
        { m },
      )
    const old = () => rows().flatMap((r) => (r.minute < START / MIN ? [r.minute - minute] : []))
    add(minute - 1)
    add(minute)
    await start()
    expect(old()).toEqual([0])
    // 7 days old in half an hour
    add(minute + 30)
    await vi.advanceTimersByTimeAsync(40 * MIN)
    expect(old()).toEqual([0, 30])
    await vi.advanceTimersByTimeAsync(21 * MIN)
    expect(old()).toEqual([])
  })

  it('takes back the samples of a time that comes again, after the clock was set back', async () => {
    await start()
    await ticks(30)
    await vi.advanceTimersByTimeAsync(3 * MIN)
    vi.setSystemTime(Date.now() - 60 * MIN)
    await ticks(12)
    const times = (points: { t: number }[]) => points.map((p) => p.t)
    for (const range of ['1h', '6h'] as const) {
      const t = times((await load(range)).points)
      expect(t, range).toEqual([...new Set(t)].sort((a, b) => a - b))
      expect(Math.max(...t), range).toBeLessThanOrEqual(Date.now())
    }
    expect(times(app.hostMetrics.recent())).toHaveLength(12)
  })

  it('waits for a reading that takes long, and goes on after one that fails', async () => {
    let answer: ((r: HostReading) => void) | undefined
    const read = vi.spyOn(reader, 'read').mockImplementationOnce(() => new Promise((r) => (answer = r)))
    cleanup.push(() => read.mockRestore())
    await start()
    await ticks(2)
    expect(read).toHaveBeenCalledTimes(1)
    answer?.(await fixedHostReader().read())
    read.mockRejectedValueOnce(new Error('EIO'))
    await ticks(1)
    expect(app.hostMetrics.recent()).toHaveLength(1)
    await ticks(1)
    expect(app.hostMetrics.recent()).toHaveLength(2)
  })

  it('records nothing of a reading that ends after the stop: the database is closed then', async () => {
    let answer: ((r: HostReading) => void) | undefined
    const read = vi.spyOn(reader, 'read').mockImplementationOnce(() => new Promise((r) => (answer = r)))
    cleanup.push(() => read.mockRestore())
    await start()
    const run = vi.spyOn(db, 'run')
    app.hostMetrics.stop()
    answer?.(await fixedHostReader().read())
    await vi.advanceTimersByTimeAsync(0)
    expect(app.hostMetrics.recent()).toEqual([])
    expect(run).not.toHaveBeenCalled()
  })

  describe('and the disks', () => {
    const free = (dataFree: number, dockerFree: number): Partial<HostReading> => ({
      disks: [
        { id: 'data', size: 500 * GB, free: dataFree },
        { id: 'docker', size: 100 * GB, free: dockerFree },
      ],
    })
    const one = (bytes: number): Partial<HostReading> => ({
      disks: [
        { id: 'data', size: 100 * GB, free: bytes },
        { id: 'docker', size: 100 * GB, free: bytes },
      ],
    })
    const low = () =>
      app.hostMetrics
        .disks()
        .filter((d) => d.nearlyFull)
        .map((d): DiskHolds => d.holds)

    it('tells of each once, and that it has room again only above the higher limit', async () => {
      await start()
      expect(low()).toEqual([])
      over = free(300 * GB, 9 * GB)
      await ticks(3)
      expect(low()).toEqual(['docker'])
      // around the lower limit: neither told again nor over
      for (const gb of [11, 9, 14, 15]) {
        over = free(300 * GB, gb * GB)
        await ticks(1)
        expect(low(), `${gb} GB`).toEqual(['docker'])
      }
      expect(titles()).toEqual(['Docker disk nearly full'])
      over = free(8 * GB, 16 * GB)
      await ticks(2)
      expect(low()).toEqual(['data'])
      expect(titles()).toEqual([
        'Docker disk nearly full',
        'Data disk nearly full',
        'Docker disk has room again',
      ])
    })

    it('knows after a restart which was nearly full, between the two limits too', async () => {
      over = free(300 * GB, 9 * GB)
      await start()
      await stop()
      over = free(12 * GB, 12 * GB)
      await start()
      app.notify.prune()
      await ticks(1)
      expect(low()).toEqual(['docker'])
      expect(titles()).toEqual(['Docker disk nearly full'])
    })

    it('tells once of a server with one disk, whatever was told of the other one before', async () => {
      over = free(300 * GB, 4 * GB)
      await start()
      over = one(4 * GB)
      await ticks(3)
      expect(low()).toEqual(['both'])
      expect(titles()).toEqual(['Docker disk nearly full', 'Server disk nearly full'])
      expect(app.notify.told('disk-data')?.state).toBe(DISK_LOW)
      expect(app.notify.told('disk-docker')).toBeNull()
      over = one(60 * GB)
      await ticks(1)
      expect(titles().at(-1)).toBe('Server disk has room again')
    })

    it('leaves what was told of a disk that cannot be read just now', async () => {
      over = free(300 * GB, 4 * GB)
      await start()
      over = { disks: [{ id: 'data', size: 500 * GB, free: 300 * GB }] }
      await ticks(1)
      expect(app.hostMetrics.disks().map((d) => d.holds)).toEqual(['data'])
      over = free(300 * GB, 4 * GB)
      await ticks(1)
      expect(low()).toEqual(['docker'])
      expect(titles()).toEqual(['Docker disk nearly full'])
    })
  })

  describe('and system.load', () => {
    it('gives the last hour by the sample, with the stored minutes from before a restart', async () => {
      await start()
      await ticks(6 * 10)
      await stop()
      // two minutes later
      await vi.advanceTimersByTimeAsync(2 * MIN)
      over = { cpu: 80 }
      await start()
      await ticks(2)
      const got = await load()
      expect(got.intervalSeconds).toBe(10)
      expect(got.linux).toBe(true)
      expect(got.points.map((p) => (p.t - START) / 1000)).toEqual([
        ...Array.from({ length: 11 }, (_, m) => m * 60),
        12 * 60,
        12 * 60 + 10,
        12 * 60 + 20,
      ])
      expect(got.points[0]).toEqual({ ...got.points.at(-1), t: START, cpu: 12.5 })
      expect(got.current).toEqual(got.points.at(-1))
      expect(got.disks).toEqual([
        { holds: 'data', size: 500 * GB, free: 320 * GB, nearlyFull: false },
        { holds: 'docker', size: 100 * GB, free: 60 * GB, nearlyFull: false },
      ])
    })

    it('groups the stored minutes of longer ranges into about 360 points', async () => {
      db.tx(() => {
        for (let m = START / MIN - 8 * 1440; m < START / MIN; m++)
          db.run(
            `INSERT INTO host_metrics_1m (minute, cpu_pct, load_avg, mem_bytes, mem_total, swap_bytes, swap_total, temp_c)
             VALUES (:m, :cpu, 0.5, :mem, :total, 0, 0, :temp)`,
            { m, cpu: m % 2 ? 20 : 30, mem: 4 * GB, total: 16 * GB, temp: m % 2 ? 50 : null },
          )
      })
      app.hostMetrics = new HostSampler(app, reader)
      app.notify = new Notifier(app)
      for (const [range, group] of [
        ['6h', 1],
        ['24h', 4],
        ['7d', 28],
      ] as const) {
        const { points, intervalSeconds, current, disks } = await load(range)
        expect(intervalSeconds, range).toBe(group * 60)
        expect(points.length, range).toBeGreaterThanOrEqual(360)
        expect(points.length, range).toBeLessThanOrEqual(361)
        for (const p of points) expect(p.t % (group * MIN), range).toBe(0)
        // a minute without a temperature has none here either, not 0 °C
        if (group === 1) for (const p of points) expect(p.temp).toBe((p.t / MIN) % 2 ? 50 : null)
        if (group > 1)
          expect(points[5], range).toEqual({
            t: points[5]?.t,
            cpu: 25,
            load: 0.5,
            mem: 4 * GB,
            memTotal: 16 * GB,
            swap: 0,
            swapTotal: 0,
            temp: 50,
          })
        // nothing was read yet
        expect({ current, disks }).toEqual({ current: null, disks: [] })
      }
    })

    it('calls nothing the newest reading once none came for a while', async () => {
      await start()
      const read = vi.spyOn(reader, 'read').mockRejectedValue(new Error('EIO'))
      cleanup.push(() => read.mockRestore())
      await vi.advanceTimersByTimeAsync(STALE_MS)
      expect((await load()).current).not.toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      expect(await load()).toMatchObject({ current: null, disks: [] })
      expect((await load()).points).toHaveLength(1)
    })
  })
})
