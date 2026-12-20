import { describe, expect, it } from 'vitest'
import {
  defaultSpec,
  dependenciesOf,
  dependencyGraph,
  dependencyLoop,
  dependencyPath,
  dependencyProblems,
  dependentsOf,
  describeNewService,
  diffSpecs,
  directDependents,
  sameSpec,
  serviceSpecObject,
  serviceSpecSchema,
  specSectionSchema,
} from '../src/index.ts'

// Depends on: the graph helpers (dependencies.ts), the spec field and its diff.

const graphOf = (edges: Record<string, string[]>) =>
  dependencyGraph(Object.entries(edges).map(([slug, dependsOn]) => ({ slug, dependsOn })))

describe('dependencyGraph', () => {
  it('leaves out the service itself, unknown services and repeats', () => {
    const g = graphOf({ api: ['db', 'api', 'gone', 'db'], db: [] })
    expect(g.get('api')).toEqual(['db'])
    expect(g.get('db')).toEqual([])
  })
})

describe('dependenciesOf', () => {
  // web → api → (db, cache); cache → db
  const g = graphOf({ web: ['api'], api: ['db', 'cache'], cache: ['db'], db: [], other: [] })

  it('lists what a service needs, directly or through others, each after what it needs', () => {
    const order = dependenciesOf(g, 'web')
    expect(order.sort()).toEqual(['api', 'cache', 'db'])
    const at = (s: string) => dependenciesOf(g, 'web').indexOf(s)
    expect(at('db')).toBeLessThan(at('cache'))
    expect(at('cache')).toBeLessThan(at('api'))
  })

  it('is empty for a service that needs nothing', () => {
    expect(dependenciesOf(g, 'db')).toEqual([])
    expect(dependenciesOf(g, 'unknown')).toEqual([])
  })

  it('ends on a loop someone stored', () => {
    const loop = graphOf({ a: ['b'], b: ['a'] })
    expect(dependenciesOf(loop, 'a')).toEqual(['b'])
  })
})

describe('dependentsOf', () => {
  const g = graphOf({ web: ['api'], worker: ['db'], api: ['db', 'cache'], cache: ['db'], db: [] })

  it('lists what needs a service, directly or through others, each before what it needs', () => {
    const order = dependentsOf(g, 'db')
    expect([...order].sort()).toEqual(['api', 'cache', 'web', 'worker'])
    const at = (s: string) => order.indexOf(s)
    expect(at('web')).toBeLessThan(at('api'))
    expect(at('api')).toBeLessThan(at('cache'))
  })

  it('is empty for a service nothing needs', () => {
    expect(dependentsOf(g, 'web')).toEqual([])
  })

  it('finds the direct ones apart', () => {
    expect(directDependents(g, 'db').sort()).toEqual(['api', 'cache', 'worker'])
  })
})

describe('dependencyPath and dependencyLoop', () => {
  const g = graphOf({ web: ['api'], api: ['db'], db: [] })

  it('finds the shortest way along what services depend on', () => {
    expect(dependencyPath(g, 'web', 'db')).toEqual(['web', 'api', 'db'])
    expect(dependencyPath(g, 'db', 'web')).toBeNull()
  })

  it('says the loop a new dependency would close', () => {
    expect(dependencyLoop(g, 'db', 'web')).toEqual(['db', 'web', 'api', 'db'])
    expect(dependencyLoop(g, 'db', 'db')).toEqual(['db', 'db'])
    expect(dependencyLoop(g, 'web', 'db')).toBeNull()
  })
})

describe('dependencyProblems', () => {
  const slugs = new Set(['web', 'api', 'db'])
  const g = graphOf({ web: ['api'], api: [], db: [] })

  it('accepts services of the project that close no loop', () => {
    expect(dependencyProblems('api', ['db'], slugs, g)).toEqual([])
  })

  it('refuses the service itself and a service the project does not have', () => {
    expect(dependencyProblems('api', ['api', 'gone'], slugs, g)).toEqual([
      'A service cannot depend on itself',
      'Depends on gone, which is not a service of this project',
    ])
  })

  it('refuses a loop, and says it', () => {
    expect(dependencyProblems('api', ['web'], slugs, g)).toEqual([
      'Depends on web, which needs api: api → web → api is a loop',
    ])
  })
})

describe('the spec field', () => {
  const base = defaultSpec({ type: 'image', image: 'nginx:1' })

  it('parses a spec stored before it with none', () => {
    const { dependsOn: _omit, ...old } = base
    expect(serviceSpecObject.parse(old).dependsOn).toEqual([])
  })

  it('refuses a service listed twice, and a name that is no slug', () => {
    expect(serviceSpecSchema.safeParse({ ...base, dependsOn: ['db', 'db'] }).success).toBe(false)
    expect(serviceSpecSchema.safeParse({ ...base, dependsOn: ['Not A Slug'] }).success).toBe(false)
    expect(serviceSpecSchema.safeParse({ ...base, dependsOn: ['db', 'cache'] }).success).toBe(true)
  })

  it('is a section the sheet stages', () => {
    expect(specSectionSchema.safeParse({ section: 'dependsOn', value: ['db'] }).success).toBe(true)
  })

  it('is a live change, and its order is no change', () => {
    const next = { ...base, dependsOn: ['db', 'cache'] }
    expect(diffSpecs(base, next)).toEqual([
      {
        section: 'dependsOn',
        label: 'Depends on',
        kind: 'changed',
        before: '–',
        after: 'cache, db',
        impact: 'live',
      },
    ])
    expect(sameSpec(next, { ...base, dependsOn: ['cache', 'db'] })).toBe(true)
    expect(sameSpec(next, base)).toBe(false)
  })

  it('is listed for a new service', () => {
    const changes = describeNewService({ ...base, dependsOn: ['db'] })
    expect(changes).toContainEqual(
      expect.objectContaining({ section: 'dependsOn', kind: 'added', after: 'db' }),
    )
  })
})
