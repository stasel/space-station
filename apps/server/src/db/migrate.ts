import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { FastifyBaseLogger } from 'fastify'

const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url))

interface Migration {
  version: number
  name: string
  sql: string
}

function loadMigrations(): Migration[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((f) => ({
      version: Number(f.slice(0, 3)),
      name: f,
      sql: readFileSync(join(MIGRATIONS_DIR, f), 'utf8'),
    }))
}

/**
 * Applies pending migrations on a dedicated connection.
 * - The DB is copied with VACUUM INTO before anything changes (only when it already holds data).
 * - Foreign keys are switched off before BEGIN (SQLite ignores the pragma inside a transaction) so table
 *   rebuilds don't cascade, then foreign_key_check must come back clean before COMMIT.
 */
export function migrate(dbFile: string, backupDir: string, log: FastifyBaseLogger): void {
  const db = new DatabaseSync(dbFile, { timeout: 10_000 })
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT',
    )
    const applied = new Set(
      (db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[]).map(
        (r) => r.version,
      ),
    )
    const pending = loadMigrations().filter((m) => !applied.has(m.version))
    if (pending.length === 0) return

    if (applied.size > 0) {
      const target = join(backupDir, `pre-migrate-${new Date().toISOString().replace(/[:.]/g, '-')}.db`)
      writeCopy(db, backupDir, target)
      log.info({ target }, 'database backed up before migrating')
    }

    db.exec('PRAGMA foreign_keys = OFF')
    for (const m of pending) {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec(m.sql)
        const violations = db.prepare('PRAGMA foreign_key_check').all()
        if (violations.length > 0)
          throw new Error(`${m.name} leaves ${violations.length} foreign key violations`)
        db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
          m.version,
          m.name,
          Date.now(),
        )
        db.exec('COMMIT')
        log.info({ migration: m.name }, 'migration applied')
      } catch (err) {
        db.exec('ROLLBACK')
        throw new Error(`Migration ${m.name} failed: ${(err as Error).message}`, { cause: err })
      }
    }
    db.exec('PRAGMA foreign_keys = ON')
  } finally {
    db.close()
  }
}

/** A consistent copy of the live DB, e.g. for the nightly backup or a download from the System page. */
export function backupDatabase(db: DatabaseSync, target: string): void {
  db.prepare('VACUUM INTO ?').run(target)
}

const NIGHTLY = /^space-station-\d{4}-\d{2}-\d{2}\.db$/
/** What a copy interrupted by a crash (or older versions, which copied straight to the name) can leave behind. */
const LEFTOVER = /\.db(?:\.tmp|\.tmp-journal|-journal)$/
const MANUAL = /^space-station-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/
const PRE_MIGRATE = /^pre-migrate-.+\.db$/

/** How many nightly copies are kept, and how many of those made on demand. */
export const NIGHTLY_KEEP = 7

export interface BackupFile {
  name: string
  /** A daily copy, one made on demand (Back up now on the System page) or one made before a migration. */
  kind: 'nightly' | 'manual' | 'pre-migrate'
  size: number
  /** When the copy was written (its mtime). */
  at: number
}

/** The database copies in the backup folder, newest first; nothing when there is no folder (yet). */
export function listBackups(backupDir: string): BackupFile[] {
  let names: string[]
  try {
    names = readdirSync(backupDir)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw err
  }
  const out: BackupFile[] = []
  for (const name of names) {
    const kind = NIGHTLY.test(name)
      ? 'nightly'
      : MANUAL.test(name)
        ? 'manual'
        : PRE_MIGRATE.test(name)
          ? 'pre-migrate'
          : null
    if (!kind) continue
    try {
      const st = statSync(join(backupDir, name))
      if (st.isFile()) out.push({ name, kind, size: st.size, at: st.mtimeMs })
    } catch {
      // removed meanwhile
    }
  }
  return out.sort((a, b) => b.at - a.at)
}

/** backups/space-station-<UTC date>.db */
export function nightlyBackupFile(backupDir: string, now = new Date()): string {
  return join(backupDir, `space-station-${now.toISOString().slice(0, 10)}.db`)
}

/**
 * A copy made on demand: backups/space-station-<UTC date and time>.db, e.g.
 * space-station-2026-12-06T14-03-05-123Z.db.
 */
export function manualBackupFile(backupDir: string, now = new Date()): string {
  return join(backupDir, `space-station-${now.toISOString().replace(/[:.]/g, '-')}.db`)
}

