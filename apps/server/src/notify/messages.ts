/**
 * What a notification says: each event as a title, a text and a severity. Pure, so every text is tested as it is sent.
 *
 * A message leaves the server, so it holds only names, statuses and a deployment's stored error. That error was
 * redacted when it was stored, so it holds no secret, but it can quote what the build or the health check printed, or
 * what a variable that is not secret resolved to. Why a database copy or a certificate failed is not said, as nothing
 * redacts those errors for the outside; the message names the page that shows it.
 */
import { type ContainerSnapshot, DISK_NAMES, type DiskHolds, formatBytes } from '@space-station/shared'
import type { DeployTrigger } from '#/core/records.ts'

export type Severity = 'error' | 'warning' | 'success' | 'info'

/** The `event` of a webhook's payload (docs/server-setup.md lists them): scripts match on these, so they stay. */
export type MessageEvent =
  | 'deploy.failed'
  | 'service.down'
  | 'service.recovered'
  | 'update.installed'
  | 'update.available'
  | 'backup.failed'
  | 'backup.recovered'
  | 'certificate.failed'
  | 'certificate.issued'
  | 'disk.low'
  | 'disk.recovered'
  | 'held-back'
  | 'test'

export interface Message {
  event: MessageEvent
  severity: Severity
  title: string
  message: string
  /** Slugs; null when the event is about no project or service, or about several. */
  project: string | null
  service: string | null
  /** The page of Space station it is about, from the root; the sender puts the address before it. */
  path: string | null
  /** When it happened, or when Space station first saw it (ms). */
  at: number
}

/** The service a message is about, by its slugs. */
export interface ServiceRef {
  project: string
  service: string
}

/** The statuses that are a problem to tell of. Not `stopped` (the user's own, or a job that ended) or `failed`. */
export const DOWN_STATUSES = ['crashing', 'crashed', 'oom', 'unhealthy', 'missing'] as const
export type DownStatus = (typeof DOWN_STATUSES)[number]

export const isDown = (status: string): status is DownStatus =>
  (DOWN_STATUSES as readonly string[]).includes(status)

/** The longest error a message quotes; the deployment's page has all of it. */
const ERROR_CHARS = 600
/** How many services the list of updates names. */
const LISTED_UPDATES = 20

const label = (s: ServiceRef) => `${s.project}/${s.service}`
const servicePath = (s: ServiceRef) => `/projects/${s.project}?service=${s.service}`
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function shorten(text: string): string {
  const t = text.trim()
  return t.length > ERROR_CHARS ? `${t.slice(0, ERROR_CHARS).trimEnd()}…` : t
}

// ── deploys ───────────────────────────────────────────────────────────────────

/**
 * What the service runs after a failed deploy: the previous version, which ran all along or was only just started
 * again (it may have been down before, and go down again), nothing as it was stopped, nothing though it should run,
 * nothing as there never was one, or not known (Docker does not answer).
 */
export type PreviousVersion = 'running' | 'restarted' | 'stopped' | 'down' | 'none' | 'unknown'

const PREVIOUS: Record<PreviousVersion, string | null> = {
  running: 'The previous version keeps running.',
  restarted: 'The previous version was started again.',
  stopped: 'The service was stopped, and stays stopped.',
  down: 'The previous version is not running.',
  none: 'No earlier version is running.',
  unknown: null,
}

export interface FailedDeploy {
  at: number
  /** The deployment's id, for the link. */
  id: string
  seq: number
  trigger: DeployTrigger
  /** Started by the automatic updates, not by a user. */
  automatic: boolean
  error: string | null
  /** Space station stopped while it ran or waited: nothing is wrong with the version itself. */
  interrupted: boolean
  previous: PreviousVersion
}

function deployName(d: Pick<FailedDeploy, 'seq' | 'trigger' | 'automatic'>): string {
  const how: Record<DeployTrigger, string | null> = {
    apply: null,
    commit: null,
    redeploy: 'redeploy',
    rollback: 'rollback',
    update: d.automatic ? 'automatic update' : 'update',
  }
  return `Deployment #${d.seq}${how[d.trigger] ? ` (${how[d.trigger]})` : ''}`
}

