import { describe, expect, it } from 'vitest'
import {
  alignedBlock,
  draftChanged,
  draftOf,
  draftProblems,
  halvesDetailText,
  halvesText,
  listedAddresses,
  listedMarks,
  type NetworkDraft,
  noOverlap,
  SUBNET_PREFIXES,
  settingsOf,
  subnetPrefix,
  withPrefix,
} from '../../../web/src/lib/network-settings.ts'

// The subnet form's pure helpers (apps/web/src/lib/network-settings.ts): the Addresses toggle, the prefix select
// that mirrors the typed block, the "Use …" button of a block written from another address, the details beside the
// halves, when the form says nothing is in the way, and what the Networks page lists of each network (its addresses
// and marks). The server's side of the form is network-settings.test.ts.

const custom = (o: Partial<NetworkDraft> = {}): NetworkDraft => ({
  mode: 'custom',
  subnet: '10.20.0.0/24',
  gateway: '',
  ipRange: '',
  internal: false,
  ...o,
})

describe('the Addresses toggle', () => {
  it('is Custom for stored settings with a subnet, Automatic without', () => {
    expect(draftOf({ subnet: '10.20.0.0/24', gateway: '10.20.0.1' }).mode).toBe('custom')
    expect(draftOf({}).mode).toBe('auto')
    // Internal is not an address: a shared network's own, in either mode
    expect(draftOf({ internal: true })).toEqual({
      mode: 'auto',
      subnet: '',
      gateway: '',
      ipRange: '',
      internal: true,
    })
  })

  it('drops the subnet, the gateway and the IP range in Automatic, and keeps Internal', () => {
    const typed = custom({ gateway: '10.20.0.1', ipRange: '10.20.0.64/26', internal: true })
    expect(settingsOf({ ...typed, mode: 'auto' }, 'shared')).toEqual({ internal: true })
    expect(settingsOf({ ...typed, mode: 'auto' }, 'project')).toEqual({})
    expect(settingsOf(typed, 'shared')).toEqual({
      subnet: '10.20.0.0/24',
      gateway: '10.20.0.1',
      ipRange: '10.20.0.64/26',
      internal: true,
    })
    // switching to Automatic changes settings that had a subnet; the hidden fields are not checked
    expect(draftChanged({ ...typed, mode: 'auto' }, { subnet: '10.20.0.0/24' }, 'project')).toBe(true)
    expect(draftProblems({ ...custom({ subnet: 'nope' }), mode: 'auto' }, 'project', null)).toEqual([])
    // Custom with nothing typed is what Automatic is
    expect(draftChanged(custom({ subnet: '' }), {}, 'project')).toBe(false)
  })
})

describe('the prefix select', () => {
  it('offers /8 to /26', () => {
    expect(SUBNET_PREFIXES[0]).toBe(8)
    expect(SUBNET_PREFIXES.at(-1)).toBe(26)
    expect(SUBNET_PREFIXES).toHaveLength(19)
  })

  it('mirrors the prefix typed, and selects nothing for one it does not offer', () => {
    expect(subnetPrefix('10.20.0.0/24')).toBe(24)
    expect(subnetPrefix(' 10.20.0.0/8 ')).toBe(8)
    expect(subnetPrefix('10.20.0.0/26')).toBe(26)
    // the validator's message says what is wrong with these, not a select that seems to have fixed it
    for (const text of ['10.20.0.0/27', '10.20.0.0/4', '10.20.0.0', '', '10.20.0.0/024', '10.20.0.0/'])
      expect(subnetPrefix(text)).toBeNull()
    // the address part is not the select's business
    expect(subnetPrefix('nonsense/16')).toBe(16)
  })

  it('puts the picked prefix in place of the typed one, keeping the address', () => {
    expect(withPrefix('10.20.0.0/24', 16)).toBe('10.20.0.0/16')
    expect(withPrefix('10.20.0.0', 24)).toBe('10.20.0.0/24')
    expect(withPrefix(' 10.20.5.0/27 ', 22)).toBe('10.20.5.0/22')
    expect(withPrefix('', 24)).toBe('/24')
    // a picked prefix round-trips
    for (const n of SUBNET_PREFIXES) expect(subnetPrefix(withPrefix('10.0.0.0/24', n))).toBe(n)
  })
})