/** fsync of a file, or of a folder for the names in it. */
function syncPath(path: string): void {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Writes `target` as a copy of the live DB that only the owner can read, and only whole: VACUUM INTO neither syncs its
 * output nor survives a crash midway, so the copy is made under a temporary name that no copy's pattern matches, synced,
 * and then renamed. A crash or a power loss leaves the old `target` (or none), never part of a copy. Leftovers of
 * copies cut short earlier go first; every copy is made here, synchronously, so none of them is one in the making.
 */
function writeCopy(db: DatabaseSync, backupDir: string, target: string): void {
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  for (const f of readdirSync(backupDir)) if (LEFTOVER.test(f)) rmSync(join(backupDir, f), { force: true })
  const tmp = `${target}.tmp`
  try {
    backupDatabase(db, tmp)
    chmodSync(tmp, 0o600)
    syncPath(tmp)
    renameSync(tmp, target)
  } catch (err) {
    rmSync(tmp, { force: true })
    rmSync(`${tmp}-journal`, { force: true })
    throw err
  }
  try {
    syncPath(backupDir)
  } catch {
    // a file system that cannot sync a folder: the copy is whole, only its new name may not survive a power loss
  }
}

/**
 * Whether `file` is a whole database copy. Copies are only renamed into place once whole, but an older version wrote
 * them straight to the name: a crash then could leave an empty or a cut-off one.
 */
function isWholeCopy(file: string): boolean {
  try {
    if (statSync(file).size === 0) return false
    const copy = new DatabaseSync(file, { readOnly: true })
    try {
      return (
        (copy.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined)?.quick_check ===
        'ok'
      )
    } finally {
      copy.close()
    }
  } catch {
    return false
  }
}

/** Today's (`now`'s) daily copy, when one was made and is whole. */
export function existingNightlyBackup(backupDir: string, now = new Date()): string | null {
  const target = nightlyBackupFile(backupDir, now)
  return isWholeCopy(target) ? target : null
}

/** Removes the oldest of the copies `kind` matches, keeping the newest `keep`. Their names sort by time. */
function pruneCopies(backupDir: string, kind: RegExp, keep: number): void {
  const copies = readdirSync(backupDir)
    .filter((f) => kind.test(f))
    .sort()
  for (const f of copies.slice(0, Math.max(0, copies.length - keep)))
    rmSync(join(backupDir, f), { force: true })
}

/**
 * The daily copy: backups/space-station-<date>.db, readable by the owner only, keeping the newest `keep` of them.
 * A day's copy is never replaced: after an older copy was restored, the first start would otherwise overwrite today's
 * copy, perhaps the only one left of the state before the restore. Only one that is not whole (see isWholeCopy) is.
 * Pre-migration copies are named differently and never pruned; copies made on demand (manualBackup) are named by
 * the time and pruned by their own count. Secrets inside stay encrypted with the master key, which is not part of the
 * copy.
 */
export function nightlyBackup(
  db: DatabaseSync,
  backupDir: string,
  keep = NIGHTLY_KEEP,
  now = new Date(),
): string {
  const existing = existingNightlyBackup(backupDir, now)
  if (existing) return existing
  const target = nightlyBackupFile(backupDir, now)
  writeCopy(db, backupDir, target)
  pruneCopies(backupDir, NIGHTLY, keep)
  return target
}

/** Refuses a copy on demand in the very millisecond another one was made: it would get the same name. */
export class BackupRunningError extends Error {
  constructor() {
    super('A copy of the database is being made right now. Try again in a moment.')
    this.name = 'BackupRunningError'
  }
}

/**
 * A copy made on demand (Back up now on the System page), like the daily one: readable by the owner only, the newest
 * `keep` of them kept. It is named by the time (manualBackupFile), so it never replaces a copy, and it leaves the
 * daily copies alone: those are pruned by their own count. Copies are made synchronously (writeCopy), so two never
 * overlap; a second one within the same millisecond throws BackupRunningError.
 */
export async function manualBackup(
  db: DatabaseSync,
  backupDir: string,
  keep = NIGHTLY_KEEP,
  now = new Date(),
): Promise<string> {
  const target = manualBackupFile(backupDir, now)
  if (existsSync(target)) throw new BackupRunningError()
  writeCopy(db, backupDir, target)
  pruneCopies(backupDir, MANUAL, keep)
  return target
}
