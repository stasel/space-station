/**
 * Notification channels: their rows, and one sender per type. A send is one POST of JSON with plain fetch. A token
 * goes in a request header, never in the URL, and a redirect is never followed: it would take the token to another
 * host. What a server answers and what goes wrong is told in one line, with the channel's secret masked.
 *
 * ntfy: https://docs.ntfy.sh/publish/#publish-as-json (JSON to the server's root, the topic in the body, so titles
 * need no header encoding). Gotify: https://gotify.net/docs/pushmsg and /docs/msgextras.
 */
import {
  type ChannelConfigInput,
  type NotificationChannelType,
  type NotificationEvent,
  notificationEvents,
} from '@space-station/shared'
import type { App } from '#/app.ts'
import { createRedactor, redactUrls } from '#/security/redact.ts'
import type { Message, Severity } from './messages.ts'

/** How long one try may take, the server's answer included. */
export const SEND_TIMEOUT_MS = 10_000
/** How much of an answer is read: an error's reason is in the first bytes, and the rest is nobody's business. */
const MAX_ANSWER_BYTES = 4096
/** ntfy refuses a longer message (4,096 bytes), or makes it an attachment. */
const NTFY_MESSAGE_BYTES = 3800

export interface ChannelRow {
  id: string
  type: NotificationChannelType
  name: string
  enabled: number
  config: string
  events: string
  last_sent_at: number | null
  last_error: string | null
}

/** The `config` column: the settings, with the token (or the header's value) sealed. */
export interface StoredConfig {
  url: string
  /** ntfy's. */
  topic?: string
  /** A webhook's; without it no header is sent. */
  headerName?: string
  secret?: string
}

/** A channel's settings ready to send with: the secret opened. Never leaves the server. */
export interface Target {
  type: NotificationChannelType
  url: string
  topic: string | null
  headerName: string | null
  secret: string | null
}

export function listChannels(app: App): ChannelRow[] {
  return app.db.all<ChannelRow>('SELECT * FROM notification_channels ORDER BY name COLLATE NOCASE, id')
}

export function getChannel(app: App, id: string): ChannelRow | null {
  return app.db.get<ChannelRow>('SELECT * FROM notification_channels WHERE id = :id', { id }) ?? null
}

/** The events a channel is told of; one this version does not know is left out. */
export function channelEvents(row: Pick<ChannelRow, 'events'>): NotificationEvent[] {
  const stored = JSON.parse(row.events) as string[]
  return notificationEvents.filter((e) => stored.includes(e))
}

export const channelConfig = (row: Pick<ChannelRow, 'config'>): StoredConfig =>
  JSON.parse(row.config) as StoredConfig

/** The settings of a saved channel with its secret opened. Throws when the master key does not open it. */
export function channelTarget(app: App, row: Pick<ChannelRow, 'type' | 'config'>): Target {
  const c = channelConfig(row)
  return {
    type: row.type,
    url: c.url,
    topic: c.topic ?? null,
    headerName: c.headerName ?? null,
    secret: c.secret === undefined ? null : app.box.open(c.secret),
  }
}

/** The dialog's settings as they are stored. `sealed`: its token, or its header's value, sealed. */
export function toStoredConfig(input: ChannelConfigInput, sealed: string | null): StoredConfig {
  return {
    url: input.url,
    ...(input.type === 'ntfy' ? { topic: input.topic } : {}),
    ...(input.type === 'webhook' && input.headerName !== null ? { headerName: input.headerName } : {}),
    ...(sealed === null ? {} : { secret: sealed }),
  }
}

// ── requests ──────────────────────────────────────────────────────────────────

/** A message with what only the sender knows: the full address of its page, and this install's id. */
export interface Outgoing extends Message {
  url: string | null
  instance: string
}

