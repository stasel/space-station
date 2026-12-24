import { channelConfigSchema, notificationEvents } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import {
  anotherServer,
  type ChannelForm,
  channelConfigInput,
  channelDestination,
  channelForm,
  channelProblems,
  keepsSecret,
  type SavedChannel,
} from '../../../web/src/lib/notifications.ts'

// The notification channel dialog's rules (apps/web/src/lib/notifications.ts): what is wrong with a field, what is
// sent, and when the stored token, which the browser never has, stays.

const saved = (patch: Partial<SavedChannel> = {}): SavedChannel => ({
  type: 'ntfy',
  name: 'Phone',
  events: ['backup'],
  url: 'https://ntfy.lan',
  topic: 'alerts',
  headerName: null,
  secretSet: true,
  ...patch,
})
const hook = saved({ type: 'webhook', url: 'https://hook.lan/a', topic: null, headerName: 'X-Secret' })
const form = (from: SavedChannel | null, patch: Partial<ChannelForm> = {}): ChannelForm => ({
  ...channelForm(from),
  ...patch,
})
const wrong = (f: ChannelForm, from: SavedChannel | null = null) =>
  Object.entries(channelProblems(f, from))
    .filter(([, problem]) => problem)
    .map(([field]) => field)

describe('a new channel', () => {
  it('is told of every event until some are unticked', () => {
    expect(channelForm(null).events).toEqual([...notificationEvents])
    expect(wrong(form(null, { name: 'a', url: 'http://x', topic: 't', events: [] }))).toEqual(['events'])
  })

  it('needs what its type needs', () => {
    expect(wrong(form(null))).toEqual(['name', 'url', 'topic'])
    expect(wrong(form(null, { type: 'gotify' }))).toEqual(['name', 'url', 'secret'])
    expect(wrong(form(null, { type: 'webhook' }))).toEqual(['name', 'url'])
    expect(
      wrong(form(null, { type: 'webhook', name: 'a', url: 'http://x/y?z=1', headerName: 'X-Secret' })),
    ).toEqual(['secret'])
  })

  it('is not held up by a value typed for a header that was cleared again, whose field is gone', () => {
    const f = form(null, { type: 'webhook', name: 'a', url: 'http://x', headerName: '', secret: 'abc' })
    expect(wrong(f)).toEqual([])
    expect(channelConfigInput(f, null)).toMatchObject({ headerName: null, secret: null })
    expect(wrong({ ...f, headerName: 'X-Secret' })).toEqual(['secret'])
  })

  it('sends only the fields of its type, trimmed', () => {
    const all = { name: 'a', topic: ' t ', headerName: ' X-Secret ', secret: ' abcdef ' }
    const url = ' http://x '
    const input = (type: ChannelForm['type'], patch: Partial<ChannelForm> = {}) => {
      const f = form(null, { ...all, url, type, ...patch })
      expect(wrong(f)).toEqual([])
      const config = channelConfigInput(f, null)
      // what the server checks it with
      expect(channelConfigSchema.parse(config)).toEqual(config)
      return config
    }
    expect(input('ntfy')).toEqual({ type: 'ntfy', url: 'http://x', topic: 't', secret: 'abcdef' })
    expect(input('ntfy', { secret: '' })).toEqual({ type: 'ntfy', url: 'http://x', topic: 't', secret: null })
    expect(input('gotify')).toEqual({ type: 'gotify', url: 'http://x', secret: 'abcdef' })
    expect(input('webhook')).toEqual({
      type: 'webhook',
      url: 'http://x',
      headerName: 'X-Secret',
      secret: 'abcdef',
    })
    // a value typed before the header's name was cleared goes nowhere
    expect(input('webhook', { headerName: ' ' })).toEqual({
      type: 'webhook',
      url: 'http://x',
      headerName: null,
      secret: null,
    })
  })
})

describe('a saved channel', () => {
  it('keeps its token, without sending one', () => {
    const f = form(saved(), { topic: 'other', url: 'https://NTFY.lan:443/' })
    expect(keepsSecret(f, saved())).toBe(true)
    expect(channelConfigInput(f, saved())).toEqual({
      type: 'ntfy',
      url: 'https://NTFY.lan:443/',
      topic: 'other',
    })
    expect(channelConfigInput(form(hook), hook)).toEqual({
      type: 'webhook',
      url: 'https://hook.lan/a',
      headerName: 'X-Secret',
    })
  })

  it('needs its token again for another server, but not while the address is half typed', () => {
    const moved = form(saved(), { url: 'https://other.lan' })
    expect(anotherServer(moved, saved())).toBe(true)
    expect(channelConfigInput(moved, saved())).toMatchObject({ secret: null })
    expect(keepsSecret(form(saved(), { url: 'https://' }), saved())).toBe(true)
    const gotify = saved({ type: 'gotify', topic: null })
    expect(wrong(form(gotify, { url: 'http://ntfy.lan' }), gotify)).toEqual(['secret'])
  })

  it('replaces its token, or removes an optional one that is left empty', () => {
    const replacing = { replacing: true, secret: 'tk_new' }
    expect(channelConfigInput(form(saved(), replacing), saved())).toMatchObject({ secret: 'tk_new' })
    expect(channelConfigInput(form(saved(), { replacing: true }), saved())).toMatchObject({ secret: null })
    const gotify = saved({ type: 'gotify', topic: null })
    expect(wrong(form(gotify, { replacing: true }), gotify)).toEqual(['secret'])
    expect(wrong(form(hook, { replacing: true }), hook)).toEqual(['secret'])
  })
})

describe('channelDestination', () => {
  it("is the server, and ntfy's topic; never a webhook's path", () => {
    expect(channelDestination(saved())).toBe('ntfy.lan/alerts')
    expect(channelDestination(saved({ ...hook, url: 'https://hook.lan:8443/services/KEY?token=x' }))).toBe(
      'hook.lan:8443',
    )
  })
})
