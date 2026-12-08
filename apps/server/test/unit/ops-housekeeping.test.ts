import { randomBytes } from 'node:crypto'
import {
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { FastifyBaseLogger } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSession, listSessions, purgeExpiredSessions, validateSession } from '#/auth/sessions.ts'
import { startPanel } from '#/bootstrap.ts'
import { loadConfig } from '#/config.ts'
import { audit, listAudit, pruneAudit } from '#/db/audit.ts'
import { migrate, nightlyBackup, nightlyBackupFile } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { MasterKeyError, openSecretBox, SecretBox } from '#/security/secretbox.ts'

// the real calls, watched: in what order a database copy is synced and renamed
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync), renameSync: vi.fn(fs.renameSync) }
})

const quiet = { info() {}, warn() {}, error() {}, debug() {} } as unknown as FastifyBaseLogger
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'panel-ops-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A migrated database in a temp dir, as the panel opens it. */
function freshDb(dir = tempDir()) {
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet)
  const db = new Db(file)
  cleanup.push(() => {
    try {
      db.close()
    } catch {
      // closed by the test
    }
  })
  return { dir, db, keyFile: join(dir, 'master.key') }
}

type Fixture = ReturnType<typeof freshDb>

const writeKey = (file: string, key: Buffer) =>
  writeFileSync(file, `${key.toString('base64')}\n`, { mode: 0o600 })
const sealedVars = (sealed: string) =>
  JSON.stringify({ TOKEN: { value: sealed, secret: true, buildArg: false } })
const project = (t: Fixture, cols: { shared_vars?: string; shared_vars_draft?: string } = {}) =>
  t.db.run(
    `INSERT INTO projects (id, slug, name, shared_vars, shared_vars_draft, created_at, updated_at)
     VALUES ('p1', 'shop', 'Shop', :v, :d, 0, 0)`,
    { v: cols.shared_vars ?? '{}', d: cols.shared_vars_draft ?? null },
  )
const service = (t: Fixture, cols: { spec?: string; draft?: string } = {}) => {
  project(t)
  t.db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, draft, created_at, updated_at)
     VALUES ('s1', 'p1', 'web', 'Web', :s, :d, 0, 0)`,
    { s: cols.spec ?? null, d: cols.draft ?? null },
  )
}
const deployment = (t: Fixture, cols: { spec?: string; env?: string }) => {
  service(t)
  t.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, created_at)
     VALUES ('d1', 's1', 1, 'active', 'deploy', :s, :e, 0)`,
    { s: cols.spec ?? '{}', e: cols.env ?? null },
  )
}

/** Every place an install from before settings.keyCheck keeps sealed values. */
const SEALED_IN: [string, (t: Fixture, sealed: string) => void][] = [
  ['the GitHub token', (t, s) => new Settings(t.db).set('githubToken', s)],
  [
    'a DNS token',
    (t, s) =>
      t.db.run(
        `INSERT INTO dns_credentials (id, provider, label, token, created_at, updated_at)
         VALUES ('c1', 'digitalocean', 'DO', :s, 0, 0)`,
        { s },
      ),
  ],
  ['a shared variable', (t, s) => project(t, { shared_vars: sealedVars(s) })],
  ['a staged shared variable', (t, s) => project(t, { shared_vars_draft: sealedVars(s) })],
  [
    'a service variable',
    (t, s) => service(t, { spec: JSON.stringify({ variables: JSON.parse(sealedVars(s)) }) }),
  ],
  [
    'a staged service variable',
    (t, s) => service(t, { draft: JSON.stringify({ variables: JSON.parse(sealedVars(s)) }) }),
  ],
  ['a deployment env', (t, s) => deployment(t, { env: s })],
  [
    'a deployed variable',
    (t, s) => deployment(t, { spec: JSON.stringify({ variables: JSON.parse(sealedVars(s)) }) }),
  ],
]