describe('the "Use …" button', () => {
  it('offers the block of a subnet written from another of its addresses', () => {
    expect(alignedBlock('10.20.0.5/24')).toBe('10.20.0.0/24')
    expect(alignedBlock('10.20.5.0/16')).toBe('10.20.0.0/16')
    expect(alignedBlock(' 172.18.3.0/12 ')).toBe('172.16.0.0/12')
  })

  it('offers nothing for an aligned block, a block of a size the rules refuse, or no block', () => {
    expect(alignedBlock('10.20.0.0/24')).toBeNull()
    expect(alignedBlock('10.20.0.5/27')).toBeNull()
    expect(alignedBlock('10.20.0.5/4')).toBeNull()
    expect(alignedBlock('10.20.0.5')).toBeNull()
    expect(alignedBlock('')).toBeNull()
  })
})

describe('the block in words', () => {
  it('keeps the halves line as it was', () => {
    expect(halvesText({ containers: '10.20.0.0/25', names: '10.20.0.128/25' })).toBe(
      'Containers: 10.20.0.0/25 · Private names: 10.20.0.128/25',
    )
  })

  it("adds the gateway, the range and the addresses containers can get from the containers' half", () => {
    // the half's own address, its broadcast and Docker's gateway (the first after it) are not a container's
    expect(halvesDetailText({ subnet: '10.20.0.0/24' }, 'project')).toBe(
      'Gateway 10.20.0.1 · Range 10.20.0.0/25 · 125 usable addresses',
    )
    expect(halvesDetailText({ subnet: '10.20.0.0/24', gateway: '10.20.0.100' }, 'project')).toBe(
      'Gateway 10.20.0.100 · Range 10.20.0.0/25 · 125 usable addresses',
    )
    // an IP range: what Docker hands out comes from it (the upper quarter ends at the half's broadcast address); the
    // gateway counts only when inside
    expect(halvesDetailText({ subnet: '10.20.0.0/24', ipRange: '10.20.0.64/26' }, 'shared')).toBe(
      'Gateway 10.20.0.1 · Range 10.20.0.64/26 · 63 usable addresses',
    )
    expect(
      halvesDetailText({ subnet: '10.20.0.0/24', gateway: '10.20.0.70', ipRange: '10.20.0.64/26' }, 'shared'),
    ).toBe('Gateway 10.20.0.70 · Range 10.20.0.64/26 · 62 usable addresses')
    expect(halvesDetailText({ subnet: '10.20.0.0/24', ipRange: '10.20.0.0/26' }, 'shared')).toBe(
      'Gateway 10.20.0.1 · Range 10.20.0.0/26 · 62 usable addresses',
    )
    expect(halvesDetailText({ subnet: '10.20.0.0/24', ipRange: '10.20.0.64/32' }, 'shared')).toBe(
      'Gateway 10.20.0.1 · Range 10.20.0.64/32 · 1 usable address',
    )
    // the smallest block: a /26 leaves 29 for containers
    expect(halvesDetailText({ subnet: '10.20.0.0/26' }, 'project')).toBe(
      'Gateway 10.20.0.1 · Range 10.20.0.0/27 · 29 usable addresses',
    )
  })

  it('says nothing without a subnet, or while the settings have an error', () => {
    expect(halvesDetailText({}, 'project')).toBeNull()
    expect(halvesDetailText({ subnet: '10.20.0.5/24' }, 'project')).toBeNull()
    expect(halvesDetailText({ subnet: '10.20.0.0/24', gateway: '10.20.0.129' }, 'project')).toBeNull()
    expect(halvesDetailText({ subnet: '10.20.0.0/24', ipRange: '10.20.0.128/26' }, 'shared')).toBeNull()
  })
})

