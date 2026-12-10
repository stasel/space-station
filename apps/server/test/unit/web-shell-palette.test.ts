import { describe, expect, it } from 'vitest'
import {
  ACTION_MIN_SCORE,
  type PaletteEntry,
  type PaletteGroup,
  PROJECT_SETTINGS_WORDS,
  paletteScore,
  rankGroups,
} from '../../../web/src/lib/palette-score.ts'

// The command palette's search (apps/web/src/components/command-palette.tsx): which entries match and in which order.
// cmdk highlights the first entry of the list for Enter, so the order decides what Enter runs. A pure function of the
// web app, tested here because the unit project runs apps/server/test/unit.

/** The palette's entry for the Domains page's Space station address section, as it builds it. */
const ADDRESS: PaletteEntry = {
  value: 'page:/domains#space-station-address',
  keywords: ['Space station address', 'own hostname dns name subdomain domain https url'],
  action: true,
}

/**
 * The palette's groups as it builds them, on a project page (`here`) or not, with a few projects, services (unless
 * they haven't loaded yet) and pages, the address section last among them.
 */
function palette(here: string | null, staged = false, loaded = true): PaletteGroup<PaletteEntry>[] {
  const actions: PaletteEntry[] = []
  if (here) {
    if (staged)
      actions.push({
        value: 'action:review',
        action: true,
        keywords: ['Review staged changes', 'deploy apply', here],
      })
    actions.push(
      { value: 'action:new-service', action: true, keywords: ['New service', 'add create', here] },
      {
        value: 'action:shared-variables',
        action: true,
        keywords: ['Shared variables', 'environment env', here],
      },
      {
        value: 'action:project-settings',
        action: true,
        keywords: ['Project settings', PROJECT_SETTINGS_WORDS, here],
      },
    )
  }
  actions.push(
    { value: 'action:new-project', action: true, keywords: ['New project', 'add create'] },
    { value: 'action:sign-out', action: true, keywords: ['Sign out', 'log out logout'] },
  )
  const projects = ['Alpha', 'Beta', 'Gamma'].map((name) => ({
    value: `project:${name.toLowerCase()}`,
    keywords: [name, name.toLowerCase()],
  }))
  const services = [
    ['redis', 'Beta'],
    ['db', 'Beta'],
    ['logto', 'Gamma'],
    ['web', 'Alpha'],
  ].map(([slug = '', project = '']) => ({ value: `service:${slug}`, keywords: [slug, slug, project] }))
  const pages: PaletteEntry[] = [
    ...['Projects', 'Domains', 'Networks', 'Volumes', 'Settings', 'System'].map((label) => ({
      value: `page:/${label.toLowerCase()}`,
      keywords: [label],
    })),
    ADDRESS,
  ]
  return [
    { heading: 'Actions', entries: actions },
    { heading: 'Projects', entries: projects },
    { heading: 'Services', entries: loaded ? services : [] },
    { heading: 'Pages', entries: pages },
  ]
}

const values = (groups: PaletteGroup<PaletteEntry>[]) => groups.flatMap((g) => g.entries.map((e) => e.value))
/** What Enter runs: the first entry of the list. */
const first = (groups: PaletteGroup<PaletteEntry>[]) => values(groups)[0]