export function deployFailed(s: ServiceRef, d: FailedDeploy): Message {
  const lines = d.interrupted
    ? [`${deployName(d)} was cut short by a restart of Space station.`]
    : [`${deployName(d)} failed.`, d.error ? shorten(d.error) : null]
  return {
    event: 'deploy.failed',
    severity: 'error',
    title: `Deploy failed: ${label(s)}`,
    message: [...lines, PREVIOUS[d.previous]].filter((l) => l !== null).join('\n'),
    ...s,
    path: `${servicePath(s)}&deployment=${d.id}`,
    at: d.at,
  }
}

/** `version`: what the update installed, when the check knew it. */
export function updateInstalled(
  s: ServiceRef,
  d: { at: number; seq: number; version: string | null },
): Message {
  return {
    event: 'update.installed',
    severity: 'success',
    title: d.version ? `Updated: ${label(s)} to ${d.version}` : `Updated: ${label(s)}`,
    message: `The automatic update${d.version ? ` to ${d.version}` : ''} is live (deployment #${d.seq}).`,
    ...s,
    path: servicePath(s),
    at: d.at,
  }
}

// ── services ──────────────────────────────────────────────────────────────────

/** Why a service is down, from what Docker says of its container. */
export function downReason(status: DownStatus, c: ContainerSnapshot | null): string {
  const restarts = c?.recentRestarts ?? 0
  const again = restarts > 0 ? `, and was restarted ${plural(restarts, 'time')} in the last 10 minutes` : ''
  switch (status) {
    case 'crashing':
      return restarts > 0
        ? `Its container keeps crashing: Docker restarted it ${plural(restarts, 'time')} in the last 10 minutes.`
        : 'Its container keeps crashing, and Docker restarts it.'
    case 'crashed':
      return c?.exitCode === null || c?.exitCode === undefined
        ? 'Its container stopped.'
        : `Its container stopped with exit code ${c.exitCode}.`
    case 'oom':
      return `Its container ran out of memory${again}.`
    case 'unhealthy':
      return 'Its container runs, but its health check fails.'
    case 'missing':
      return 'Space station cannot find its container: something else removed it, or Docker cannot read it.'
  }
}

export function serviceDown(
  s: ServiceRef,
  d: { at: number; status: DownStatus; container: ContainerSnapshot | null },
): Message {
  // an unhealthy one still runs, and may well answer
  const title: Record<DownStatus, string> = {
    crashing: `Crashing: ${label(s)}`,
    crashed: `Crashed: ${label(s)}`,
    oom: `Out of memory: ${label(s)}`,
    unhealthy: `Unhealthy: ${label(s)}`,
    missing: `Container missing: ${label(s)}`,
  }
  return {
    event: 'service.down',
    severity: d.status === 'unhealthy' ? 'warning' : 'error',
    title: title[d.status],
    message: downReason(d.status, d.container),
    ...s,
    path: servicePath(s),
    at: d.at,
  }
}

export function serviceRecovered(s: ServiceRef, at: number): Message {
  return {
    event: 'service.recovered',
    severity: 'success',
    title: `Back online: ${label(s)}`,
    message: 'The service is online again.',
    ...s,
    path: servicePath(s),
    at,
  }
}

// ── updates found ─────────────────────────────────────────────────────────────

export interface FoundUpdate extends ServiceRef {
  /** What the tag names now, when known. */
  version: string | null
}

