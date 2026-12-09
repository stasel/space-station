import { describe, expect, it } from 'vitest'
import {
  ADDRESS_SECTION_ID,
  addressDomains,
  pickAddressDomain,
} from '../../../web/src/lib/space-station-address.ts'

// Which domains the Domains page's Space station address section offers, and which one its select shows
// (apps/web/src/lib/space-station-address.ts). Pure code; the server's own rule is in web-domains.test.ts.

describe('addressDomains', () => {
  it('offers the HTTPS domains only, in their order', () => {
    const domains = [
      { id: 'a', scheme: 'https' as const },
      { id: 'b', scheme: 'http' as const },
      { id: 'c', scheme: 'https' as const },
    ]
    expect(addressDomains(domains).map((d) => d.id)).toEqual(['a', 'c'])
    expect(addressDomains([{ id: 'b', scheme: 'http' as const }])).toEqual([])
  })
})

describe('pickAddressDomain', () => {
  it('shows a domain just added once the list has it, then the one picked, then the current one', () => {
    expect(pickAddressDomain(['a', 'b', 'c'], ['c', 'b', 'a'])).toBe('c')
    // the new domain is not listed yet (the refetch is on its way), or it is plain HTTP: not shown
    expect(pickAddressDomain(['a', 'b'], ['new', 'b', 'a'])).toBe('b')
    expect(pickAddressDomain(['a', 'b'], [null, null, 'b'])).toBe('b')
  })

  it('falls back to the first listed, and to none', () => {
    // the current address is on a plain HTTP domain, which the select does not list
    expect(pickAddressDomain(['a', 'b'], [null, undefined, 'plain'])).toBe('a')
    expect(pickAddressDomain([], ['a'])).toBe('')
  })

  it('names the section the links go to', () => {
    expect(ADDRESS_SECTION_ID).toBe('space-station-address')
  })
})
