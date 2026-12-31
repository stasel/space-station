/**
 * The notification center: every message the notifier makes (notifier.ts), kept for the bell in the top bar and the
 * Notifications page, whether or not a channel takes it. The admin removes one or clears them all; what is left goes
 * by itself after KEEP_DAYS, or once there are more than KEEP_NEWEST.
 */
import type { App } from '#/app.ts'
import { deploymentMask } from '#/core/env.ts'
import { getDeployment } from '#/core/records.ts'
import type { Message, MessageEvent, Severity } from './messages.ts'

export const KEEP_DAYS = 90
export const KEEP_NEWEST = 1000

interface InboxRow {
  id: number
  at: number
  event: MessageEvent
  severity: Severity
  title: string
  message: string
  project: string | null
  service: string | null
  path: string | null
  read_at: number | null
}

export interface InboxItem {
  id: number
  at: number
  event: MessageEvent
  severity: Severity
  title: string
  message: string
  /** The page it is about, from the root; null when it is about none, or its service is gone. */
  path: string | null
  read: boolean
}

/** Throws when it cannot be stored (a full disk), and then nothing of it is: the notifier tries again. */
export function addToInbox(app: App, m: Message): void {
  app.db.tx(() => {
    app.db.run(
      `INSERT INTO notifications (at, event, severity, title, message, project, service, path)
       VALUES (:at, :event, :severity, :title, :message, :project, :service, :path)`,
      {
        at: m.at,
        event: m.event,
        severity: m.severity,
        title: m.title,
        message: m.message,
        project: m.project,
        service: m.service,
        path: m.path,
      },
    )
    app.db.run(
      `DELETE FROM notifications
       WHERE id <= (SELECT id FROM notifications ORDER BY id DESC LIMIT 1 OFFSET ${KEEP_NEWEST})`,
    )
  })
  app.bus.change({ kind: 'notifications' })
}

/**
 * What a message says now. One about a failed deploy quotes its error, and stays for months: that is masked again, as it
 * is on the deployment's page (deploymentMask), which the message links to.
 */
function shownMessage(app: App): (r: InboxRow) => string {
  const masks = new Map<string, ReturnType<typeof deploymentMask>>()
  return (r) => {
    const id = r.event === 'deploy.failed' && /[?&]deployment=([\w-]+)/.exec(r.path ?? '')?.[1]
    const d = id ? getDeployment(app, id) : null
    if (!d) return r.message
    const mask = masks.get(d.service_id) ?? deploymentMask(app, d.service_id)
    masks.set(d.service_id, mask)
    return mask(d)(r.message)
  }
}

/** The newest first; `before`: the id of the last one the page has. */
export function listInbox(app: App, before: number | null, limit: number): InboxItem[] {
  const rows = app.db.all<InboxRow>(
    'SELECT * FROM notifications WHERE (:before IS NULL OR id < :before) ORDER BY id DESC LIMIT :limit',
    { before, limit },
  )
  const services = new Set(
    app.db
      .all<{ label: string }>(
        "SELECT p.slug || '/' || s.slug AS label FROM services s JOIN projects p ON p.id = s.project_id",
      )
      .map((s) => s.label),
  )
  const message = shownMessage(app)
  return rows.map((r) => ({
    id: r.id,
    at: r.at,
    event: r.event,
    severity: r.severity,
    title: r.title,
    message: message(r),
    // a link to a service deleted since would open a page that cannot be shown
    path: r.service !== null && !services.has(`${r.project}/${r.service}`) ? null : r.path,
    read: r.read_at !== null,
  }))
}

/** For the bell: how many were not seen yet, and how many of those are a problem rather than news. */
export function unreadInbox(app: App): { total: number; problems: number } {
  return (
    app.db.get<{ total: number; problems: number }>(
      `SELECT COUNT(*) AS total, COALESCE(SUM(severity IN ('error', 'warning')), 0) AS problems
       FROM notifications WHERE read_at IS NULL`,
    ) ?? { total: 0, problems: 0 }
  )
}

/**
 * The page was opened: everything up to `upTo`, the newest it had, counts as read, the older ones it has not loaded
 * yet too. Answers the oldest that was unread, null for none: from there on they are new to the admin.
 */
export function markInboxRead(app: App, upTo: number): number | null {
  const from =
    app.db.get<{ id: number | null }>(
      'SELECT MIN(id) AS id FROM notifications WHERE read_at IS NULL AND id <= :upTo',
      { upTo },
    )?.id ?? null
  if (from === null) return null
  app.db.run('UPDATE notifications SET read_at = :now WHERE read_at IS NULL AND id <= :upTo', {
    now: Date.now(),
    upTo,
  })
  app.bus.change({ kind: 'notifications' })
  return from
}

/** Removes one, and says what it was called; null when it was gone already. */
export function removeFromInbox(app: App, id: number): string | null {
  const row = app.db.get<{ title: string }>('SELECT title FROM notifications WHERE id = :id', { id })
  if (!row) return null
  app.db.run('DELETE FROM notifications WHERE id = :id', { id })
  app.bus.change({ kind: 'notifications' })
  return row.title
}

/** Removes everything up to `upTo`, the newest the admin saw: one that came in since stays. Says how many. */
export function clearInbox(app: App, upTo: number): number {
  const { changes } = app.db.run('DELETE FROM notifications WHERE id <= :upTo', { upTo })
  if (changes > 0) app.bus.change({ kind: 'notifications' })
  return changes
}

/** At the start and daily, with the old audit entries (bootstrap.ts). */
export function pruneInbox(app: App, now = Date.now()): number {
  const { changes } = app.db.run('DELETE FROM notifications WHERE at < :cut', {
    cut: now - KEEP_DAYS * 86_400_000,
  })
  if (changes > 0) app.bus.change({ kind: 'notifications' })
  return changes
}