describe('the positive state', () => {
  const overlap = {
    field: 'subnet' as const,
    level: 'error' as const,
    message: 'Overlaps the addresses of the project blog (10.20.0.0/16)',
  }

  it('shows once the server checked exactly what is typed and faults nothing about the subnet', () => {
    const draft = custom()
    expect(noOverlap(draft, 'project', { settings: { subnet: '10.20.0.0/24' }, problems: [] })).toBe(true)
    // not yet checked, or checked for another block
    expect(noOverlap(draft, 'project', null)).toBe(false)
    expect(noOverlap(draft, 'project', { settings: { subnet: '10.30.0.0/24' }, problems: [] })).toBe(false)
    // an overlap
    expect(noOverlap(draft, 'project', { settings: { subnet: '10.20.0.0/24' }, problems: [overlap] })).toBe(
      false,
    )
    // Docker could not be asked: nothing was checked against its networks
    const unchecked = {
      field: 'subnet' as const,
      level: 'warning' as const,
      message: "Not checked against Docker's networks: Docker is unavailable",
    }
    expect(noOverlap(draft, 'project', { settings: { subnet: '10.20.0.0/24' }, problems: [unchecked] })).toBe(
      false,
    )
    // a problem of another field is no overlap
    const gateway = { field: 'gateway' as const, level: 'error' as const, message: 'x' }
    expect(noOverlap(draft, 'project', { settings: { subnet: '10.20.0.0/24' }, problems: [gateway] })).toBe(
      true,
    )
  })

  it("does not count the rules' own warning, and never shows without a subnet or in Automatic", () => {
    // outside the private ranges: a warning of the rules, which the server repeats; no overlap all the same
    const outside = custom({ subnet: '100.64.0.0/24' })
    const [warning] = draftProblems(outside, 'project', null)
    expect(warning?.level).toBe('warning')
    expect(
      noOverlap(outside, 'project', {
        settings: { subnet: '100.64.0.0/24' },
        problems: warning ? [warning] : [],
      }),
    ).toBe(true)
    expect(noOverlap(custom({ subnet: '' }), 'project', { settings: {}, problems: [] })).toBe(false)
    expect(noOverlap({ ...custom(), mode: 'auto' }, 'project', { settings: {}, problems: [] })).toBe(false)
    // an error of the rules: never shown, whatever the server said
    expect(
      noOverlap(custom({ subnet: '10.20.0.5/24' }), 'project', {
        settings: { subnet: '10.20.0.5/24' },
        problems: [],
      }),
    ).toBe(false)
  })
})

describe("the Networks page's list", () => {
  const docker = (o: Partial<{ subnet: string | null; gateway: string | null; ours: boolean }> = {}) => ({
    subnet: '172.18.0.0/16',
    gateway: '172.18.0.1',
    ipRange: null,
    internal: false,
    ours: true,
    ...o,
  })
  const row = (
    settings: { subnet?: string; gateway?: string } = {},
    network: ReturnType<typeof docker> | null = null,
    names: ReturnType<typeof docker> | null = null,
  ) => ({
    settings,
    halves: settings.subnet ? { containers: '10.20.0.0/25', names: '10.20.0.128/25' } : null,
    state: { docker: { network, names } },
  })

  it("shows Docker's addresses while its network exists, whatever the settings say", () => {
    expect(
      listedAddresses(row({}, docker(), docker({ subnet: '172.19.0.0/16', gateway: '172.19.0.1' }))),
    ).toEqual({
      subnet: '172.18.0.0/16',
      detail: 'Gateway 172.18.0.1 · Private names 172.19.0.0/16',
      custom: false,
    })
    // settings saved since and not applied: still Docker's, and marked custom
    expect(listedAddresses(row({ subnet: '10.20.0.0/24' }, docker(), null))).toEqual({
      subnet: '172.18.0.0/16',
      detail: 'Gateway 172.18.0.1',
      custom: true,
    })
  })

  it("shows the settings' block before the network exists, or while the name is someone else's, else Automatic", () => {
    const settings = {
      subnet: '10.20.0.0/24',
      detail: 'Containers 10.20.0.0/25 · Private names 10.20.0.128/25',
      custom: true,
    }
    expect(listedAddresses(row({ subnet: '10.20.0.0/24' }))).toEqual(settings)
    expect(listedAddresses(row({ subnet: '10.20.0.0/24' }, docker({ ours: false })))).toEqual(settings)
    expect(listedAddresses(row())).toEqual({ subnet: null, detail: null, custom: false })
    // a network of Space station's without an IPv4 subnet has nothing to show either
    expect(listedAddresses(row({}, docker({ subnet: null })))).toEqual({
      subnet: null,
      detail: null,
      custom: false,
    })
  })

  it('marks what is worth seeing while it holds, and nothing when all is well', () => {
    const marks = (state: Parameters<typeof listedMarks>[0]['state']['state'], o = {}) =>
      listedMarks({ state: { state }, unfinishedRecreate: null, recreating: false, ...o }).map((m) => [
        m.label,
        m.tone,
      ])
    expect(marks('in-sync')).toEqual([])
    expect(marks('not-created')).toEqual([['not created yet', 'muted']])
    expect(marks('differs')).toEqual([['Differs from Docker', 'warning']])
    expect(marks('foreign')).toEqual([['Name taken in Docker', 'danger']])
    expect(marks('unknown')).toEqual([['Docker not reachable', 'muted']])
    expect(marks('in-sync', { unfinishedRecreate: { startedAt: 1 } })).toEqual([
      ['recreate did not finish', 'warning'],
    ])
    // a running one is no unfinished one
    expect(marks('differs', { recreating: true, unfinishedRecreate: { startedAt: 1 } })).toEqual([
      ['Differs from Docker', 'warning'],
      ['being recreated', 'muted'],
    ])
  })
})