/** One message for a whole check. `found` is never empty. */
export function updatesAvailable(found: readonly FoundUpdate[], at: number): Message {
  const only = found.length === 1 ? found[0] : undefined
  const line = (u: FoundUpdate) => (u.version ? `${label(u)}: ${u.version}` : label(u))
  const listed = found.slice(0, LISTED_UPDATES).map(line)
  if (found.length > LISTED_UPDATES) listed.push(`and ${found.length - LISTED_UPDATES} more`)
  return {
    event: 'update.available',
    severity: 'info',
    title: only ? `Update available: ${label(only)}` : `Updates available for ${found.length} services`,
    message: only
      ? only.version
        ? `Version ${only.version} is available.`
        : 'A newer image or commit is available.'
      : listed.join('\n'),
    project: only?.project ?? null,
    service: only?.service ?? null,
    path: only ? servicePath(only) : '/projects',
    at,
  }
}

// ── Space station itself ──────────────────────────────────────────────────────

const station = { project: null, service: null }

export const backupFailed = (at: number): Message => ({
  event: 'backup.failed',
  severity: 'error',
  title: 'The database copy failed',
  message: "Space station could not copy its database. The System page's Backups section says why.",
  ...station,
  path: '/system',
  at,
})

export const backupRecovered = (at: number): Message => ({
  event: 'backup.recovered',
  severity: 'success',
  title: 'The database copy works again',
  message: 'Space station copied its database.',
  ...station,
  path: '/system',
  at,
})

/** `validUntil`: the certificate in use is still valid until then, and only its renewal fails. */
export function certificateFailed(domain: string, d: { at: number; validUntil: number | null }): Message {
  return {
    event: 'certificate.failed',
    severity: d.validUntil === null ? 'error' : 'warning',
    title: d.validUntil === null ? `Certificate failed: ${domain}` : `Certificate renewal failed: ${domain}`,
    message:
      d.validUntil === null
        ? `There is no valid certificate for ${domain}. The Domains page says why.`
        : `The certificate for ${domain} cannot be renewed. It is valid until ${new Date(d.validUntil)
            .toISOString()
            .slice(0, 10)}. The Domains page says why.`,
    ...station,
    path: '/domains',
    at: d.at,
  }
}

export const certificateIssued = (domain: string, at: number): Message => ({
  event: 'certificate.issued',
  severity: 'success',
  title: `Certificate issued: ${domain}`,
  message: `The certificate for ${domain} works again.`,
  ...station,
  path: '/domains',
  at,
})

export interface DiskSpace {
  holds: DiskHolds
  size: number
  free: number
}

const DISK_ADVICE: Record<DiskHolds, string> = {
  data: 'The volumes and the database are on it: the Volumes page shows what takes the most.',
  docker:
    'The images and containers are on it: Clean up on the System page removes the images Space station no longer uses.',
  both: 'Clean up on the System page removes the images Space station no longer uses, and the Volumes page shows what takes the most.',
}
const freeOf = (d: DiskSpace) => `${formatBytes(d.free)} of ${formatBytes(d.size)} is free.`

export const diskLow = (d: DiskSpace, at: number): Message => ({
  event: 'disk.low',
  severity: 'warning',
  title: `${DISK_NAMES[d.holds]} nearly full`,
  message: `${freeOf(d)} ${DISK_ADVICE[d.holds]}`,
  ...station,
  path: '/system',
  at,
})

export const diskRecovered = (d: DiskSpace, at: number): Message => ({
  event: 'disk.recovered',
  severity: 'success',
  title: `${DISK_NAMES[d.holds]} has room again`,
  message: freeOf(d),
  ...station,
  path: '/system',
  at,
})

// ── the channel itself ────────────────────────────────────────────────────────

export const heldBack = (n: number, at: number): Message => ({
  event: 'held-back',
  severity: 'warning',
  title: `${n} more held back`,
  message: `Too much happened at once: ${plural(n, 'more message was', 'more messages were')} not sent here. Space station shows how your services are now.`,
  ...station,
  path: '/projects',
  at,
})

export const testMessage = (at: number): Message => ({
  event: 'test',
  severity: 'info',
  title: 'Test message',
  message: 'Notifications from Space station arrive here.',
  ...station,
  path: '/settings#notifications',
  at,
})
