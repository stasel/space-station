import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { migrate } from '#/db/migrate.ts'

// An install from before 007, with sessions and sign-ins: migrate() signs everyone out (a session from before has no
// session key) and keeps where the account signed in from as known addresses, so the first sign-in after the upgrade
// is from a known one (trpc/routers/auth.ts).
const dir = mkdtempSync(join(tmpdir(), 'space-station-migration-007-'))
const file = join(dir, 'space-station.db')
const log = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => log }
const migrations = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url))
const DAY = 86_400_000

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('migration 007: session keys', () => {
  it('ends every session and keeps the addresses of live sessions and recent sign-ins', () => {
    const old = new DatabaseSync(file)
    old.exec(
      'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT',
    )
    const before = readdirSync(migrations)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .slice(0, 6)
    for (const [i, name] of before.entries()) {
      old.exec(readFileSync(join(migrations, name), 'utf8'))
      old.prepare('INSERT INTO schema_migrations VALUES (?, ?, 1)').run(i + 1, name)
    }
    const t = Date.now()
    old.exec(
      "INSERT INTO users (id, username, password_hash, created_at, updated_at) VALUES ('u1', 'Admin', 'x', 0, 0)",
    )
    const session = old.prepare(
      `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at, ip, user_agent)
       VALUES (?, 'u1', 0, ?, ?, ?, '')`,
    )
    // signed in 50 days ago and in use since; one expired; one with no address
    session.run('h1', t - DAY, t + 29 * DAY, '192.168.1.20')
    session.run('h2', t - 40 * DAY, t - 10 * DAY, '10.9.9.9')
    session.run('h3', t - DAY, t + 29 * DAY, '')
    const audit = old.prepare('INSERT INTO audit_log (at, actor, action, ip) VALUES (?, ?, ?, ?)')
    audit.run(t - 50 * DAY, 'Admin', 'auth.login', '192.168.1.20')
    // the name as typed at sign-in can differ in case
    audit.run(t - 10 * DAY, 'admin', 'auth.login', '::ffff:192.168.1.30')
    audit.run(t - 40 * DAY, 'Admin', 'auth.login', '192.168.1.40')
    audit.run(t - DAY, 'Admin', 'auth.login_failed', '10.0.0.66')
    audit.run(t - DAY, 'someone', 'auth.login', '10.0.0.67')
    old.close()

    migrate(file, join(dir, 'backups'), log as never)

    const db = new DatabaseSync(file)
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 })
    expect(
      db.prepare('SELECT user_id, address, last_seen_at FROM known_addresses ORDER BY address').all(),
    ).toEqual([
      { user_id: 'u1', address: '192.168.1.20', last_seen_at: t - DAY },
      { user_id: 'u1', address: '::ffff:192.168.1.30', last_seen_at: t - 10 * DAY },
    ])
    expect(
      db.prepare("SELECT name FROM pragma_table_info('sessions') WHERE name = 'key_hash'").get(),
    ).toEqual({
      name: 'key_hash',
    })
    db.close()
  })
})
