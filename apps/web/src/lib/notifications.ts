/**
 * The notification channel dialog (features/notification-settings.tsx): what is wrong with its fields, what it sends,
 * and when the stored token is used. Pure, so the unit tests import it (no imports from the web app).
 */
import {
  type ChannelConfigInput,
  channelOrigin,
  channelSecretProblem,
  channelUrlProblem,
  headerNameProblem,
  type NotificationChannelType,
  type NotificationEvent,
  notificationEvents,
  ntfyTopicProblem,
} from '@space-station/shared'

/** A channel as `notifications.list` gives it: what its row and its dialog need of it. */
export interface SavedChannel {
  type: NotificationChannelType
  name: string
  events: NotificationEvent[]
  url: string
  topic: string | null
  headerName: string | null
  secretSet: boolean
}

export interface ChannelForm {
  type: NotificationChannelType
  name: string
  url: string
  topic: string
  /** Empty: no header. */
  headerName: string
  /** The token, or the header's value, as typed; the stored one is never known here. */
  secret: string
  /** Replace was clicked: `secret` takes the stored one's place, and empty removes it. */
  replacing: boolean
  events: NotificationEvent[]
}

export const channelForm = (saved: SavedChannel | null): ChannelForm => ({
  type: saved?.type ?? 'ntfy',
  name: saved?.name ?? '',
  url: saved?.url ?? '',
  topic: saved?.topic ?? '',
  headerName: saved?.headerName ?? '',
  secret: '',
  replacing: false,
  events: saved?.events ?? [...notificationEvents],
})

/**
 * Whether the stored token would go to another server now, which the API refuses: it has to be entered again. Not
 * while the address is half typed.
 */
export const anotherServer = (f: ChannelForm, saved: SavedChannel | null): boolean =>
  !!saved?.secretSet &&
  channelUrlProblem(f.type, f.url) === null &&
  channelOrigin(saved.url) !== channelOrigin(f.url)

/** Whether the stored token stays: the dialog shows it as set, with Replace, in place of a field. */
export const keepsSecret = (f: ChannelForm, saved: SavedChannel | null): boolean =>
  !!saved?.secretSet && !f.replacing && !anotherServer(f, saved)

export type ChannelField = 'name' | 'url' | 'topic' | 'headerName' | 'secret' | 'events'

function secretProblem(f: ChannelForm, saved: SavedChannel | null): string | null {
  if (keepsSecret(f, saved)) return null
  // without a header there is no field for it, and what was typed there before is not sent
  if (f.type === 'webhook' && !f.headerName.trim()) return null
  const secret = f.secret.trim()
  if (secret) return channelSecretProblem(f.type, secret)
  if (f.type === 'gotify') return "Enter the application's token"
  return f.type === 'webhook' ? "Enter the header's value" : null
}

/** What is wrong with each field; null for one that is fine. */
export function channelProblems(
  f: ChannelForm,
  saved: SavedChannel | null,
): Record<ChannelField, string | null> {
  const header = f.headerName.trim()
  return {
    name: f.name.trim() ? null : 'Give it a name',
    url: channelUrlProblem(f.type, f.url),
    topic: f.type === 'ntfy' ? ntfyTopicProblem(f.topic.trim()) : null,
    headerName: f.type === 'webhook' && header ? headerNameProblem(header) : null,
    secret: secretProblem(f, saved),
    events: f.events.length ? null : 'Choose at least one',
  }
}

/** The settings as the API takes them, from a form without problems. No `secret` keeps the stored one. */
export function channelConfigInput(f: ChannelForm, saved: SavedChannel | null): ChannelConfigInput {
  const url = f.url.trim()
  const typed = f.secret.trim()
  const kept = keepsSecret(f, saved)
  if (f.type === 'gotify') return { type: 'gotify', url, ...(kept ? {} : { secret: typed }) }
  const secret = kept ? {} : { secret: typed || null }
  if (f.type === 'ntfy') return { type: 'ntfy', url, topic: f.topic.trim(), ...secret }
  const headerName = f.headerName.trim() || null
  return { type: 'webhook', url, headerName, ...(headerName ? secret : { secret: null }) }
}

/**
 * Where a channel's messages go, for its row: the server, and ntfy's topic. A webhook's path is left out: many
 * services put their key in it.
 */
export function channelDestination(c: SavedChannel): string {
  const server = channelOrigin(c.url)?.replace(/^https?:\/\//, '') ?? c.url
  return c.topic ? `${server}/${c.topic}` : server
}
