import { describe, expect, it } from 'vitest'
import {
  cpuText,
  DEFAULT_SORT,
  FAR_ABOVE,
  fraction,
  HINT_MIN_HOURS,
  memoryHint,
  memoryShare,
  NEAR_LIMIT,
  nextSort,
  type ResourceRow,
  resourceTotals,
  SUGGEST_HEADROOM,
  sortRows,
  suggestedLimitMb,
} from '../../../web/src/lib/resources.ts'

// What the Resources page says about each service's memory, how its table sorts and what its totals row adds up
// (apps/web/src/lib/resources.ts). A pure module of the web app; it is tested here because the unit project runs
// apps/server/test/unit and packages/*/test.

const MB = 2 ** 20
const GB = 2 ** 30
const HOST_16G = { cpus: 8, memoryBytes: 16 * GB }

/** A row of metrics.overview: a running service, deployed without limits, a week of minutes stored. */
const row = (o: Partial<ResourceRow> = {}): ResourceRow => ({
  serviceSlug: 'api',
  serviceName: 'api',
  projectSlug: 'shop',
  projectName: 'Shop',
  desiredState: 'running',
  now: { cpu: 1, memBytes: 100 * MB },
  limits: { cpus: null, memoryMb: null },
  highest: { cpu: 5, memBytes: 100 * MB },
  hours: 7 * 24,
  ...o,
})
/** A row whose highest minute used `memMb` of memory, with a memory limit of `limitMb` (null: none). */
const used = (memMb: number, limitMb: number | null, o: Partial<ResourceRow> = {}) =>
  row({ highest: { cpu: 5, memBytes: memMb * MB }, limits: { cpus: null, memoryMb: limitMb }, ...o })

describe('the thresholds', () => {
  it('are the first guesses: 90% of the limit, a limit 4 times the use, 24 hours, 1.5 times the room', () => {
    expect([NEAR_LIMIT, FAR_ABOVE, HINT_MIN_HOURS, SUGGEST_HEADROOM]).toEqual([0.9, 4, 24, 1.5])
  })
})

describe('a suggested memory limit', () => {
  it("is the memory slider's first stop with half again the highest minute", () => {
    // 182 MB × 1.5 = 273 MB: the stop after 256 MB
    expect(suggestedLimitMb(182 * MB, HOST_16G)).toBe(512)
    expect(suggestedLimitMb(170 * MB, HOST_16G)).toBe(256)
    // over 1 GB the stops grow by half: 1.5 GB, 2 GB, 3 GB…
    expect(suggestedLimitMb(900 * MB, HOST_16G)).toBe(1536)
  })

  it("is none when it would reach the server's memory, which is no limit at all", () => {
    const host1G = { cpus: 2, memoryBytes: GB }
    expect(suggestedLimitMb(300 * MB, host1G)).toBe(512)
    // 900 MB of room: only the server's own 1 GB is left
    expect(suggestedLimitMb(600 * MB, host1G)).toBeNull()
    expect(suggestedLimitMb(700 * MB, host1G)).toBeNull()
  })

  it("goes by the sliders' fallback size while the server's is unknown", () => {
    // 15 GB of room: the fallback's 16 GB is the server's own; a server of 32 GB has a 16 GB stop
    expect(suggestedLimitMb(10 * GB, null)).toBeNull()
    expect(suggestedLimitMb(10 * GB, { cpus: 8, memoryBytes: 32 * GB })).toBe(16 * 1024)
  })
})

describe('the hint on a service memory', () => {
  it('is "near its limit" from 90% of the limit, with a limit that leaves room', () => {
    expect(memoryHint(used(900, 1000), HOST_16G)).toEqual({
      kind: 'near-limit',
      label: 'Near its limit',
      text: 'Highest minute in 7 days: 900.0 MB of its 1000 MB limit. 1.5 GB would leave room.',
      suggestedMb: 1536,
    })
    expect(memoryHint(used(899.9, 1000), HOST_16G)).toBeNull()
    // over the limit too, as a start-first deploy's minutes would be if they counted
    expect(memoryHint(used(1200, 1000), HOST_16G)?.kind).toBe('near-limit')
  })

  it('is "limit far above use" past 4 times the highest minute, with a lower limit', () => {
    expect(memoryHint(used(250, 1000), HOST_16G)).toBeNull()
    expect(memoryHint(used(249, 1000), HOST_16G)).toEqual({
      kind: 'far-above',
      label: 'Limit far above use',
      text: 'Limit 1000 MB, highest minute in 7 days: 249.0 MB. 512 MB would leave room.',
      suggestedMb: 512,
    })
  })

  it('suggests no limit above the one a tiny service already has', () => {
    // 5 MB of 32 MB: far above, but the slider's first stop is 64 MB
    expect(memoryHint(used(5, 32), HOST_16G)).toEqual({
      kind: 'far-above',
      label: 'Limit far above use',
      text: 'Limit 32 MB, highest minute in 7 days: 5.0 MB.',
      suggestedMb: null,
    })
  })

  it('is "no limit" with the highest minute and a limit to set', () => {
    expect(memoryHint(used(182, null), HOST_16G)).toEqual({
      kind: 'no-limit',
      label: 'No limit',
      text: 'No memory limit. Highest minute in 7 days: 182.0 MB. 512 MB would leave room.',
      suggestedMb: 512,
    })
    // nothing below the server's memory to suggest
    expect(memoryHint(used(700, null), { cpus: 2, memoryBytes: GB })?.text).toBe(
      'No memory limit. Highest minute in 7 days: 700.0 MB.',
    )
  })

  it('waits for 24 hours of stored minutes', () => {
    expect(memoryHint(used(182, null, { hours: 23.9 }), HOST_16G)).toBeNull()
    expect(memoryHint(used(182, null, { hours: 24 }), HOST_16G)?.kind).toBe('no-limit')
  })

  it('is none for a service never deployed or without a highest minute', () => {
    expect(memoryHint(row({ limits: null }), HOST_16G)).toBeNull()
    expect(memoryHint(row({ highest: null }), HOST_16G)).toBeNull()
  })

  it('never calls the highest minute a peak', () => {
    for (const r of [used(900, 1000), used(100, 1000), used(100, null)])
      expect(memoryHint(r, HOST_16G)?.text).not.toMatch(/peak/i)
  })
})

