import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { FastifyBaseLogger } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'

const quiet = { info() {}, warn() {}, error() {}, debug() {} } as unknown as FastifyBaseLogger
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'panel-sqlite-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('Db.tx', () => {
  /** A database with room for a few more pages only, as on a disk that is almost full. */
  function almostFull(): Db {
    const db = new Db(join(tempDir(), 'full.db'))
    cleanup.push(() => db.close())
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT) STRICT; INSERT INTO t VALUES (1, 'kept')")
    const { page_count: pages } = db.raw.prepare('PRAGMA page_count').get() as { page_count: number }
    db.exec(`PRAGMA max_page_count = ${pages + 2}`)
    return db
  }
  const fill = (db: Db) => {
    for (let i = 0; i < 50; i++) db.run('INSERT INTO t (v) VALUES (:v)', { v: 'x'.repeat(4000) })
  }

  it('says why it failed when SQLite has already rolled back itself, nested or not', () => {
    const db = almostFull()
    expect(() => db.tx(() => fill(db))).toThrow('database or disk is full')
    expect(() => db.tx(() => db.tx(() => fill(db)))).toThrow('database or disk is full')
    // nothing of either is left, and the next transaction works
    db.tx(() => db.run("UPDATE t SET v = 'changed'"))
    expect(db.all('SELECT id, v FROM t')).toEqual([{ id: 1, v: 'changed' }])
  })

  it('still rolls back a transaction that an error left open, and only the nested one when it is caught', () => {
    const db = almostFull()
    const twice = () => {
      db.run("INSERT INTO t VALUES (2, 'gone')")
      db.run("INSERT INTO t VALUES (1, 'taken')")
    }
    expect(() => db.tx(twice)).toThrow(/UNIQUE constraint failed/)
    expect(db.raw.isTransaction).toBe(false)
    db.tx(() => {
      db.run("INSERT INTO t VALUES (3, 'outer')")
      expect(() => db.tx(twice)).toThrow(/UNIQUE constraint failed/)
    })
    expect(db.all('SELECT id FROM t ORDER BY id')).toEqual([{ id: 1 }, { id: 3 }])
  })
})

describe('migrate', () => {
  it('names the migration and the cause when SQLite has already rolled back itself', () => {
    const dir = tempDir()
    const file = join(dir, 'space-station.db')
    const db = new DatabaseSync(file)
    // a trigger that ends the whole transaction, as SQLite does on a full disk
    db.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT;
      CREATE TRIGGER full BEFORE INSERT ON schema_migrations BEGIN SELECT RAISE(ROLLBACK, 'disk is full'); END;`)
    db.close()
    expect(() => migrate(file, join(dir, 'backups'), quiet)).toThrow(
      'Migration 001_init.sql failed: disk is full',
    )
  })

  it("keeps the database to its owner, one that others could read too, with a crash's leftovers", () => {
    const dir = tempDir()
    const file = join(dir, 'space-station.db')
    const mode = (path: string) => statSync(path).mode & 0o777
    migrate(file, join(dir, 'backups'), quiet)
    expect(mode(file)).toBe(0o600)

    // an install from before, stopped by a crash: a WAL left next to it. Both readable by everyone
    writeFileSync(`${file}-wal`, '')
    for (const f of [file, `${file}-wal`]) chmodSync(f, 0o644)
    const crashed = new DatabaseSync(file)
    crashed.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT)')
    cleanup.push(() => crashed.close())
    expect(mode(`${file}-wal`)).toBe(0o644)
    migrate(file, join(dir, 'backups'), quiet)
    expect(existsSync(`${file}-shm`)).toBe(true)
    for (const f of [file, `${file}-wal`, `${file}-shm`]) expect(mode(f), f).toBe(0o600)
  })
})