export interface ChannelRequest {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/** ntfy: 3 is its default, 4 also vibrates longer. Gotify: Android makes a sound from 4, and vibrates too from 8. */
const NTFY_PRIORITY: Record<Severity, number> = { error: 4, warning: 3, success: 3, info: 3 }
const GOTIFY_PRIORITY: Record<Severity, number> = { error: 8, warning: 5, success: 5, info: 5 }
/** Shown as an emoji before the title (https://docs.ntfy.sh/emojis/). */
const NTFY_TAG: Record<Severity, string> = {
  error: 'rotating_light',
  warning: 'warning',
  success: 'white_check_mark',
  info: 'package',
}

/** Cuts a text to at most `max` bytes of UTF-8, at a character. */
export function cutBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text
  let out = ''
  let bytes = Buffer.byteLength('…')
  for (const ch of text) {
    bytes += Buffer.byteLength(ch)
    if (bytes > max) break
    out += ch
  }
  return `${out}…`
}

const withoutSlash = (url: string) => url.replace(/\/+$/, '')

/** The request that sends `m` to a channel. */
export function channelRequest(t: Target, m: Outgoing): ChannelRequest {
  const headers: Record<string, string> = { 'user-agent': 'space-station' }
  switch (t.type) {
    case 'ntfy':
      if (t.secret !== null) headers.authorization = `Bearer ${t.secret}`
      return {
        url: `${withoutSlash(t.url)}/`,
        headers,
        body: {
          topic: t.topic,
          title: m.title,
          message: cutBytes(m.message, NTFY_MESSAGE_BYTES),
          priority: NTFY_PRIORITY[m.severity],
          tags: [NTFY_TAG[m.severity]],
          ...(m.url ? { click: m.url } : {}),
        },
      }
    case 'gotify':
      if (t.secret !== null) headers['x-gotify-key'] = t.secret
      return {
        url: `${withoutSlash(t.url)}/message`,
        headers,
        body: {
          title: m.title,
          message: m.message,
          priority: GOTIFY_PRIORITY[m.severity],
          ...(m.url ? { extras: { 'client::notification': { click: { url: m.url } } } } : {}),
        },
      }
    case 'webhook':
      if (t.headerName !== null && t.secret !== null) headers[t.headerName.toLowerCase()] = t.secret
      return {
        url: t.url,
        headers,
        body: {
          event: m.event,
          severity: m.severity,
          title: m.title,
          message: m.message,
          project: m.project,
          service: m.service,
          url: m.url,
          at: new Date(m.at).toISOString(),
          instance: m.instance,
        },
      }
  }
}

// ── sending ───────────────────────────────────────────────────────────────────

export interface SendResult {
  ok: boolean
  /** What the server said, or why there was no answer, in one line. */
  message: string
}

/** What a failed connection is called; other codes are shown as they are. */
const NETWORK_ERRORS: Record<string, string> = {
  ECONNREFUSED: 'the connection was refused',
  ECONNRESET: 'the connection was closed',
  EAI_AGAIN: 'its name could not be looked up',
  ENOTFOUND: 'its name was not found',
  EHOSTUNREACH: 'there is no route to it',
  ENETUNREACH: 'there is no route to it',
  ETIMEDOUT: 'it did not answer in time',
  UND_ERR_CONNECT_TIMEOUT: 'it did not answer in time',
  UND_ERR_SOCKET: 'the connection was closed',
  CERT_HAS_EXPIRED: 'its certificate has expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'its certificate is self-signed',
  SELF_SIGNED_CERT_IN_CHAIN: 'its certificate is signed by an unknown authority',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'its certificate is signed by an unknown authority',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'its certificate is signed by an unknown authority',
  ERR_TLS_CERT_ALTNAME_INVALID: 'its certificate is for another name',
}

function networkReason(err: unknown): string {
  const e = err as Error & { cause?: { code?: string; message?: string } }
  if (e.name === 'TimeoutError') return `it did not answer within ${SEND_TIMEOUT_MS / 1000} s`
  const code = e.cause?.code
  if (code) return NETWORK_ERRORS[code] ?? code
  return e.cause?.message ?? e.message
}

