/**
 * The resource sliders of a service (features/limit-field.tsx): where they stop, which stop a value sits at, how a
 * value reads, what is more than the server has and what is less than Docker takes. Memory is in MB as the spec
 * stores it (Docker's MB, which are MiB), CPUs as Docker's `--cpus`. Pure, without imports from the web app: unit
 * tests import it (apps/server/test/unit/limits.test.ts).
 */
import { MIN_MEMORY_MB, MIN_MEMORY_MESSAGE } from '@space-station/shared'

/** What the sliders go up to while Docker cannot say how big the server is (system.host is null). */
export const FALLBACK_HOST = { cpus: 8, memoryMb: 16 * 1024 } as const

/** The values a slider stops at, ascending: position i is stops[i]. The last one is the server's own amount. */
export interface LimitScale {
  stops: readonly number[]
  /** How the distance between two values is measured: memory's stops grow by factors, the CPUs' by tenths. */
  spacing: 'ratio' | 'linear'
}

/** Memory stops under 1 GB; from 1 GB on, each power of two and one and a half times it (1, 1.5, 2, 3, 4, 6…). */
const SMALL_MEMORY_MB = [64, 128, 256, 512]

/**
 * A stop this close under the server's memory is left out: the server's own amount is the last stop, and two stops a
 * few percent apart (6 GB and 6.2 GB) would be one more key press for nothing.
 */
const NEAR_HOST = 0.9

/** The server's memory in the spec's MB, from `docker info`'s bytes. */
export function hostMemoryMb(bytes: number): number {
  return Math.floor(bytes / 2 ** 20)
}

/**
 * Memory stops up to the server's memory (`hostMb`), which is the last one. A server smaller than the first stop has
 * only its own amount: there is nothing to slide.
 */
export function memoryScale(hostMb: number): LimitScale {
  const host = Math.max(1, Math.floor(hostMb))
  const below = (mb: number) => mb < host * NEAR_HOST
  const stops = SMALL_MEMORY_MB.filter(below)
  for (let mb = 1024; below(mb); mb *= 2) {
    stops.push(mb)
    if (below(mb * 1.5)) stops.push(mb * 1.5)
  }
  stops.push(host)
  return { stops, spacing: 'ratio' }
}

/** CPU stops in tenths, from 0.1 up to the server's CPU count, which is the last one. */
export function cpuScale(hostCpus: number): LimitScale {
  const tenths = Math.max(1, Math.round(hostCpus * 10))
  // i / 10 rather than adding 0.1 up: 0.3, not 0.30000000000000004
  return { stops: Array.from({ length: tenths }, (_, i) => (i + 1) / 10), spacing: 'linear' }
}

/**
 * The slider position of a value: its nearest stop. Below the first stop is the first position, above the server's
 * amount the last; NaN (text that is no number) the first.
 */
export function sliderPosition(scale: LimitScale, value: number): number {
  const { stops } = scale
  const last = stops.length - 1
  const first = stops[0] ?? 0
  if (!(value > first)) return 0
  if (value >= (stops[last] ?? 0)) return last
  const hi = stops.findIndex((s) => s >= value)
  const lo = hi - 1
  const gap = (a: number, b: number) => (scale.spacing === 'ratio' ? Math.log(b / a) : b - a)
  return gap(stops[lo] ?? first, value) <= gap(value, stops[hi] ?? value) ? lo : hi
}

/** The value at a slider position (clamped to the scale). */
export function sliderValue(scale: LimitScale, position: number): number {
  const i = Math.min(scale.stops.length - 1, Math.max(0, Math.round(position)))
  return scale.stops[i] ?? 0
}

/** Up to two decimals, without trailing zeros: 1.5, 7.65, 16. */
const short = (n: number) => String(Number(n.toFixed(2)))

/** "512 MB", "1 GB", "1.5 GB", "7.65 GB". */
export function formatMemory(mb: number): string {
  return mb < 1024 ? `${short(mb)} MB` : `${short(mb / 1024)} GB`
}

/** "0.5 CPU", "1 CPU", "1.5 CPUs", "2 CPUs". */
export function formatCpus(cpus: number): string {
  return `${short(cpus)} ${cpus <= 1 ? 'CPU' : 'CPUs'}`
}

/**
 * Docker refuses a CPU limit above the server's CPU count (the review says so too, engine/apply.ts). Null when it is
 * not, or the server's count is unknown.
 */
export function cpuLimitProblem(cpus: number | null, hostCpus: number | null): string | null {
  if (cpus === null || hostCpus === null || !(cpus > hostCpus)) return null
  return `More than the ${formatCpus(hostCpus)} of this server: Docker refuses it`
}

/**
 * Docker refuses a memory limit or reservation under 6 MB, and so does the spec (resourcesSchema), with the same
 * words: the field says so before Stage, which the section then holds back. Null for no limit, a value from 6 MB, and
 * text that is no number (NaN), which the section holds back on its own.
 */
export function memoryBelowMinimum(mb: number | null): string | null {
  return mb !== null && mb < MIN_MEMORY_MB ? MIN_MEMORY_MESSAGE : null
}

/**
 * Docker takes a memory limit or reservation above the server's memory, but it then holds nothing back: a warning,
 * not an error. Null when it is not above, or the server's memory is unknown.
 */
export function memoryAboveHost(
  mb: number | null,
  hostMb: number | null,
  field: 'limit' | 'reservation',
): string | null {
  if (mb === null || hostMb === null || !(mb > hostMb)) return null
  const more = `More than the ${formatMemory(hostMb)} of memory this server has`
  return field === 'limit' ? `${more}: the container can use all of it` : more
}

/**
 * The value a limit starts at when "No limit" is turned off and it had none before: `want`, or the server's amount
 * when that is less.
 */
export function startingValue(scale: LimitScale, want: number): number {
  return Math.min(want, scale.stops[scale.stops.length - 1] ?? want)
}
