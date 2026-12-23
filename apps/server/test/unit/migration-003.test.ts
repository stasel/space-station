import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { migrate } from '#/db/migrate.ts'

// An install made before 002 and 003, with deployments of every kind: migrate() adds tracked_images and fills it with
// the images deployments pulled by reference, as 'backfill' (never removed automatically), one row per image.
const dir = mkdtempSync(join(tmpdir(), 'space-station-migration-003-'))
const file = join(dir, 'space-station.db')
const log = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => log }

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('migration 003: tracked images', () => {
  it('backfills the pulled images of a database made with 001 only', () => {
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
      "INSERT INTO services (id, project_id, slug, name, created_at, updated_at) VALUES ('s1', 'p1', 'web', 'Web', 1, 1)",
    )
    const deploy = old.prepare(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, image_ref, image_id, repo_digest, git_sha, created_at)
       VALUES (?, 's1', ?, 'superseded', 'manual', '{}', ?, ?, ?, ?, ?)`,
    )
    // one pulled image, deployed twice: one row, first seen at the first deploy
    deploy.run('d1', 1, 'nginx:1.27', 'sha256:aaa', 'nginx@sha256:111', null, 100)
    deploy.run('d2', 2, 'nginx:1.27', 'sha256:aaa', 'nginx@sha256:111', null, 200)
    // a GitHub build (a commit, no pull), a local image (no repo digest) and a deploy that never got an image
    deploy.run('d3', 3, 'space-station/demo-web:abc', 'sha256:bbb', null, 'abc123', 300)
    deploy.run('d4', 4, 'my-local:dev', 'sha256:ccc', null, null, 400)
    deploy.run('d5', 5, 'redis:7', null, null, null, 500)
    old.close()

    migrate(file, join(dir, 'backups'), log as never)

    const db = new DatabaseSync(file)
    expect(db.prepare('SELECT * FROM tracked_images').all()).toEqual([
      {
        image_id: 'sha256:aaa',
        ref: 'nginx:1.27',
        kind: 'backfill',
        first_seen_at: 100,
        unused_since: null,
        // added by 008
        written: null,
      },
    ])
    // applied, whatever later migrations ran after it
    expect(db.prepare('SELECT version FROM schema_migrations WHERE version = 3').get()).toEqual({
      version: 3,
    })
    db.close()
  })
})