/** The first bytes of an answer as text; the rest is not read. */
async function firstBytes(res: Response): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (size < MAX_ANSWER_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.byteLength
    }
  } finally {
    // not awaited: a server that never ends its answer must not hold the send
    void reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks).subarray(0, MAX_ANSWER_BYTES).toString('utf8')
}

/**
 * Why a server refused, in its own words: ntfy's `error`, Gotify's `errorDescription`, or a short plain answer.
 * Masked before it is cut, so no part of a secret is left at the end.
 */
function refusal(text: string, mask: (text: string) => string): string {
  let said: unknown
  try {
    const body = JSON.parse(text) as Record<string, unknown> | null
    said = body?.errorDescription ?? body?.error ?? body?.message
  } catch {
    // an HTML error page says nothing in one line
    said = /^\s*</.test(text) ? '' : text
  }
  const line = typeof said === 'string' ? mask(said).replace(/\s+/g, ' ').trim() : ''
  return line.length > 200 ? `${line.slice(0, 200)}…` : line
}

/** Masks a channel's secret; of a header such as "Bearer abc" also the part after the space, which servers echo. */
function secretRedactor(secret: string | null): (text: string) => string {
  const mask = createRedactor(secret === null ? [] : [secret, ...secret.split(/\s+/).slice(1)])
  return (text) => redactUrls(mask(text))
}

/**
 * What of a webhook's address can be its key: the path, the query, and each part of them long enough to be one.
 * Servers quote these when they refuse ("Cannot POST /hooks/…"), whole or in part.
 */
function addressKeys(t: Target): string[] {
  if (t.type !== 'webhook' || !URL.canParse(t.url)) return []
  const { pathname, search, searchParams } = new URL(t.url)
  // as written too: a key can be the whole query (`?KEY`), and a `+` in it is no space
  const query = search.slice(1).split('&')
  const parts = [
    ...pathname.split('/'),
    ...searchParams.values(),
    ...query,
    ...query.map((p) => p.slice(p.indexOf('=') + 1)),
  ].filter((p) => p.length >= 8)
  const whole = [`${pathname}${search}`, pathname, search].filter((p) => p.length > 1)
  return [...whole, ...parts].flatMap((p) => {
    try {
      return [p, decodeURIComponent(p)]
    } catch {
      return [p]
    }
  })
}

/** The host a message to the user names: never the path or the query, which can hold a webhook's key. */
function hostOfUrl(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return 'The server'
  }
}

/** Sends one message and says what came of it. Never throws; `signal` ends it early (Space station stops). */
export async function send(t: Target, m: Outgoing, signal?: AbortSignal): Promise<SendResult> {
  const redact = secretRedactor(t.secret)
  const maskAddress = createRedactor(addressKeys(t))
  const host = hostOfUrl(t.url)
  try {
    const req = channelRequest(t, m)
    const timeout = AbortSignal.timeout(SEND_TIMEOUT_MS)
    const limit = signal ? AbortSignal.any([signal, timeout]) : timeout
    const res = await fetch(req.url, {
      method: 'POST',
      headers: { ...req.headers, 'content-type': 'application/json' },
      body: JSON.stringify(req.body),
      redirect: 'manual',
      signal: limit,
    })
    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => {})
      return {
        ok: false,
        message: `${host} answered ${res.status}, a redirect, which is not followed: use the address it leads to`,
      }
    }
    if (res.ok) {
      void res.body?.cancel().catch(() => {})
      return { ok: true, message: `${host} accepted it (${res.status})` }
    }
    const said = refusal(await firstBytes(res), (text) => maskAddress(redact(text)))
    return { ok: false, message: `${host} answered ${res.status}${said ? `: ${said}` : ''}` }
  } catch (err) {
    return { ok: false, message: redact(`Could not reach ${host}: ${networkReason(err)}`) }
  }
}
