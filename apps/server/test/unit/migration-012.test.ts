import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { migrate } from '#/db/migrate.ts'
import { channelEvents } from '#/notify/channels.ts'

// An install from before 012, with notification channels: migrate() ticks the new event `disk` for each, as a channel
// is told only of the events it stores, and leaves the rest of what it stores as it was.
const dir = mkdtempSync(join(tmpdir(), 'space-station-migration-012-'))
const file = join(dir, 'space-station.db')
const log = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => log }
const migrations = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url))

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('migration 012: the server metrics and the disk event', () => {
  it('ticks the new event for the channels that exist, once, and keeps those they had', () => {
    const old = new DatabaseSync(file)
    old.exec(
      'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT',
    )
    const before = readdirSync(migrations)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .slice(0, 11)
    for (const [i, name] of before.entries()) {
      old.exec(readFileSync(join(migrations, name), 'utf8'))
      old.prepare('INSERT INTO schema_migrations VALUES (?, ?, 1)').run(i + 1, name)
    }
    const add = old.prepare(
      `INSERT INTO notification_channels (id, type, name, enabled, config, events) VALUES (?, 'ntfy', ?, ?, '{"url":"x"}', ?)`,
    )
    add.run('c1', 'all', 1, '["deploy-failed","service-status","backup"]')
    add.run('c2', 'off', 0, '["certificate"]')
    add.run('c3', 'has it', 1, '["disk","backup"]')
    old.close()

    migrate(file, join(dir, 'backups'), log as never)

    const db = new DatabaseSync(file)
    const rows = db.prepare('SELECT id, enabled, config, events FROM notification_channels ORDER BY id').all()
    expect(rows).toEqual([
      {
        id: 'c1',
        enabled: 1,
        config: '{"url":"x"}',
        events: '["deploy-failed","service-status","backup","disk"]',
      },
      { id: 'c2', enabled: 0, config: '{"url":"x"}', events: '["certificate","disk"]' },
      { id: 'c3', enabled: 1, config: '{"url":"x"}', events: '["disk","backup"]' },
    ])
    expect(rows.map((r) => channelEvents(r as { events: string }).includes('disk'))).toEqual([
      true,
      true,
      true,
    ])
    expect(db.prepare('SELECT COUNT(*) AS n FROM host_metrics_1m').get()).toEqual({ n: 0 })
    db.close()
  })
})
