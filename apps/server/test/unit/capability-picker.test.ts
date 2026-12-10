import { advancedSchema, defaultSpec, type ServiceSpec, sameSpec } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import {
  type CapList,
  capabilityGroups,
  capChip,
  capMatch,
  noneText,
  riskSentence,
  toggleCap,
  UNKNOWN_CAP,
} from '../../../web/src/lib/capabilities.ts'

// What the Advanced section's capability pickers offer (apps/web/src/lib/capabilities.ts): the groups and their order
// for Add and Drop, the search over names and what each allows, typed names the catalog lacks, and picks that keep
// stored names as they are. A pure module of the web app; it is tested here because the unit project runs
// apps/server/test/unit and packages/*/test.

const groups = (list: CapList, over: { chosen?: string[]; other?: string[]; search?: string } = {}) =>
  capabilityGroups({ list, chosen: over.chosen ?? [], other: over.other ?? [], search: over.search ?? '' })
const outline = (list: CapList, over: Parameters<typeof groups>[1] = {}) =>
  groups(list, over).map((g) => [g.id, g.heading])
const names = (list: CapList, over: Parameters<typeof groups>[1] = {}) =>
  groups(list, over).flatMap((g) => g.choices.map((c) => c.name))

describe('the Add list', () => {
  it('offers what Docker does not grant first, then its defaults (which change nothing), then ALL', () => {
    expect(outline('add')).toEqual([
      ['extra', 'Not granted by default'],
      ['defaults', 'Granted by default: adding one changes nothing'],
      ['all', 'Every capability'],
    ])
    const [extra, defaults] = groups('add')
    expect(extra?.choices).toHaveLength(27)
    expect(defaults?.choices).toHaveLength(14)
    // by name within a group
    expect(extra?.choices.slice(0, 3).map((c) => c.name)).toEqual([
      'AUDIT_CONTROL',
      'AUDIT_READ',
      'BLOCK_SUSPEND',
    ])
  })

  it('offers the defaults first once Drop capabilities has ALL: they are the ones to add back', () => {
    expect(outline('add', { other: ['all'] })).toEqual([
      ['defaults', "Docker's defaults, which Drop ALL takes away"],
      ['extra', 'Not granted by default'],
      ['all', 'Every capability'],
    ])
  })

  it('shows the risk of a dangerous one, and ALL as every capability', () => {
    const admin = groups('add')
      .flatMap((g) => g.choices)
      .find((c) => c.name === 'NET_ADMIN')
    expect(admin).toMatchObject({
      known: true,
      summary: 'Change network settings: interfaces, routes, firewall rules, VPN tunnels',
      chosen: false,
    })
    expect(admin?.risk).toMatch(/^in host network mode/)
    const all = groups('add').find((g) => g.id === 'all')?.choices[0]
    expect(all).toMatchObject({ name: 'ALL', summary: 'Every capability at once' })
    expect(all?.risk).toBeTruthy()
  })
})

describe('the Drop list', () => {
  it('offers ALL first, then the defaults, then the rest, which dropping changes nothing', () => {
    expect(outline('drop')).toEqual([
      ['all', 'Every capability'],
      ['defaults', 'Granted by default'],
      ['extra', 'Not granted by default: dropping one changes nothing'],
    ])
    const all = groups('drop')[0]?.choices[0]
    expect(all).toMatchObject({
      name: 'ALL',
      summary: 'Drop every capability: the container gets only those under Add capabilities',
      risk: null,
    })
  })

  it('says no risk, as dropping takes power away', () => {
    expect(
      groups('drop')
        .flatMap((g) => g.choices)
        .every((c) => c.risk === null),
    ).toBe(true)
  })

  it('counts the rest once Add capabilities has ALL: then dropping one takes it away', () => {
    expect(outline('drop', { other: ['ALL'] })[2]).toEqual(['extra', 'Not granted by default'])
  })
})