describe('the sort', () => {
  const a = row({ serviceName: 'api', now: { cpu: 30, memBytes: 300 * MB } })
  const b = row({ serviceName: 'cms', projectName: 'Blog', now: { cpu: 5, memBytes: 500 * MB } })
  const stopped = row({ serviceName: 'old', now: null, desiredState: 'stopped' })
  const c = row({ serviceName: 'web', now: { cpu: 5, memBytes: 100 * MB } })
  const names = (rows: ResourceRow[]) => rows.map((r) => r.serviceName)

  it('puts the heaviest memory first by default', () => {
    expect(DEFAULT_SORT).toEqual({ key: 'memory', dir: 'desc' })
    expect(names(sortRows([c, stopped, a, b], DEFAULT_SORT))).toEqual(['cms', 'api', 'web', 'old'])
  })

  it('keeps rows with nothing in the column last either way round', () => {
    expect(names(sortRows([stopped, c, a, b], { key: 'memory', dir: 'asc' }))).toEqual([
      'web',
      'api',
      'cms',
      'old',
    ])
    // no limit is nothing to compare
    const limited = row({ serviceName: 'db', limits: { cpus: 2, memoryMb: 512 } })
    expect(names(sortRows([a, limited], { key: 'cpuLimit', dir: 'asc' }))).toEqual(['db', 'api'])
  })

  it('breaks ties by project, then service, A to Z', () => {
    // cms (Blog) and web (Shop) both use 5%
    expect(names(sortRows([c, b, a], { key: 'cpu', dir: 'desc' }))).toEqual(['api', 'cms', 'web'])
    expect(names(sortRows([c, b, a], { key: 'cpu', dir: 'asc' }))).toEqual(['cms', 'web', 'api'])
  })

  it('sorts the service column by name, and a new column starts largest first', () => {
    expect(names(sortRows([c, a, b], { key: 'service', dir: 'asc' }))).toEqual(['api', 'cms', 'web'])
    expect(nextSort(DEFAULT_SORT, 'memory')).toEqual({ key: 'memory', dir: 'asc' })
    expect(nextSort(DEFAULT_SORT, 'cpu')).toEqual({ key: 'cpu', dir: 'desc' })
    expect(nextSort(DEFAULT_SORT, 'service')).toEqual({ key: 'service', dir: 'asc' })
  })
})

describe('the totals row', () => {
  it('adds up what runs now, and the memory limits of what is meant to run', () => {
    const rows = [
      row({ now: { cpu: 12.5, memBytes: 300 * MB }, limits: { cpus: 1, memoryMb: 512 } }),
      row({ now: { cpu: 2.5, memBytes: 100 * MB }, limits: { cpus: null, memoryMb: null } }),
      // stopped: takes nothing, its limit included
      row({ now: null, desiredState: 'stopped', limits: { cpus: null, memoryMb: 4096 } }),
      // crashed but meant to run: its limit counts
      row({ now: null, limits: { cpus: null, memoryMb: 1024 } }),
      // never deployed
      row({ now: null, limits: null }),
    ]
    expect(resourceTotals(rows, HOST_16G)).toEqual({
      cpu: 15,
      memBytes: 400 * MB,
      limitMb: 1536,
      withoutLimit: 1,
      over: false,
    })
  })

  it("says when the limits add up to more than the server's memory, and not while its size is unknown", () => {
    const rows = [used(1, 3072), used(1, 2048)]
    expect(resourceTotals(rows, { cpus: 2, memoryBytes: 4 * GB }).over).toBe(true)
    expect(resourceTotals(rows, { cpus: 2, memoryBytes: 5 * GB }).over).toBe(false)
    expect(resourceTotals(rows, null).over).toBe(false)
  })
})

describe('the bars and numbers', () => {
  it('fill to the share of the limit, at most full, and are none without a limit', () => {
    expect(memoryShare(256 * MB, 512)).toBe(0.5)
    expect(memoryShare(600 * MB, 512)).toBe(1)
    expect(memoryShare(256 * MB, null)).toBeNull()
    expect(fraction(3, 0)).toBeNull()
    expect(fraction(200, 800)).toBe(0.25)
  })

  it('show CPU as a percentage of one core with one decimal, like the Metrics tab', () => {
    expect(cpuText(12.345)).toBe('12.3%')
    expect(cpuText(0)).toBe('0.0%')
  })
})
