import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { migrate } from '#/db/migrate.ts'

// An install made before 002: its database has only 001 applied, and a service. migrate() must add the icon colour
// and leave the service as it was, with Auto ('') as its colour.
const dir = mkdtempSync(join(tmpdir(), 'space-station-migration-002-'))
const file = join(dir, 'space-station.db')
const log = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => log }

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('migration 002: service icon colour', () => {
  it('upgrades a database made with 001 only and keeps its services', () => {
    const init = readFileSync(
      fileURLToPath(new URL('../../src/db/migrations/001_init.sql', import.meta.url)),
      'utf8',
    )
    const old = new DatabaseSync(file)
    old.exec(
      'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT',
    )
    old.exec(init)
    old.exec("INSERT INTO schema_migrations VALUES (1, '001_init.sql', 1)")
    old.exec(
      "INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('p1', 'demo', 'Demo', 1, 1)",
    )
    old.exec(
      "INSERT INTO services (id, project_id, slug, name, icon, created_at, updated_at) VALUES ('s1', 'p1', 'web', 'Web', 'globe', 1, 1)",
    )
    old.close()

    migrate(file, join(dir, 'backups'), log as never)

    const db = new DatabaseSync(file)
    expect(db.prepare('SELECT id, slug, icon, icon_color FROM services').all()).toEqual([
      { id: 's1', slug: 'web', icon: 'globe', icon_color: '' },
    ])
    expect(db.prepare('SELECT version FROM schema_migrations WHERE version = 2').get()).toEqual({
      version: 2,
    })
    db.close()
  })
})
