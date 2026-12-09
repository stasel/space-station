import { describe, expect, it } from 'vitest'
import {
  cidrContains,
  cidrContainsIp,
  cidrOverlaps,
  cleanNetworkSettings,
  formatIpv4,
  type NetworkSettings,
  networkSettingsProblems,
  parseCidr,
  parseIpv4,
  projectNetworkSettingsSchema,
  sameNetworkSettings,
  settingsHalves,
  splitSubnet,
} from '../src/index.ts'

// The address settings of networks (network.ts): reading IPv4 addresses and blocks, splitting a block in the
// containers' half and the private names' half, and every rule, in the words the forms show and the server refuses
// with. The server adds overlaps with Docker and other networks (apps/server/test/unit/network-settings.test.ts).

const problems = (s: NetworkSettings, kind: 'project' | 'shared' = 'shared') =>
  networkSettingsProblems(s, kind).map((p) => `${p.level} ${p.field}: ${p.message}`)

describe('IPv4 addresses and blocks', () => {
  it('reads dotted addresses strictly and writes them back', () => {
    expect(parseIpv4('10.20.0.1')).toBe(10 * 2 ** 24 + 20 * 2 ** 16 + 1)
    expect(parseIpv4('255.255.255.255')).toBe(2 ** 32 - 1)
    expect(parseIpv4('0.0.0.0')).toBe(0)
    for (const bad of [
      '10.20.0',
      '10.20.0.256',
      '10.020.0.1',
      '10.20.0.1.5',
      '',
      'a.b.c.d',
      '10.20.0.-1',
      ' 10.0.0.1',
    ])
      expect(parseIpv4(bad), bad).toBeNull()
    expect(formatIpv4(2 ** 32 - 1)).toBe('255.255.255.255')
    expect(formatIpv4(parseIpv4('192.168.65.3') ?? 0)).toBe('192.168.65.3')
  })

  it('reads blocks with a prefix from 0 to 32, written without leading zeros', () => {
    expect(parseCidr('10.20.0.0/24')).toEqual({ address: parseIpv4('10.20.0.0'), prefix: 24 })
    expect(parseCidr(' 10.20.0.5/24 ')).toEqual({ address: parseIpv4('10.20.0.5'), prefix: 24 })
    for (const bad of ['10.20.0.0', '10.20.0.0/33', '10.20.0.0/08', '10.20.0.0/', '10.20.0/24', 'fd00::/64'])
      expect(parseCidr(bad), bad).toBeNull()
  })

  it('tells overlaps, containment and addresses inside a block, unaligned blocks by their block', () => {
    expect(cidrOverlaps('10.20.0.0/24', '10.20.0.128/25')).toBe(true)
    expect(cidrOverlaps('10.20.0.0/24', '10.20.1.0/24')).toBe(false)
    expect(cidrOverlaps('10.0.0.0/8', '10.255.255.0/24')).toBe(true)
    // a block that is not one never overlaps
    expect(cidrOverlaps('10.20.0.0/24', 'nonsense')).toBe(false)
    expect(cidrContains('10.20.0.0/25', '10.20.0.64/26')).toBe(true)
    expect(cidrContains('10.20.0.0/25', '10.20.0.64/24')).toBe(false)
    // an unaligned block is read as its block: 10.20.0.64/25 is 10.20.0.0/25
    expect(cidrContains('10.20.0.0/25', '10.20.0.64/25')).toBe(true)
    expect(cidrContains('172.16.0.0/12', '172.31.255.0/24')).toBe(true)
    expect(cidrContainsIp('10.20.0.0/25', '10.20.0.127')).toBe(true)
    expect(cidrContainsIp('10.20.0.0/25', '10.20.0.128')).toBe(false)
    expect(cidrContainsIp('10.20.0.0/24', 'nonsense')).toBe(false)
  })
})

