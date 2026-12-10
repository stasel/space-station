import { describe, expect, it } from 'vitest'
import {
  cpuLimitProblem,
  cpuScale,
  FALLBACK_HOST,
  formatCpus,
  formatMemory,
  hostMemoryMb,
  memoryAboveHost,
  memoryBelowMinimum,
  memoryScale,
  sliderPosition,
  sliderValue,
  startingValue,
} from '../../../web/src/lib/limits.ts'

// The resource sliders' scales (apps/web/src/lib/limits.ts): where they stop, which stop a value sits at, how values
// read, and what is more than the server has. A pure module of the web app; it is tested here because the unit
// project runs apps/server/test/unit and packages/*/test.

const GB = 1024

describe('memory stops', () => {
  it('double from 64 MB, with one and a half times each from 1 GB on, up to the server', () => {
    expect(memoryScale(16 * GB).stops).toEqual([
      64,
      128,
      256,
      512,
      GB,
      1.5 * GB,
      2 * GB,
      3 * GB,
      4 * GB,
      6 * GB,
      8 * GB,
      12 * GB,
      16 * GB,
    ])
  })

  it("end at the server's own memory, leaving out a stop just under it", () => {
    // Docker Desktop's VM of 8 GB reports a little less
    const docker = hostMemoryMb(8_217_448_448)
    expect(docker).toBe(7836)
    expect(memoryScale(docker).stops.slice(-3)).toEqual([4 * GB, 6 * GB, 7836])
    // 6 GB is within a tenth of 6.5 GB: the server's amount takes its place
    expect(memoryScale(6.5 * GB).stops.slice(-3)).toEqual([3 * GB, 4 * GB, 6.5 * GB])
    expect(memoryScale(1000).stops).toEqual([64, 128, 256, 512, 1000])
  })

  it('are only the server itself when it has less than the first stop', () => {
    expect(memoryScale(48).stops).toEqual([48])
    expect(sliderPosition(memoryScale(48), 512)).toBe(0)
    expect(sliderValue(memoryScale(48), 3)).toBe(48)
  })

  it('stay ascending and end at the server for any size', () => {
    for (const mb of [70, 100, 600, 1500, 3000, 12_000, 31_000, 64 * GB, 1536 * GB]) {
      const { stops } = memoryScale(mb)
      expect(stops.at(-1)).toBe(mb)
      for (let i = 1; i < stops.length; i++) expect(stops[i]).toBeGreaterThan(stops[i - 1] as number)
    }
  })
})

describe('CPU stops', () => {
  it('go by tenths up to the CPU count', () => {
    const { stops } = cpuScale(2)
    expect(stops).toEqual([
      0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2,
    ])
    expect(cpuScale(64).stops).toHaveLength(640)
    expect(cpuScale(64).stops.at(-1)).toBe(64)
  })
})

describe('slider positions', () => {
  const memory = memoryScale(16 * GB)
  const cpus = cpuScale(4)

  it('map each stop to its position and back', () => {
    for (const scale of [memory, cpus])
      scale.stops.forEach((v, i) => {
        expect(sliderPosition(scale, v)).toBe(i)
        expect(sliderValue(scale, i)).toBe(v)
      })
  })

  it('put a value between stops at the nearer one, by ratio for memory and by difference for CPUs', () => {
    // 700 MB: 1.37 times 512, 1024 is 1.46 times it
    expect(sliderValue(memory, sliderPosition(memory, 700))).toBe(512)
    expect(sliderValue(memory, sliderPosition(memory, 800))).toBe(GB)
    expect(sliderValue(memory, sliderPosition(memory, 1300))).toBe(1.5 * GB)
    expect(sliderValue(cpus, sliderPosition(cpus, 0.33))).toBe(0.3)
    expect(sliderValue(cpus, sliderPosition(cpus, 1.27))).toBe(1.3)
  })

  it("put values below the first stop at the start, and above the server's at the end", () => {
    expect(sliderPosition(memory, 6)).toBe(0)
    expect(sliderPosition(memory, 64 * GB)).toBe(memory.stops.length - 1)
    expect(sliderPosition(cpus, 0.01)).toBe(0)
    expect(sliderPosition(cpus, 16)).toBe(cpus.stops.length - 1)
    expect(sliderPosition(cpus, Number.NaN)).toBe(0)
  })

  it('clamp positions outside the scale', () => {
    expect(sliderValue(memory, -1)).toBe(64)
    expect(sliderValue(memory, 99)).toBe(16 * GB)
    expect(sliderValue(cpus, 2.4)).toBe(0.3)
  })
})

describe('formatting', () => {
  it('reads memory in MB under 1 GB and in GB from there', () => {
    expect(formatMemory(64)).toBe('64 MB')
    expect(formatMemory(512)).toBe('512 MB')
    expect(formatMemory(1023)).toBe('1023 MB')
    expect(formatMemory(GB)).toBe('1 GB')
    expect(formatMemory(1.5 * GB)).toBe('1.5 GB')
    expect(formatMemory(7836)).toBe('7.65 GB')
    expect(formatMemory(16 * GB)).toBe('16 GB')
  })

  it('reads CPUs in the singular up to one', () => {
    expect(formatCpus(0.1)).toBe('0.1 CPU')
    expect(formatCpus(0.5)).toBe('0.5 CPU')
    expect(formatCpus(1)).toBe('1 CPU')
    expect(formatCpus(1.5)).toBe('1.5 CPUs')
    expect(formatCpus(2)).toBe('2 CPUs')
    expect(formatCpus(cpuScale(4).stops[2] as number)).toBe('0.3 CPU')
  })
})

describe('more than the server has', () => {
  it('is an error for CPUs, as Docker refuses it', () => {
    expect(cpuLimitProblem(4, 4)).toBeNull()
    expect(cpuLimitProblem(4.5, 4)).toBe('More than the 4 CPUs of this server: Docker refuses it')
    expect(cpuLimitProblem(null, 4)).toBeNull()
    // the server's count unknown (Docker away): nothing to say
    expect(cpuLimitProblem(64, null)).toBeNull()
  })

  it('is a warning for memory, which Docker takes', () => {
    expect(memoryAboveHost(7836, 7836, 'limit')).toBeNull()
    expect(memoryAboveHost(8 * GB, 7836, 'limit')).toBe(
      'More than the 7.65 GB of memory this server has: the container can use all of it',
    )
    expect(memoryAboveHost(8 * GB, 7836, 'reservation')).toBe(
      'More than the 7.65 GB of memory this server has',
    )
    expect(memoryAboveHost(null, 7836, 'limit')).toBeNull()
    expect(memoryAboveHost(64 * GB, null, 'limit')).toBeNull()
  })
})

describe('less memory than Docker takes', () => {
  it('is an error under 6 MB, in the words of the spec', () => {
    for (const mb of [0, 1, 5]) expect(memoryBelowMinimum(mb)).toBe('Docker needs at least 6 MB')
    for (const mb of [6, 64, 16 * GB]) expect(memoryBelowMinimum(mb)).toBeNull()
    // no limit, and text that is no number, which the section holds back on its own
    expect(memoryBelowMinimum(null)).toBeNull()
    expect(memoryBelowMinimum(Number.NaN)).toBeNull()
  })
})

describe('the value "No limit" turned off starts at', () => {
  it("is the one asked for, or the server's amount when it has less", () => {
    expect(startingValue(memoryScale(16 * GB), 512)).toBe(512)
    expect(startingValue(memoryScale(300), 512)).toBe(300)
    expect(startingValue(cpuScale(FALLBACK_HOST.cpus), 1)).toBe(1)
  })
})