describe('the search', () => {
  it('finds a capability by its name under any spelling, the name itself first', () => {
    expect(names('add', { search: 'net admin' })[0]).toBe('NET_ADMIN')
    expect(names('add', { search: 'cap_net_admin' })).toEqual(['NET_ADMIN'])
    expect(names('add', { search: 'SYS_' }).every((n) => n.startsWith('SYS_'))).toBe(true)
    // "admin" is in three names; each group sorted by name
    expect(names('add', { search: 'admin' })).toEqual(['MAC_ADMIN', 'NET_ADMIN', 'SYS_ADMIN'])
  })

  it('finds one by the start of the words of what it allows', () => {
    expect(names('add', { search: 'clock' })).toEqual(['SYS_TIME'])
    expect(names('add', { search: 'port' })).toContain('NET_BIND_SERVICE')
    expect(names('add', { search: 'debug' })).toEqual(['SYS_PTRACE'])
    expect(names('add', { search: 'firewall' })).toEqual(['NET_ADMIN'])
    // every word must match, in the name or the line
    expect(names('add', { search: 'net firewall' })).toEqual(['NET_ADMIN'])
    expect(names('add', { search: 'clock firewall' })).toEqual([])
  })

  it('ranks a match in the name above one in the line', () => {
    expect(capMatch('NET_RAW', 'Send raw network packets', 'NET_RAW')).toBe(0)
    expect(capMatch('NET_RAW', 'Send raw network packets', 'net')).toBe(1)
    expect(capMatch('NET_RAW', 'Send raw network packets', 'raw')).toBe(2)
    expect(capMatch('NET_RAW', 'Send raw network packets', 'packets')).toBe(3)
    expect(capMatch('NET_RAW', 'Send raw network packets', 'clock')).toBeNull()
    expect(capMatch('NET_RAW', 'Send raw network packets', '  ')).toBe(0)
    const matched = groups('add', { search: 'net' })
      .find((g) => g.id === 'extra')
      ?.choices.map((c) => c.name)
    // NET_* by name before what only says "network" (none here), each by name
    expect(matched?.slice(0, 2)).toEqual(['NET_ADMIN', 'NET_BROADCAST'])
  })

  it('offers a typed name the catalog lacks, as unknown, if the spec takes it', () => {
    const typed = groups('add', { search: 'cap_future_thing' }).find((g) => g.id === 'typed')
    expect(typed).toEqual({
      id: 'typed',
      heading: 'Unknown to Space station',
      choices: [{ name: 'FUTURE_THING', known: false, summary: UNKNOWN_CAP, risk: null, chosen: false }],
    })
    // not for a known name, nor for text the spec refuses
    expect(groups('add', { search: 'net_admin' }).some((g) => g.id === 'typed')).toBe(false)
    expect(groups('add', { search: 'future-thing' })).toEqual([])
    expect(groups('drop', { search: 'two words' }).some((g) => g.id === 'typed')).toBe(false)
    // nor while it is still the start of a known one
    expect(groups('add', { search: 'SYS_' }).some((g) => g.id === 'typed')).toBe(false)
    expect(groups('drop', { search: 'al' }).some((g) => g.id === 'typed')).toBe(false)
    expect(groups('add', { search: 'SYS_X' }).at(-1)?.choices[0]?.name).toBe('SYS_X')
    // a plain word that finds something is a search; written as a name, it is offered as one too
    expect(groups('add', { search: 'clock' }).some((g) => g.id === 'typed')).toBe(false)
    expect(names('add', { search: 'CLOCK' })).toEqual(['SYS_TIME', 'CLOCK'])
    expect(names('add', { search: 'gadget' })).toEqual(['GADGET'])
    // a stored unknown one, typed again, is ticked
    expect(
      groups('drop', { search: 'future_thing', chosen: ['FUTURE_THING'] }).at(-1)?.choices[0]?.chosen,
    ).toBe(true)
  })

  it('offers ALL for a typed CAP_ALL, which the spec refuses: Docker knows every capability only as ALL', () => {
    for (const search of ['CAP_ALL', 'cap_all'])
      for (const list of ['add', 'drop'] as const) {
        expect(outline(list, { search })).toEqual([['all', 'Every capability']])
        expect(names(list, { search })).toEqual(['ALL'])
      }
    const picked = toggleCap([], names('add', { search: 'CAP_ALL' })[0] ?? '')
    expect(picked).toEqual(['ALL'])
    expect(advancedSchema.safeParse({ capAdd: picked, capDrop: picked }).success).toBe(true)
  })
})