describe('master key', () => {
  it('is created on a first run, with a check value that later starts verify', () => {
    const t = freshDb()
    const first = openSecretBox(t.keyFile, t.db, new Settings(t.db))
    expect(first.created).toBe(true)
    expect(statSync(t.keyFile).mode & 0o777).toBe(0o600)
    const check = new Settings(t.db).get('keyCheck')
    expect(check && first.box.isSealed(check)).toBe(true)

    const again = openSecretBox(t.keyFile, t.db, new Settings(t.db))
    expect(again.created).toBe(false)
    expect(again.box.open(first.box.seal('same key'))).toBe('same key')
    expect(new Settings(t.db).get('keyCheck')).toBe(check)
  })

  it('is not created again for a database that already holds sealed values', () => {
    const t = freshDb()
    const { box } = openSecretBox(t.keyFile, t.db, new Settings(t.db))
    project(t, { shared_vars: sealedVars(box.seal('s3cret')) })
    rmSync(t.keyFile)
    expect(() => openSecretBox(t.keyFile, t.db, new Settings(t.db))).toThrow(MasterKeyError)
    expect(() => openSecretBox(t.keyFile, t.db, new Settings(t.db))).toThrow(/master\.key .*is missing/)
    expect(existsSync(t.keyFile)).toBe(false)
  })

  it('is refused when it does not belong to the database', () => {
    const t = freshDb()
    openSecretBox(t.keyFile, t.db, new Settings(t.db))
    const check = new Settings(t.db).get('keyCheck')
    writeKey(t.keyFile, randomBytes(32))
    expect(() => openSecretBox(t.keyFile, t.db, new Settings(t.db))).toThrow(
      /does not belong to this database/,
    )
    expect(new Settings(t.db).get('keyCheck')).toBe(check)
  })

  describe.each(SEALED_IN)('on an install from before the key check, with %s', (_, seed) => {
    const oldInstall = () => {
      const t = freshDb()
      const key = randomBytes(32)
      writeKey(t.keyFile, key)
      seed(t, new SecretBox(key).seal('s3cret'))
      return { t, key }
    }

    it('accepts the right key and stores the check', () => {
      const { t, key } = oldInstall()
      const { box, created } = openSecretBox(t.keyFile, t.db, new Settings(t.db))
      expect(created).toBe(false)
      const check = new Settings(t.db).get('keyCheck')
      expect(check && new SecretBox(key).isSealed(check) && box.open(check)).toBeTruthy()
    })

    it('refuses a missing key', () => {
      const { t } = oldInstall()
      rmSync(t.keyFile)
      expect(() => openSecretBox(t.keyFile, t.db, new Settings(t.db))).toThrow(/is missing/)
      expect(existsSync(t.keyFile)).toBe(false)
      expect(new Settings(t.db).get('keyCheck')).toBeNull()
    })

    it('refuses a wrong key', () => {
      const { t } = oldInstall()
      writeKey(t.keyFile, randomBytes(32))
      expect(() => openSecretBox(t.keyFile, t.db, new Settings(t.db))).toThrow(/does not belong/)
      expect(new Settings(t.db).get('keyCheck')).toBeNull()
    })
  })
})

describe('sessions', () => {
  it('lists only live sessions and purges expired ones', () => {
    const t = freshDb()
    t.db.run(
      "INSERT INTO users (id, username, password_hash, created_at, updated_at) VALUES ('u1', 'admin', 'x', 0, 0)",
    )
    const live = createSession(t.db, 'u1', '10.0.0.1', 'live browser')
    createSession(t.db, 'u1', '10.0.0.2', 'abandoned browser')
    t.db.run("UPDATE sessions SET expires_at = :t WHERE ip = '10.0.0.2'", { t: Date.now() - 1000 })

    expect(listSessions(t.db, 'u1').map((s) => s.ip)).toEqual(['10.0.0.1'])
    expect(purgeExpiredSessions(t.db)).toBe(1)
    expect(t.db.get('SELECT COUNT(*) AS n FROM sessions')).toEqual({ n: 1 })
    expect(validateSession(t.db, live)?.userId).toBe('u1')
  })
})

describe('audit log', () => {
  it('keeps a year of entries', () => {
    const t = freshDb()
    audit(t.db, { actor: 'admin', action: 'auth.login_failed' })
    audit(t.db, { actor: 'admin', action: 'project.create' })
    t.db.run("UPDATE audit_log SET at = :t WHERE action = 'auth.login_failed'", {
      t: Date.now() - 366 * 86_400_000,
    })
    expect(pruneAudit(t.db)).toBe(1)
    expect(listAudit(t.db, 10).map((e) => e.action)).toEqual(['project.create'])
  })
})

