import { describe, expect, it } from 'vitest'
import {
  defaultSpec,
  isUnspecifiedIp,
  type ServiceSpec,
  sameIp,
  specWarnings,
  unspecifiedIpMessage,
} from '../src/index.ts'

// The unspecified addresses (0.0.0.0, :: in any spelling) that Settings, the LAN IP banner and settings.update refuse
// as the server LAN IP, and that the review treats as no LAN IP when one was saved before.

describe('isUnspecifiedIp', () => {
  it('catches every spelling of 0.0.0.0 and ::', () => {
    for (const ip of [
      '0.0.0.0',
      '::',
      '::0',
      '0::',
      '0::0',
      '0:0:0:0:0:0:0:0',
      '0000:0000:0000:0000:0000:0000:0000:0000',
      '::0.0.0.0',
      '::ffff:0.0.0.0',
      '::FFFF:0:0',
    ])
      expect(isUnspecifiedIp(ip), ip).toBe(true)
  })

  it('leaves real addresses, the empty value and non-addresses alone', () => {
    for (const ip of [
      '',
      '192.168.1.10',
      '127.0.0.1',
      '0.0.0.1',
      '::1',
      'fd00::10',
      '::ffff:192.168.1.10',
      '1::',
      '0',
      '0.0.0',
      '00.0.0.0',
      '0:0:0:0:0:0:0',
      '0:0:0:0:0:0:0:0:0',
      '0::0::0',
      ':::',
      'fe80::%eth0',
      'localhost',
    ])
      expect(isUnspecifiedIp(ip), ip).toBe(false)
  })

  it("explains the refusal with the banner's words", () => {
    expect(unspecifiedIpMessage('::0')).toBe(
      "::0 means every interface. Enter the server's own address on your LAN.",
    )
  })
})

describe('sameIp', () => {
  it('matches two spellings of one address, and nothing else', () => {
    expect(sameIp('fd00::10', 'FD00:0:0:0:0:0:0:10')).toBe(true)
    expect(sameIp('fd00::10', 'fd00:0::0010')).toBe(true)
    expect(sameIp('::ffff:192.168.1.10', '::ffff:c0a8:10a')).toBe(true)
    expect(sameIp('192.168.1.10', '192.168.1.10')).toBe(true)
    expect(sameIp('fd00::10', 'fd00::11')).toBe(false)
    expect(sameIp('192.168.1.10', '192.168.1.1')).toBe(false)
    // an IPv4 address and its IPv6 form are different families
    expect(sameIp('192.168.1.10', '::ffff:192.168.1.10')).toBe(false)
    expect(sameIp('example.com', 'example.com')).toBe(false)
  })
})

describe('review warnings with a server LAN IP saved as a wildcard', () => {
  const exposed = (hostIp: string): ServiceSpec => ({
    ...defaultSpec({ type: 'image', image: 'postgres:17' }),
    ports: [{ containerPort: 5432, protocol: 'tcp', name: '', proxy: [], host: { hostPort: 5432, hostIp } }],
  })
  it('still flags host ports with no address of their own as published on every interface', () => {
    for (const serverLanIp of ['0.0.0.0', '::', '::0'])
      expect(
        specWarnings(exposed(''), { serverLanIp }).map((w) => w.level),
        serverLanIp,
      ).toEqual(['danger'])
    expect(specWarnings(exposed(''), { serverLanIp: '192.168.1.10' })).toEqual([])
  })
  it('warns about a port on any spelling of the wildcard', () => {
    expect(specWarnings(exposed('::0'), { serverLanIp: '192.168.1.10' }).map((w) => w.level)).toEqual([
      'warning',
    ])
  })
})
