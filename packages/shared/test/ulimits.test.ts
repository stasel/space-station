import { describe, expect, it } from 'vitest'
import {
  chooseStrategy,
  defaultSpec,
  describeNewService,
  describeUlimit,
  diffSpecs,
  type ServiceSpec,
  sameSpec,
  serviceSpecSchema,
  specSectionSchema,
  specWarnings,
  type Ulimit,
  ulimitIssues,
  ulimitsSchema,
} from '../src/index.ts'

// Any of Docker's ulimits, soft and hard, -1 for unlimited except open files.

const source = { type: 'image', image: 'postgres:18' } as const
const spec = (ulimits: Ulimit[], over: Partial<ServiceSpec['resources']> = {}): ServiceSpec => {
  const base = defaultSpec(source)
  return { ...base, resources: { ...base.resources, ulimits, ...over } }
}
const nproc = (soft: number, hard = soft): Ulimit => ({ name: 'nproc', soft, hard })
const nofile = (soft: number, hard = soft): Ulimit => ({ name: 'nofile', soft, hard })
const memlock = (soft: number, hard = soft): Ulimit => ({ name: 'memlock', soft, hard })

/** The messages of a failed parse, as "path: message". */
const errors = (list: unknown): string[] => {
  const r = ulimitsSchema.safeParse(list)
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
}

describe('the ulimits schema', () => {
  it('takes any of the names Docker knows, soft and hard, with -1 for unlimited', () => {
    const list: Ulimit[] = [
      nproc(1024, 2048),
      memlock(-1),
      { name: 'core', soft: 0, hard: -1 },
      { name: 'stack', soft: 8_388_608, hard: 8_388_608 },
      nofile(1024, 1_048_576),
      { name: 'rtprio', soft: 99, hard: 99 },
    ]
    expect(ulimitsSchema.parse(list)).toEqual(list)
    expect(errors([{ name: 'files', soft: 1, hard: 1 }])).toEqual([expect.stringMatching(/^0\.name: /)])
  })

  it('wants the soft limit at most the hard one, -1 being the highest', () => {
    expect(errors([nproc(2048, 1024)])).toEqual(['0.soft: The soft limit cannot be above the hard limit'])
    expect(errors([nproc(-1, 1024)])).toEqual(['0.soft: The soft limit cannot be above the hard limit'])
    expect(errors([nproc(1024, -1), memlock(0, -1), { name: 'core', soft: -1, hard: -1 }])).toEqual([])
  })

  it('wants whole numbers from -1 up', () => {
    expect(errors([nproc(1.5, 2)])).toEqual(['0.soft: Enter a whole number, or -1 for unlimited'])
    expect(errors([nproc(-2, 10)])).toEqual(['0.soft: Enter a whole number, or -1 for unlimited'])
    expect(errors([nproc(1, 2 ** 53)])).toEqual(['0.hard: Enter a whole number, or -1 for unlimited'])
  })

  it('keeps open files at 64 to 1048576, never unlimited', () => {
    expect(errors([nofile(64, 1_048_576)])).toEqual([])
    expect(errors([nofile(-1)])).toEqual([
      '0.soft: Open files cannot be unlimited; enter 64 to 1048576',
      '0.hard: Open files cannot be unlimited; enter 64 to 1048576',
    ])
    expect(errors([nofile(63, 1024)])).toEqual(['0.soft: Enter 64 to 1048576'])
    expect(errors([nofile(1024, 1_048_577)])).toEqual(['0.hard: Enter 64 to 1048576'])
  })

  it('lists a name once', () => {
    expect(errors([nproc(10), memlock(-1), nproc(20)])).toEqual(['2.name: Ulimit nproc is listed twice'])
  })

  it('tells the editor what is wrong with a field that holds no number', () => {
    expect(ulimitIssues(nproc(Number.NaN, 10))).toEqual([
      { field: 'soft', message: 'Enter a whole number, or -1 for unlimited' },
    ])
    expect(ulimitIssues(nofile(1024, Number.NaN))).toEqual([
      { field: 'hard', message: 'Enter 64 to 1048576' },
    ])
    expect(ulimitIssues(nproc(10, 20))).toEqual([])
  })

  it('reaches the full spec and the resources section', () => {
    const bad = { ...spec([]), resources: { ...spec([]).resources, ulimits: [nproc(5, 1)] } }
    expect(serviceSpecSchema.safeParse(bad).success).toBe(false)
    expect(
      specSectionSchema.safeParse({ section: 'resources', value: { ulimits: [nproc(1), nproc(2)] } }).success,
    ).toBe(false)
    expect(defaultSpec(source).resources.ulimits).toEqual([])
  })
})

