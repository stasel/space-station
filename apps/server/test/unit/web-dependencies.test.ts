import { describe, expect, it } from 'vitest'
import {
  cascadeText,
  dependencyChoices,
  loopText,
  neededBy,
  type ProjectService,
  type ServiceLink,
} from '../../../web/src/lib/dependencies.ts'
import { listText } from '../../../web/src/lib/format.ts'

// The Depends on picker's choices and the cascade dialogs' words (apps/web/src/lib/dependencies.ts).

const svc = (slug: string, name = slug, pendingDelete = 0): ProjectService => ({
  id: `id-${slug}`,
  slug,
  name,
  pendingDelete,
})
const link = (from: string, to: string, over: Partial<ServiceLink> = {}): ServiceLink => ({
  from: `id-${from}`,
  to: `id-${to}`,
  dependsOn: true,
  references: false,
  ...over,
})

describe('dependencyChoices', () => {
  const services = [svc('web', 'Web'), svc('api', 'API'), svc('db', 'Postgres'), svc('cache', 'Redis')]

  it('offers the other services, the referenced ones first, then by name', () => {
    const choices = dependencyChoices({
      self: svc('api', 'API'),
      services,
      links: [link('api', 'db', { dependsOn: false, references: true })],
      chosen: [],
    })
    expect(choices.map((c) => [c.slug, c.referenced])).toEqual([
      ['db', true],
      ['cache', false],
      ['web', false],
    ])
  })

  it('cannot pick a service that depends on this one, directly or through others', () => {
    const choices = dependencyChoices({
      self: svc('db', 'Postgres'),
      services,
      links: [link('web', 'api'), link('api', 'db')],
      chosen: [],
    })
    const why = Object.fromEntries(choices.map((c) => [c.slug, c.unavailable]))
    expect(why).toEqual({
      api: 'API depends on this service',
      web: 'Web depends on this service through API',
      cache: null,
    })
  })

  it('reads the list as edited for this service, and can always take a chosen one out', () => {
    const choices = dependencyChoices({
      self: svc('api'),
      services: [svc('api'), svc('db', 'db', 1)],
      links: [],
      chosen: ['db'],
    })
    expect(choices).toEqual([{ slug: 'db', name: 'db', chosen: true, referenced: false, unavailable: null }])
    const fresh = dependencyChoices({
      self: svc('api'),
      services: [svc('api'), svc('db', 'db', 1)],
      links: [],
      chosen: [],
    })
    expect(fresh[0]?.unavailable).toBe('Staged for deletion')
  })

  it('narrows by name or slug', () => {
    const choices = dependencyChoices({ self: svc('web'), services, links: [], chosen: [], search: 'post' })
    expect(choices.map((c) => c.slug)).toEqual(['db'])
  })
})

describe('loopText and neededBy', () => {
  const services = [svc('web', 'Web'), svc('api', 'API'), svc('db', 'Postgres')]

  it('says no loop when there is none', () => {
    expect(loopText(svc('web', 'Web'), svc('db', 'Postgres'), services, [link('api', 'db')], [])).toBeNull()
  })

  it('names the services that depend on this one, by name', () => {
    expect(
      neededBy(svc('db'), services, [
        link('web', 'db'),
        link('api', 'db'),
        link('api', 'web', { dependsOn: false }),
      ]),
    ).toEqual(['API', 'Web'])
  })
})

describe('cascadeText', () => {
  it('says what happens around the list of one service', () => {
    expect(cascadeText('start', 'web', [{}])).toEqual({
      title: 'Start web?',
      lead: 'web depends on this service, which is stopped and starts first:',
      after: 'web starts once it passes its health check.',
      confirmLabel: 'Start 2 services',
    })
    expect(cascadeText('stop', 'db', [{}])).toEqual({
      title: 'Stop db?',
      lead: 'This service depends on db and stops first:',
      after: 'It stays stopped until you start it.',
      confirmLabel: 'Stop 2 services',
    })
  })

  it('and of several, in the order they go', () => {
    expect(cascadeText('start', 'web', [{}, {}])).toMatchObject({
      lead: 'web depends on these services, which are stopped and start first, in this order:',
      after: 'Each starts once the one before it passes its health check, and web starts last.',
      confirmLabel: 'Start 3 services',
    })
    expect(cascadeText('stop', 'db', [{}, {}, {}])).toMatchObject({
      lead: 'These services depend on db and stop first, in this order:',
      after: 'They stay stopped until you start them.',
      confirmLabel: 'Stop 4 services',
    })
  })

  it('joins names', () => {
    expect(listText([])).toBe('')
    expect(listText(['a'])).toBe('a')
    expect(listText(['a', 'b'])).toBe('a and b')
    expect(listText(['a', 'b', 'c'])).toBe('a, b and c')
  })
})