describe('nightly database copy', () => {
  it("never replaces a day's copy, e.g. with an older state restored that day", () => {
    const dir = tempDir()
    const backups = join(dir, 'backups')
    const db = new DatabaseSync(join(dir, 'space-station.db'))
    cleanup.push(() => db.close())
    db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('state of 12-05')")
    const file = nightlyBackup(db, backups, 7, new Date(Date.UTC(2026, 11, 5, 10)))
    expect(file).toBe(nightlyBackupFile(backups, new Date(Date.UTC(2026, 11, 5))))

    db.exec("UPDATE t SET v = 'restored copy of 12-03'")
    expect(nightlyBackup(db, backups, 7, new Date(Date.UTC(2026, 11, 5, 15)))).toBe(file)
    const copy = new DatabaseSync(file, { readOnly: true })
    expect(copy.prepare('SELECT v FROM t').get()).toEqual({ v: 'state of 12-05' })
    copy.close()

    // the next day gets a copy of its own
    const next = nightlyBackup(db, backups, 7, new Date(Date.UTC(2026, 11, 6, 10)))
    const nextCopy = new DatabaseSync(next, { readOnly: true })
    expect(nextCopy.prepare('SELECT v FROM t').get()).toEqual({ v: 'restored copy of 12-03' })
    nextCopy.close()
  })

  it('is renamed into place only once whole and synced, and replaces a cut-off copy a crash left behind', () => {
    const dir = tempDir()
    const backups = join(dir, 'backups')
    mkdirSync(backups)
    const day = new Date(Date.UTC(2026, 11, 6, 3))
    const file = nightlyBackupFile(backups, day)
    // what an older version left when the power went during VACUUM INTO: an empty copy and its journal, plus a
    // temporary copy that a crash cut off
    writeFileSync(file, '')
    writeFileSync(`${file}-journal`, 'x')
    writeFileSync(join(backups, 'space-station-2026-12-05.db.tmp'), 'x')
    writeFileSync(join(backups, 'space-station-2026-12-05.db.tmp-journal'), 'x')
    const db = new DatabaseSync(join(dir, 'space-station.db'))
    cleanup.push(() => db.close())
    db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('state of 12-06')")
    const sync = vi.mocked(fsyncSync)
    const rename = vi.mocked(renameSync)
    sync.mockClear()
    rename.mockClear()
    expect(nightlyBackup(db, backups, 7, day)).toBe(file)
    // the copy is synced before its rename, then the folder that holds the new name
    expect(sync).toHaveBeenCalledTimes(2)
    expect(rename.mock.calls).toEqual([[`${file}.tmp`, file]])
    const [copySynced, folderSynced] = sync.mock.invocationCallOrder
    expect(rename.mock.invocationCallOrder[0]).toBeGreaterThan(copySynced ?? Number.POSITIVE_INFINITY)
    expect(rename.mock.invocationCallOrder[0]).toBeLessThan(folderSynced ?? 0)
    expect(readdirSync(backups)).toEqual([basename(file)])
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const copy = new DatabaseSync(file, { readOnly: true })
    expect(copy.prepare('SELECT v FROM t').get()).toEqual({ v: 'state of 12-06' })
    copy.close()
  })
})

describe('panel start', () => {
  /** A panel on its own data dir. Docker is pointed at a socket that doesn't exist, so it is never touched. */
  const start = (dir: string) =>
    startPanel(
      {
        ...loadConfig({
          SPACE_STATION_DATA_DIR: dir,
          SPACE_STATION_HOST: '127.0.0.1',
          SPACE_STATION_PORT: '0',
          NODE_ENV: 'test',
          SPACE_STATION_LOG_LEVEL: 'silent',
          SPACE_STATION_DOCKER_HOST: `unix://${join(dir, 'no-docker.sock')}`,
        }),
        port: 0,
      },
      { retryDocker: false },
    )

  it('refuses to start without the master key of an existing database', async () => {
    const dir = tempDir()
    await (await start(dir)).close()
    rmSync(join(dir, 'master.key'))
    await expect(start(dir)).rejects.toThrow(MasterKeyError)
    expect(existsSync(join(dir, 'master.key'))).toBe(false)
  })

  it("purges expired sessions and keeps today's database copy", async () => {
    const dir = tempDir()
    let panel = await start(dir)
    const today = nightlyBackupFile(join(dir, 'backups'))
    expect(existsSync(today)).toBe(true)
    const db = panel.app.db
    db.run(
      "INSERT INTO users (id, username, password_hash, created_at, updated_at) VALUES ('u1', 'a', 'x', 0, 0)",
    )
    createSession(db, 'u1', '10.0.0.2', 'abandoned browser')
    db.run('UPDATE sessions SET expires_at = :t', { t: Date.now() - 1000 })
    // as after restoring an older copy: its last backup was long ago
    panel.app.settings.set('lastBackupAt', Date.now() - 3 * 86_400_000)
    const before = readFileSync(today)
    await panel.close()

    panel = await start(dir)
    try {
      expect(panel.app.db.get('SELECT COUNT(*) AS n FROM sessions')).toEqual({ n: 0 })
      expect(readFileSync(today).equals(before)).toBe(true)
    } finally {
      await panel.close()
    }
  })

  it("replaces today's database copy when a crash left it empty", async () => {
    const dir = tempDir()
    let panel = await start(dir)
    const today = nightlyBackupFile(join(dir, 'backups'))
    panel.app.settings.set('lastBackupAt', Date.now() - 3 * 86_400_000)
    await panel.close()
    writeFileSync(today, '')

    panel = await start(dir)
    try {
      expect(statSync(today).size).toBeGreaterThan(0)
      expect(panel.app.settings.get('lastBackupAt')).toBeGreaterThan(Date.now() - 60_000)
    } finally {
      await panel.close()
    }
  })
})
