/**
 * The Resources page (pages/resources.tsx): the hints on a service's memory, the table's sort and the totals row. The
 * rows are `metrics.overview`'s. The thresholds are a first guess, kept as named constants to tune. Pure, without
 * imports from the web app: unit tests import it (apps/server/test/unit/web-resources.test.ts).
 */
import { formatBytes } from '@space-station/shared'
import { FALLBACK_HOST, formatMemory, hostMemoryMb, memoryScale } from './limits.ts'

/** "Near its limit" from this share of the memory limit up. */
export const NEAR_LIMIT = 0.9
/** "Limit far above use" when the memory limit is more than this many times the highest minute. */
export const FAR_ABOVE = 4
/** Hours of stored minutes a service needs before it gets a hint: less says too little about its use. */
export const HINT_MIN_HOURS = 24
/** A suggested limit leaves this much room over the highest minute, which is an average of one minute. */
export const SUGGEST_HEADROOM = 1.5
/** The id of the Resources section on a service's Advanced tab, which a hint links to (`#resources`). */
export const RESOURCES_SECTION_ID = 'resources'

const MB = 2 ** 20

/** What this file needs of a row of `metrics.overview`. */
export interface ResourceRow {
  serviceSlug: string
  serviceName: string
  projectSlug: string
  projectName: string
  desiredState: 'running' | 'stopped'
  /** Null while it does not run. CPU is a percentage of one core, as `docker stats` gives it. */
  now: { cpu: number; memBytes: number } | null
  /** What its active deployment runs with; null for a service never deployed. Memory in the spec's MB (MiB). */
  limits: { cpus: number | null; memoryMb: number | null } | null
  /** The highest one-minute averages of the last 7 days, deploys left out; null without any. */
  highest: { cpu: number; memBytes: number } | null
  /** Hours of stored minutes over the last 7 days. */
  hours: number
}

/** The server's CPUs and memory, as `docker info` gives them; null while Docker cannot say. */
export interface HostSize {
  cpus: number
  memoryBytes: number
}

export type HintKind = 'near-limit' | 'far-above' | 'no-limit'

export interface MemoryHint {
  kind: HintKind
  /** What the hint is, in a few words: the name of its mark. */
  label: string
  /** The numbers behind it and a limit to set, for the mark's tooltip. */
  text: string
  /** A memory limit in MB that leaves room over the highest minute; null when none would be under the server's. */
  suggestedMb: number | null
}

/**
 * A memory limit with room over the highest minute: the first stop of the memory slider (lib/limits.ts) at
 * SUGGEST_HEADROOM times it or more, so the value is one the slider can pick. Null when that would reach the
 * server's memory, which is no limit at all. The slider's stops while the server's size is unknown when it is.
 */
export function suggestedLimitMb(highestBytes: number, host: HostSize | null): number | null {
  const hostMb = host ? hostMemoryMb(host.memoryBytes) : FALLBACK_HOST.memoryMb
  const want = (highestBytes * SUGGEST_HEADROOM) / MB
  return memoryScale(hostMb).stops.find((mb) => mb >= want && mb < hostMb) ?? null
}

/**
 * The hint on a service's memory, or null. Only with HINT_MIN_HOURS of stored minutes and a highest minute, and
 * only for a service that was deployed (a limit to compare with, or none):
 * - near its limit: the highest minute at NEAR_LIMIT of the memory limit or more;
 * - limit far above use: the limit more than FAR_ABOVE times the highest minute;
 * - no limit.
 * The highest minute is an average of a minute, so the texts never call it a peak.
 */
export function memoryHint(row: ResourceRow, host: HostSize | null): MemoryHint | null {
  const { highest, limits } = row
  if (!highest || !limits || row.hours < HINT_MIN_HOURS) return null
  const used = formatBytes(highest.memBytes)
  const suggested = suggestedLimitMb(highest.memBytes, host)
  const room = (mb: number | null) => (mb === null ? '' : ` ${formatMemory(mb)} would leave room.`)
  const limitMb = limits.memoryMb
  if (limitMb === null)
    return {
      kind: 'no-limit',
      label: 'No limit',
      text: `No memory limit. Highest minute in 7 days: ${used}.${room(suggested)}`,
      suggestedMb: suggested,
    }
  const limitBytes = limitMb * MB
  if (highest.memBytes >= NEAR_LIMIT * limitBytes)
    return {
      kind: 'near-limit',
      label: 'Near its limit',
      text: `Highest minute in 7 days: ${used} of its ${formatMemory(limitMb)} limit.${room(suggested)}`,
      suggestedMb: suggested,
    }
  if (limitBytes > FAR_ABOVE * highest.memBytes) {
    // a tiny limit (under the slider's first stop) can be far above use and still below the suggestion
    const lower = suggested !== null && suggested < limitMb ? suggested : null
    return {
      kind: 'far-above',
      label: 'Limit far above use',
      text: `Limit ${formatMemory(limitMb)}, highest minute in 7 days: ${used}.${room(lower)}`,
      suggestedMb: lower,
    }
  }
  return null
}