describe('picks', () => {
  it('tick what the list has, under any spelling', () => {
    const chosen = groups('add', { chosen: ['CAP_NET_ADMIN', 'SYS_TIME'] })
      .flatMap((g) => g.choices)
      .filter((c) => c.chosen)
      .map((c) => c.name)
    expect(chosen.sort()).toEqual(['NET_ADMIN', 'SYS_TIME'])
  })

  it('add a name at the end, and take one out under every spelling, leaving the rest as stored', () => {
    expect(toggleCap(['CAP_SYS_TIME', 'FUTURE_CAP'], 'NET_ADMIN')).toEqual([
      'CAP_SYS_TIME',
      'FUTURE_CAP',
      'NET_ADMIN',
    ])
    expect(toggleCap(['CAP_NET_ADMIN', 'SYS_TIME', 'NET_ADMIN'], 'NET_ADMIN')).toEqual(['SYS_TIME'])
    expect(toggleCap(['FUTURE_CAP'], 'FUTURE_CAP')).toEqual([])
  })

  it('that untick a name and tick it again move it to the end, which stages nothing', () => {
    const stored = ['NET_ADMIN', 'SYS_TIME']
    const again = toggleCap(toggleCap(stored, 'NET_ADMIN'), 'NET_ADMIN')
    expect(again).toEqual(['SYS_TIME', 'NET_ADMIN'])
    // what the Advanced section's dirty check and the server's draft check (sameSpec) compare
    const base = defaultSpec({ type: 'image', image: 'nginx:alpine' })
    const withCaps = (capAdd: string[]): ServiceSpec => ({ ...base, advanced: { ...base.advanced, capAdd } })
    expect(sameSpec(withCaps(stored), withCaps(again))).toBe(true)
  })

  it('show as stored, with what the catalog knows of them', () => {
    expect(capChip('CAP_NET_ADMIN', 'add')).toMatchObject({ name: 'CAP_NET_ADMIN', known: true })
    expect(capChip('CAP_NET_ADMIN', 'add').risk).toBeTruthy()
    expect(capChip('CAP_NET_ADMIN', 'drop').risk).toBeNull()
    expect(capChip('FUTURE_CAP', 'add')).toEqual({
      name: 'FUTURE_CAP',
      known: false,
      summary: UNKNOWN_CAP,
      risk: null,
    })
    expect(capChip('ALL', 'drop').summary).toMatch(/^Drop every capability/)
  })

  it('say what an empty list leaves the container, which Drop ALL, Add ALL and privileged mode change', () => {
    expect(noneText('add', [], false)).toBe("None beyond Docker's defaults")
    expect(noneText('drop', [], false)).toBe("None: Docker's defaults stay")
    expect(noneText('add', ['all'], false)).toBe('None: with Drop ALL, the container has no capabilities')
    expect(noneText('drop', ['CAP_NET_ADMIN', 'ALL'], false)).toBe(
      'None: with Add ALL, the container has every capability',
    )
    for (const list of ['add', 'drop'] as const)
      expect(noneText(list, ['ALL'], true)).toBe('None: privileged mode gives the container every capability')
  })

  it('say a risk as a sentence of its own', () => {
    expect(riskSentence('in host network mode …')).toBe('In host network mode …')
    expect(riskSentence('BPF programs …')).toBe('BPF programs …')
  })
})