describe('ulimits in the review', () => {
  it('lists each ulimit added, changed or removed, as needing a new container', () => {
    const before = spec([nproc(1024, 2048), nofile(65536), { name: 'core', soft: 0, hard: 0 }])
    const after = spec([memlock(-1), nofile(1024, 65536), nproc(-1)])
    expect(diffSpecs(before, after)).toEqual([
      {
        section: 'resources',
        label: 'Ulimit core',
        kind: 'removed',
        before: '0',
        after: null,
        impact: 'restart',
      },
      {
        section: 'resources',
        label: 'Ulimit memlock',
        kind: 'added',
        before: null,
        after: 'unlimited',
        impact: 'restart',
      },
      {
        section: 'resources',
        label: 'Open files limit',
        kind: 'changed',
        before: '65536',
        after: '1024 soft, 65536 hard',
        impact: 'restart',
      },
      {
        section: 'resources',
        label: 'Ulimit nproc',
        kind: 'changed',
        before: '1024 soft, 2048 hard',
        after: 'unlimited',
        impact: 'restart',
      },
    ])
    expect(chooseStrategy(true, after)).toBe('start-first')
  })

  it('describes the values of a ulimit', () => {
    expect(describeUlimit(nproc(512))).toBe('512')
    expect(describeUlimit(nproc(-1))).toBe('unlimited')
    expect(describeUlimit(nproc(512, -1))).toBe('512 soft, unlimited hard')
  })

  it('ignores the order of the ulimits', () => {
    const a = spec([nproc(10), memlock(-1), nofile(4096)])
    const b = spec([nofile(4096), nproc(10), memlock(-1)])
    expect(diffSpecs(a, b)).toEqual([])
    expect(sameSpec(a, b)).toBe(true)
    expect(sameSpec(a, spec([nproc(10), memlock(-1)]))).toBe(false)
  })

  it('lists the ulimits of a new service with its other resources, by name', () => {
    const s = spec([nproc(512, 1024), memlock(-1), nofile(65536)], { pidsLimit: 200, shmSizeMb: 256 })
    expect(describeNewService(s).map((c) => [c.section, c.label, c.after])).toEqual([
      ['source', 'Source', 'postgres:18'],
      ['resources', 'Process limit', '200'],
      ['resources', 'Ulimit memlock', 'unlimited'],
      ['resources', 'Open files limit', '65536'],
      ['resources', 'Ulimit nproc', '512 soft, 1024 hard'],
      ['resources', '/dev/shm size', '256 MB'],
    ])
  })

  it('warns about a very low open-files or locked-memory limit', () => {
    const warnings = (list: Ulimit[]) => specWarnings(spec(list)).map((w) => [w.path, w.message])
    expect(warnings([nofile(256, 4096), memlock(64)])).toEqual([
      [
        'resources.ulimits',
        'Open files limit 256 is below Docker\'s default of 1024: servers may fail with "Too many open files"',
      ],
      [
        'resources.ulimits',
        'Ulimit memlock counts bytes: 64 is less than 64 KB, too little for programs that lock memory',
      ],
    ])
    expect(warnings([nofile(1024, 4096), memlock(0), nproc(10)])).toEqual([])
    expect(warnings([memlock(-1)])).toEqual([])
  })
})
