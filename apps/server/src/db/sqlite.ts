import { chmodSync, closeSync, existsSync, openSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'

export type Params = Record<string, SQLInputValue | boolean | undefined>

/**
 * Keeps a database file to its owner (0600). The data folder's own mode may let every user of the server in (Docker
 * creates a missing one as 0755), and the database holds password hashes, sessions and plain variables. Called before
 * SQLite opens the file: SQLite would create it as the umask allows, and gives its -wal and -shm the file's own mode.
 * Those a crash left behind are tightened too.
 */
export function ownerOnly(file: string): void {
  // only when it is missing: closing any handle on a file drops this process's SQLite locks on it
  if (!existsSync(file)) closeSync(openSync(file, 'a', 0o600))
  for (const f of [file, `${file}-wal`, `${file}-shm`])
    try {
      chmodSync(f, 0o600)
    } catch {
      // not there, or not ours to change (another owner, a file system without modes): no reason not to start
    }
}

/**
 * A thin wrapper over node:sqlite: cached prepared statements, typed row helpers and nested transactions.
 * Booleans become 0/1 and undefined becomes NULL, because node:sqlite accepts neither.
 */
export class Db {
  readonly raw: DatabaseSync
  readonly #cache = new Map<string, StatementSync>()
  #depth = 0

  constructor(file: string) {
    this.raw = new DatabaseSync(file, { enableForeignKeyConstraints: true, timeout: 5000 })
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;')
  }

  #stmt(sql: string): StatementSync {
    let s = this.#cache.get(sql)
    if (!s) {
      s = this.raw.prepare(sql)
      this.#cache.set(sql, s)
    }
    return s
  }

  get<T>(sql: string, params: Params = {}): T | undefined {
    return this.#stmt(sql).get(bind(params)) as T | undefined
  }

  all<T>(sql: string, params: Params = {}): T[] {
    return this.#stmt(sql).all(bind(params)) as T[]
  }

  run(sql: string, params: Params = {}): { changes: number; lastInsertRowid: number } {
    const r = this.#stmt(sql).run(bind(params))
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) }
  }

  exec(sql: string): void {
    this.raw.exec(sql)
  }

  /** Runs fn in a transaction (a savepoint when nested). Writes are serialized by SQLite's IMMEDIATE lock. */
  tx<T>(fn: () => T): T {
    const depth = this.#depth
    const sp = `sp${depth}`
    this.raw.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`)
    this.#depth++
    try {
      const result = fn()
      if (result instanceof Promise) throw new Error('Db.tx callbacks must be synchronous')
      this.raw.exec(depth === 0 ? 'COMMIT' : `RELEASE ${sp}`)
      return result
    } catch (err) {
      // On a full disk or an I/O error SQLite has already rolled the whole transaction back: a ROLLBACK would fail, and
      // its error would hide the one that says why
      if (this.raw.isTransaction) this.raw.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`)
      throw err
    } finally {
      this.#depth--
    }
  }

  close(): void {
    this.#cache.clear()
    this.raw.close()
  }
}

function bind(params: Params): Record<string, SQLInputValue> {
  const out: Record<string, SQLInputValue> = {}
  for (const [k, v] of Object.entries(params)) {
    out[k] = v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v
  }
  return out
}

export const now = (): number => Date.now()
