/**
 * Notification channels (Settings → Notifications): the types, the events a channel can be told of, and the rules of
 * their fields, which the dialog checks as you type and the server again. How they are sent: apps/server/src/notify/.
 */
import { z } from 'zod'

export const notificationChannelTypes = ['ntfy', 'gotify', 'webhook'] as const
export type NotificationChannelType = (typeof notificationChannelTypes)[number]

export const NOTIFICATION_CHANNEL_LABELS: Record<NotificationChannelType, string> = {
  ntfy: 'ntfy',
  gotify: 'Gotify',
  webhook: 'Webhook',
}

/** What a channel can be told of. A problem and its end are one choice: "back online" alone would say nothing. */
export const notificationEvents = [
  'deploy-failed',
  'service-status',
  'update-installed',
  'updates-available',
  'backup',
  'certificate',
  'disk',
] as const
export type NotificationEvent = (typeof notificationEvents)[number]

export const NOTIFICATION_EVENT_LABELS: Record<NotificationEvent, string> = {
  'deploy-failed': 'A deploy failed',
  'service-status': 'A service went down, or is back online',
  'update-installed': 'A service was updated automatically',
  'updates-available': 'Updates are available',
  backup: 'The database copy failed, or works again',
  certificate: 'A certificate failed, or was issued again',
  disk: 'A disk is nearly full, or has room again',
}

// ── addresses ─────────────────────────────────────────────────────────────────

const HTTP_URL = /^(https?):\/\/([^\s/?#\\]+)(\/[^\s?#\\]*)?(\?[^\s#]*)?(#\S*)?$/i
const AUTHORITY = /^(\[[0-9a-f:.]+\]|[^\s:@[\]%<>^|]+)(?::(\d{1,5}))?$/i

/** Whether `authority` is a host, with or without a port: an IPv4 address, a bracketed IPv6 one or a name. */
function validAuthority(authority: string): boolean {
  const m = AUTHORITY.exec(authority)
  if (!m?.[1]) return false
  if (m[2] !== undefined && (Number(m[2]) < 1 || Number(m[2]) > 65_535)) return false
  if (m[1].startsWith('[')) return z.ipv6().safeParse(m[1].slice(1, -1)).success
  // a last label of digits only makes it an IPv4 address, or nothing (999.1.1.1)
  return /(^|\.)\d+\.?$/.test(m[1]) ? z.ipv4().safeParse(m[1]).success : true
}

/**
 * Why `text` cannot be the address of a channel of this type; null when it can. ntfy takes its JSON messages at the
 * root of its server, and cannot be hosted under a path; Gotify can, behind a reverse proxy.
 */
export function channelUrlProblem(type: NotificationChannelType, text: string): string | null {
  const m = HTTP_URL.exec(text.trim())
  const example = {
    ntfy: 'https://ntfy.sh',
    gotify: 'http://10.0.1.5:8070',
    webhook: 'https://10.0.1.5/hook',
  }
  if (!m?.[2]) return `Use an http:// or https:// address, e.g. ${example[type]}`
  if (m[2].includes('@'))
    return type === 'webhook'
      ? 'Leave out the user name and password: put them in a header'
      : 'Leave out the user name and password: use a token'
  if (!validAuthority(m[2])) return `${m[2]} is not a host name or an IP address`
  if (m[5]) return 'Leave out the # and what follows it'
  if (type === 'webhook') return null
  if (m[4]) return 'Leave out the ? and what follows it'
  if (type === 'ntfy' && (m[3] ?? '/') !== '/')
    return "Only the server's address: the topic has its own field"
  return null
}

/** Scheme, host and port of an address, lowercase and without the scheme's own port; null when it is not one. */
export function channelOrigin(url: string): string | null {
  const m = HTTP_URL.exec(url.trim())
  if (!m?.[1] || !m[2]) return null
  const scheme = m[1].toLowerCase()
  const own = scheme === 'https' ? ':443' : ':80'
  const authority = m[2].toLowerCase()
  return `${scheme}://${authority.endsWith(own) ? authority.slice(0, -own.length) : authority}`
}

// ── the other fields ──────────────────────────────────────────────────────────

/** ntfy's own rule for a topic. */
const NTFY_TOPIC = /^[-_A-Za-z0-9]{1,64}$/

export const ntfyTopicProblem = (topic: string): string | null =>
  NTFY_TOPIC.test(topic) ? null : 'Use 1–64 letters, digits, - or _'

/** Headers the request sets itself, or that would change how it is sent. */
const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'expect',
  'host',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

export function headerNameProblem(name: string): string | null {
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/.test(name))
    return 'Use letters, digits and dashes, e.g. X-Webhook-Secret'
  return RESERVED_HEADERS.has(name.toLowerCase()) ? `Space station sets ${name} itself` : null
}

/** Shorter values are not masked in errors (`createRedactor`): they would hide ordinary words. */
export const CHANNEL_SECRET_MIN = 4
export const CHANNEL_SECRET_MAX = 1000

/** Why a token, or a header's value, cannot be one; it goes in a request header. */
export function channelSecretProblem(type: NotificationChannelType, secret: string): string | null {
  const what = type === 'webhook' ? 'value' : 'token'
  if (secret.length < CHANNEL_SECRET_MIN) return `Use at least ${CHANNEL_SECRET_MIN} characters`
  if (secret.length > CHANNEL_SECRET_MAX) return `Use at most ${CHANNEL_SECRET_MAX} characters`
  if (type === 'webhook')
    return /^[\x20-\x7e]+$/.test(secret) ? null : 'Use letters, digits, spaces and ordinary punctuation only'
  return /^[\x21-\x7e]+$/.test(secret) ? null : `Paste the whole ${what}, without spaces`
}

// ── what the API takes ────────────────────────────────────────────────────────

/** A string that `problem` finds nothing wrong with. */
const checked = (problem: (s: string) => string | null) =>
  z
    .string()
    .trim()
    .superRefine((s, ctx) => {
      const message = problem(s)
      if (message) ctx.addIssue({ code: 'custom', message })
    })

const urlSchema = (type: NotificationChannelType) =>
  z
    .string()
    .max(2000)
    .pipe(checked((s) => channelUrlProblem(type, s)))
const secretSchema = (type: NotificationChannelType) => checked((s) => channelSecretProblem(type, s))

/**
 * A channel's settings as the dialog sends them. `secret` is its token (ntfy, Gotify) or its header's value (webhook):
 * a string sets it, null removes it, and without one the stored one stays, as the browser never has it to send back.
 */
export const channelConfigSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ntfy'),
    url: urlSchema('ntfy'),
    topic: checked(ntfyTopicProblem),
    secret: secretSchema('ntfy').nullable().optional(),
  }),
  z.object({
    type: z.literal('gotify'),
    url: urlSchema('gotify'),
    secret: secretSchema('gotify').optional(),
  }),
  z.object({
    type: z.literal('webhook'),
    url: urlSchema('webhook'),
    /** Null: no header. */
    headerName: checked(headerNameProblem).nullable(),
    secret: secretSchema('webhook').nullable().optional(),
  }),
])
export type ChannelConfigInput = z.infer<typeof channelConfigSchema>

export const CHANNEL_NAME_MAX = 60
export const channelNameSchema = z
  .string()
  .trim()
  .min(1, 'Give it a name')
  .max(CHANNEL_NAME_MAX, `Use at most ${CHANNEL_NAME_MAX} characters`)

export const channelEventsSchema = z
  .array(z.enum(notificationEvents))
  .min(1, 'Choose at least one event')
  .transform((events) => notificationEvents.filter((e) => events.includes(e)))