export const SORT_KEYS = [
  'service',
  'cpu',
  'cpuLimit',
  'cpuHighest',
  'memory',
  'memoryLimit',
  'memoryHighest',
] as const
export type SortKey = (typeof SORT_KEYS)[number]
export type SortDir = 'asc' | 'desc'
export interface Sort {
  key: SortKey
  dir: SortDir
}

/** Heaviest memory first. */
export const DEFAULT_SORT: Sort = { key: 'memory', dir: 'desc' }

/** A header clicked: the same column turns around; another starts A to Z for the service, largest first otherwise. */
export function nextSort(current: Sort, key: SortKey): Sort {
  if (current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
  return { key, dir: key === 'service' ? 'asc' : 'desc' }
}

/** A row's number in a column; null for nothing to compare (not running, no limit, no minutes stored). */
function numberOf(row: ResourceRow, key: Exclude<SortKey, 'service'>): number | null {
  switch (key) {
    case 'cpu':
      return row.now?.cpu ?? null
    case 'cpuLimit':
      return row.limits?.cpus ?? null
    case 'cpuHighest':
      return row.highest?.cpu ?? null
    case 'memory':
      return row.now?.memBytes ?? null
    case 'memoryLimit':
      return row.limits?.memoryMb ?? null
    case 'memoryHighest':
      return row.highest?.memBytes ?? null
  }
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })

/**
 * The rows in the column's order. Rows with nothing in the column come last either way, so turning a column around
 * does not put the stopped services on top. Ties go by project, then service, A to Z.
 */
export function sortRows<T extends ResourceRow>(rows: readonly T[], sort: Sort): T[] {
  const sign = sort.dir === 'asc' ? 1 : -1
  const names = (a: T, b: T) => byName(a.projectName, b.projectName) || byName(a.serviceName, b.serviceName)
  return [...rows].sort((a, b) => {
    if (sort.key === 'service')
      return sign * (byName(a.serviceName, b.serviceName) || byName(a.projectName, b.projectName))
    const x = numberOf(a, sort.key)
    const y = numberOf(b, sort.key)
    if (x === null || y === null) return x === y ? names(a, b) : x === null ? 1 : -1
    return sign * (x - y) || names(a, b)
  })
}

export interface ResourceTotals {
  /** CPU of the services running now, in percent of one core. */
  cpu: number
  memBytes: number
  /**
   * The memory limits of the services meant to run (started, and deployed), in MB: what they may take together.
   * Stopped services take nothing.
   */
  limitMb: number
  /** Services meant to run that have no memory limit: the limits' sum says nothing of them. */
  withoutLimit: number
  /** Whether the limits add up to more than the server's memory; false while its size is unknown. */
  over: boolean
}

export function resourceTotals(rows: readonly ResourceRow[], host: HostSize | null): ResourceTotals {
  let cpu = 0
  let memBytes = 0
  let limitMb = 0
  let withoutLimit = 0
  for (const r of rows) {
    if (r.now) {
      cpu += r.now.cpu
      memBytes += r.now.memBytes
    }
    if (r.desiredState !== 'running' || !r.limits) continue
    if (r.limits.memoryMb === null) withoutLimit++
    else limitMb += r.limits.memoryMb
  }
  return { cpu, memBytes, limitMb, withoutLimit, over: host !== null && limitMb * MB > host.memoryBytes }
}

/** How full a bar is: `part` of `whole`, from 0 to 1; null without a whole to measure against. */
export function fraction(part: number, whole: number | null | undefined): number | null {
  if (!whole || whole <= 0) return null
  return Math.min(1, Math.max(0, part / whole))
}

/** The memory used of a limit in MB, for the row's bar; null without a limit. */
export function memoryShare(memBytes: number, limitMb: number | null): number | null {
  return fraction(memBytes, limitMb === null ? null : limitMb * MB)
}

/** CPU as the Metrics tab shows it: a percentage of one core with one decimal, "12.5%". */
export function cpuText(cpu: number): string {
  return `${cpu.toFixed(1)}%`
}