describe('splitSubnet', () => {
  it('gives the lower half to the containers and the upper half to the private names', () => {
    expect(splitSubnet('10.20.0.0/24')).toEqual({ containers: '10.20.0.0/25', names: '10.20.0.128/25' })
    expect(splitSubnet('10.0.0.0/8')).toEqual({ containers: '10.0.0.0/9', names: '10.128.0.0/9' })
    expect(splitSubnet('192.168.7.192/26')).toEqual({
      containers: '192.168.7.192/27',
      names: '192.168.7.224/27',
    })
    expect(splitSubnet('172.20.0.0/16')).toEqual({ containers: '172.20.0.0/17', names: '172.20.128.0/17' })
  })

  it('splits only an aligned block', () => {
    expect(splitSubnet('10.20.0.5/24')).toBeNull()
    expect(splitSubnet('10.20.0.0/32')).toBeNull()
    expect(splitSubnet('nonsense')).toBeNull()
    expect(settingsHalves({})).toBeNull()
    expect(settingsHalves({ subnet: ' 10.20.0.0/24 ' })).toEqual(splitSubnet('10.20.0.0/24'))
  })
})

describe('cleanNetworkSettings', () => {
  it('drops empty fields, Internal off, and what a project network does not take', () => {
    expect(
      cleanNetworkSettings({ subnet: ' ', gateway: '', ipRange: '', internal: false }, 'shared'),
    ).toEqual({})
    expect(
      cleanNetworkSettings(
        { subnet: ' 10.20.0.0/24', gateway: '10.20.0.1 ', ipRange: '10.20.0.64/26', internal: true },
        'project',
      ),
    ).toEqual({ subnet: '10.20.0.0/24', gateway: '10.20.0.1' })
    expect(cleanNetworkSettings({ ipRange: '10.20.0.64/26', internal: true }, 'shared')).toEqual({
      ipRange: '10.20.0.64/26',
      internal: true,
    })
    expect(sameNetworkSettings({}, { internal: false })).toBe(true)
    expect(sameNetworkSettings({ subnet: '10.20.0.0/24' }, {})).toBe(false)
    // the project form's input takes a subnet and a gateway only
    expect(projectNetworkSettingsSchema.parse({ subnet: '10.20.0.0/24', internal: true })).toEqual({
      subnet: '10.20.0.0/24',
    })
  })
})

