import { type Db, now } from './sqlite.ts'

export interface AuditEntry {
  actor: string
  action: string
  target?: string
  detail?: string
  ip?: string
}

export function audit(db: Db, e: AuditEntry): void {
  db.run(
    'INSERT INTO audit_log (at, actor, action, target, detail, ip) VALUES (:at, :actor, :action, :target, :detail, :ip)',
    {
      at: now(),
      actor: e.actor,
      action: e.action,
      target: e.target ?? '',
      detail: (e.detail ?? '').slice(0, 4000),
      ip: e.ip ?? '',
    },
  )
}

export interface AuditRow {
  id: number
  at: number
  actor: string
  action: string
  target: string
  detail: string
  ip: string
}

export function listAudit(db: Db, limit: number, beforeId?: number): AuditRow[] {
  return db.all<AuditRow>(
    'SELECT * FROM audit_log WHERE (:before IS NULL OR id < :before) ORDER BY id DESC LIMIT :limit',
    { before: beforeId ?? null, limit },
  )
}

/** Run at start and daily: the audit log keeps a year of entries. */
export function pruneAudit(db: Db, keepDays = 365): number {
  return db.run('DELETE FROM audit_log WHERE at < :cut', { cut: now() - keepDays * 86_400_000 }).changes
}
