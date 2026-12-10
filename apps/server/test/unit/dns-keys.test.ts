import { describe, expect, it } from 'vitest'
import { certModeSchema } from '#/trpc/routers/domains.ts'
import { CERT_MODES, certModeNeedsKey, keyFormReady, pickKey } from '../../../web/src/lib/dns-keys.ts'

// The rules of the Domains page's DNS key fields (apps/web/src/lib/dns-keys.ts): which certificate mode needs a key,
// when the key form can be sent, and which key the domain dialogs' select shows, above all right after a key was
// saved from the dialog. Pure code.

describe('certificate modes', () => {
  it('describes every mode the server takes, once', () => {
    expect(CERT_MODES.map((m) => m.value).sort()).toEqual([...certModeSchema.options].sort())
  })

  it('needs a DNS key only for DNS-01', () => {
    expect(certModeSchema.options.filter(certModeNeedsKey)).toEqual(['dns01'])
  })
})

describe('keyFormReady', () => {
  it('needs a label', () => {
    expect(keyFormReady({ label: '', token: 'dop_v1_0123456789', editing: false })).toBe(false)
    expect(keyFormReady({ label: '   ', token: 'dop_v1_0123456789', editing: false })).toBe(false)
    expect(keyFormReady({ label: 'Home', token: 'dop_v1_0123456789', editing: false })).toBe(true)
  })

  it('needs a whole token for a new key, as the server does (10 characters or more, spaces aside)', () => {
    expect(keyFormReady({ label: 'Home', token: '', editing: false })).toBe(false)
    expect(keyFormReady({ label: 'Home', token: '  123456789  ', editing: false })).toBe(false)
    expect(keyFormReady({ label: 'Home', token: '1234567890', editing: false })).toBe(true)
  })

  it('keeps the current token of a key being renamed when the field is empty', () => {
    expect(keyFormReady({ label: 'Renamed', token: '', editing: true })).toBe(true)
    expect(keyFormReady({ label: '', token: '', editing: true })).toBe(false)
  })
})

describe('pickKey', () => {
  it('keeps the current key while the list has it', () => {
    expect(pickKey(['a', 'b'], 'b', null)).toBe('b')
  })

  it('takes the first key when there is no choice yet, or the chosen one is gone', () => {
    expect(pickKey(['a', 'b'], '', null)).toBe('a')
    expect(pickKey(['a', 'b'], 'deleted', null)).toBe('a')
  })

  it('has nothing to pick from an empty list', () => {
    expect(pickKey([], '', null)).toBe('')
    expect(pickKey([], 'deleted', null)).toBe('')
  })

  it('chooses a key saved from the dialog only once the list has it', () => {
    // the save answered, the list has not refreshed yet: the select keeps what it can show
    expect(pickKey(['a'], 'a', 'new')).toBe('a')
    expect(pickKey([], '', 'new')).toBe('')
    // refreshed
    expect(pickKey(['a', 'new'], 'a', 'new')).toBe('new')
    expect(pickKey(['new'], '', 'new')).toBe('new')
  })
})