describe('rankGroups', () => {
  it('puts the service, project or page named ahead of an action that merely contains the letters', () => {
    // a service's name on its project's page: not Shared variables ("redis" is in "shaRED varIableS")
    expect(first(rankGroups(palette('Beta'), 'redis'))).toBe('service:redis')
    // with staged changes: not Review ("deploy", "Beta"), however the letters line up
    expect(first(rankGroups(palette('Beta', true), 'db'))).toBe('service:db')
    expect(first(rankGroups(palette('Beta', true), 'vol'))).toBe('page:/volumes')
    // another project's name: not this project's Shared variables
    expect(first(rankGroups(palette('Gamma'), 'beta'))).toBe('project:beta')
    // pages: not New project ("NEw projecT"), not an action of the project
    expect(first(rankGroups(palette(null), 'net'))).toBe('page:/networks')
    expect(first(rankGroups(palette('Beta'), 'dom'))).toBe('page:/domains')
    expect(first(rankGroups(palette('Beta', true), 'set'))).toBe('page:/settings')
    // a service called like an action: never Sign out, which needs no confirmation
    expect(first(rankGroups(palette('Beta'), 'logto'))).toBe('service:logto')
  })

  it('orders the groups by their best match and the entries within a group by theirs', () => {
    const ranked = rankGroups(palette('Gamma'), 'beta')
    // the project Beta, then its services (they match on the project's name)
    expect(ranked.map((g) => g.heading)).toEqual(['Projects', 'Services'])
    expect(values(ranked)).toEqual(['project:beta', 'service:redis', 'service:db'])
  })

  it('still finds the actions by their words', () => {
    expect(first(rankGroups(palette('Beta'), 'sign out'))).toBe('action:sign-out')
    expect(first(rankGroups(palette('Beta'), 'logout'))).toBe('action:sign-out')
    // a word of it, after the service it starts
    expect(values(rankGroups(palette('Beta'), 'log'))).toEqual(['service:logto', 'action:sign-out'])
    expect(first(rankGroups(palette('Beta'), 'new serv'))).toBe('action:new-service')
    expect(first(rankGroups(palette('Beta'), 'env'))).toBe('action:shared-variables')
    expect(first(rankGroups(palette('Beta', true), 'deploy'))).toBe('action:review')
    // both New ones, in the order given, then a page with the letters ("NEtWorks")
    expect(values(rankGroups(palette('Beta'), 'new'))).toEqual([
      'action:new-service',
      'action:new-project',
      'page:/networks',
    ])
  })

  it("finds the project's settings by their name and by what they hold, after the pages named so", () => {
    for (const search of ['project settings', 'project set', 'rename', 'export', 'compose', 'delete'])
      expect(first(rankGroups(palette('Beta'), search)), search).toBe('action:project-settings')
    // the Settings page by its own name first, the project's settings after it
    expect(values(rankGroups(palette('Beta'), 'settings'))).toEqual([
      'page:/settings',
      'action:project-settings',
    ])
    expect(first(rankGroups(palette('Beta', true), 'set'))).toBe('page:/settings')
    expect(first(rankGroups(palette('Beta'), 'projects'))).toBe('page:/projects')
    // only on a project's page: elsewhere there is no project to open the settings of
    expect(values(rankGroups(palette(null), 'project settings'))).not.toContain('action:project-settings')
  })

  it("finds the project's network settings, after the Networks page when the search names it", () => {
    for (const search of ['subnet', 'gateway', 'project network', 'project subnet'])
      expect(first(rankGroups(palette('Beta'), search)), search).toBe('action:project-settings')
    // the Networks page lists shared networks only: the project's own network is on its settings page
    expect(values(rankGroups(palette('Beta'), 'network')).slice(0, 2)).toEqual([
      'page:/networks',
      'action:project-settings',
    ])
    expect(first(rankGroups(palette(null), 'net'))).toBe('page:/networks')
    // the shared variables have their own action, which comes first
    expect(first(rankGroups(palette('Beta'), 'shared variables'))).toBe('action:shared-variables')
    expect(first(rankGroups(palette('Beta'), 'env'))).toBe('action:shared-variables')
  })

  it('leaves out an action the search only matches by stray letters, even when nothing else matches', () => {
    // before the services have loaded, or with no such service: nothing to run rather than Sign out
    expect(values(rankGroups(palette(null, false, false), 'logto'))).toEqual([])
    expect(values(rankGroups(palette('Beta'), 'xredis'))).toEqual([])
    const signOut = { value: 'action:sign-out', action: true, keywords: ['Sign out', 'log out logout'] }
    expect(paletteScore(signOut, 'logto')).toBe(0)
    // the same letters count for a project, service or page, which only goes somewhere
    expect(paletteScore({ ...signOut, action: false }, 'logto')).toBeGreaterThan(0)
    expect(paletteScore({ ...signOut, action: false }, 'logto')).toBeLessThan(ACTION_MIN_SCORE)
  })

  it('keeps everything in the order given for an empty search, without the empty groups', () => {
    const groups = palette(null)
    groups[2] = { heading: 'Services', entries: [] }
    for (const search of ['', '  ']) {
      const ranked = rankGroups(groups, search)
      expect(ranked.map((g) => g.heading)).toEqual(['Actions', 'Projects', 'Pages'])
      expect(first(ranked)).toBe('action:new-project')
    }
  })

  it("finds Space station's address by its words, the owner's among them, and only by them", () => {
    for (const search of ['address', 'hostname', 'own name', 'dns name', 'subdomain', 'space station'])
      expect(first(rankGroups(palette('Beta'), search)), search).toBe(ADDRESS.value)
    // "dns": the address first, then the Domains page, whose letters it has
    expect(values(rankGroups(palette(null), 'dns'))).toEqual([ADDRESS.value, 'page:/domains'])
    // the Domains page itself comes first for its name, the section after it
    for (const search of ['dom', 'domain'])
      expect(values(rankGroups(palette('Beta'), search)), search).toEqual(['page:/domains', ADDRESS.value])
    // its many letters match no stray search: not for the other pages, not for the New actions
    expect(values(rankGroups(palette(null), 'net'))).toEqual(['page:/networks'])
    expect(values(rankGroups(palette('Beta', true), 'set'))).not.toContain(ADDRESS.value)
    expect(values(rankGroups(palette('Beta'), 'vol'))).toEqual(['page:/volumes'])
  })

  it('ignores spaces around the search and the case of the letters', () => {
    expect(values(rankGroups(palette(null), '  NETWORKS '))).toEqual(['page:/networks'])
  })
})