describe('networkSettingsProblems', () => {
  it('takes nothing set, and a private block from /8 to /26 with a gateway and an IP range in the lower half', () => {
    expect(problems({})).toEqual([])
    expect(
      problems({ subnet: '10.20.0.0/24', gateway: '10.20.0.1', ipRange: '10.20.0.64/26', internal: true }),
    ).toEqual([])
    expect(problems({ subnet: '10.0.0.0/8' })).toEqual([])
    expect(problems({ subnet: '192.168.40.0/26', gateway: '192.168.40.30' })).toEqual([])
    expect(problems({ subnet: '172.16.0.0/12' })).toEqual([])
    // the last usable address of the lower half, and the whole half as the IP range
    expect(problems({ subnet: '10.20.0.0/24', gateway: '10.20.0.126', ipRange: '10.20.0.0/25' })).toEqual([])
  })

  it('wants an IPv4 block, from /8 to /26, starting at its first address', () => {
    expect(problems({ subnet: '10.20.0.0' })).toEqual([
      'error subnet: Write the subnet as an IPv4 block, such as 10.20.0.0/24',
    ])
    expect(problems({ subnet: 'fd00::/64' })).toEqual([
      'error subnet: Write the subnet as an IPv4 block, such as 10.20.0.0/24',
    ])
    const size =
      'error subnet: Use a block from /8 to /26: it is split in two halves, and a /26 leaves 32 addresses for each'
    expect(problems({ subnet: '10.20.0.0/27' })).toEqual([size])
    expect(problems({ subnet: '10.0.0.0/7' })).toEqual([size])
    expect(problems({ subnet: '10.20.0.5/24' })).toEqual([
      'error subnet: 10.20.0.5/24 does not start at the first address of its block: use 10.20.0.0/24',
    ])
  })

  it('refuses reserved blocks and warns outside the private ranges', () => {
    expect(problems({ subnet: '127.0.0.0/16' })).toEqual([
      'error subnet: 127.0.0.0/8 is for loopback addresses: pick a private block such as 10.20.0.0/24',
    ])
    expect(problems({ subnet: '169.254.0.0/24' })).toEqual([
      'error subnet: 169.254.0.0/16 is for link-local addresses: pick a private block such as 10.20.0.0/24',
    ])
    expect(problems({ subnet: '224.0.0.0/24' })).toEqual([
      'error subnet: 224.0.0.0/4 is for multicast: pick a private block such as 10.20.0.0/24',
    ])
    expect(problems({ subnet: '0.0.0.0/8' })[0]).toContain('0.0.0.0/8 is reserved')
    expect(problems({ subnet: '240.0.0.0/8' })[0]).toContain('240.0.0.0/4 is reserved')
    const outside =
      'warning subnet: Not inside a private range (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16): containers on this network can no longer reach the internet addresses in it'
    expect(problems({ subnet: '100.64.0.0/24' })).toEqual([outside])
    // partly private is not private
    expect(problems({ subnet: '172.0.0.0/8' })).toEqual([outside])
  })

  it('wants the gateway to be an address of the containers half, neither its first nor its last', () => {
    const p = (gateway: string) => problems({ subnet: '10.20.0.0/24', gateway }, 'project')
    expect(p('10.20.0.300')).toEqual([
      'error gateway: Write the gateway as an IPv4 address, such as 10.20.0.1',
    ])
    expect(p('10.20.0.129')).toEqual(["error gateway: Use an address of the containers' half, 10.20.0.0/25"])
    expect(p('10.20.1.1')).toEqual(["error gateway: Use an address of the containers' half, 10.20.0.0/25"])
    expect(p('10.20.0.0')).toEqual([
      'error gateway: 10.20.0.0 is the address of the block itself: use one after it, such as 10.20.0.1',
    ])
    expect(p('10.20.0.127')).toEqual([
      'error gateway: 10.20.0.127 is the broadcast address of 10.20.0.0/25: use one before it',
    ])
    expect(problems({ gateway: '10.20.0.1' }, 'project')).toEqual([
      'error gateway: Set a subnet first: without one, Docker picks the addresses and the gateway',
    ])
  })

  it('wants the IP range to be a block inside the containers half', () => {
    const p = (ipRange: string) => problems({ subnet: '10.20.0.0/24', ipRange })
    expect(p('10.20.0.64')).toEqual([
      'error ipRange: Write the IP range as an IPv4 block, such as 10.20.0.64/26',
    ])
    expect(p('10.20.0.65/26')).toEqual([
      'error ipRange: 10.20.0.65/26 does not start at the first address of its block: use 10.20.0.64/26',
    ])
    expect(p('10.20.0.128/26')).toEqual([
      "error ipRange: Use a block inside the containers' half, 10.20.0.0/25",
    ])
    expect(p('10.20.0.0/24')).toEqual([
      "error ipRange: Use a block inside the containers' half, 10.20.0.0/25",
    ])
    expect(problems({ ipRange: '10.20.0.64/26' })).toEqual([
      'error ipRange: Set a subnet first: the IP range is a part of it',
    ])
    // a project network takes none: it is dropped, never a problem
    expect(problems({ subnet: '10.20.0.0/24', ipRange: '10.99.0.0/26' }, 'project')).toEqual([])
  })

  it('checks the gateway and the IP range only against a subnet that is right', () => {
    // the subnet's own problem is enough; the format of the others is still checked
    expect(problems({ subnet: '10.20.0.5/24', gateway: '10.20.0.200', ipRange: 'x' })).toEqual([
      'error subnet: 10.20.0.5/24 does not start at the first address of its block: use 10.20.0.0/24',
      'error ipRange: Write the IP range as an IPv4 block, such as 10.20.0.64/26',
    ])
  })
})
