import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TRPCError } from '@trpc/server'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { listAudit } from '#/db/audit.ts'
import { manualBackup, migrate, nightlyBackup, nightlyBackupFile } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { Notifier } from '#/notify/notifier.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// Back up now (System page): system.backupNow makes a copy of the database on demand, next to the daily ones, against
// throwaway data dirs. No Docker, no HTTP.

const quiet = {
  info() {},
  warn() {},
  debug() {},
  trace() {},
  fatal() {},
  error() {},
  child() {
    return quiet
  },
}

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

/** A panel's data dir with a migrated database, and the parts of App the System router uses. */
function panel() {
  const dataDir = mkdtempSync(join(tmpdir(), 'panel-backup-now-'))
  dirs.push(dataDir)
  migrate(join(dataDir, 'space-station.db'), join(dataDir, 'backups'), quiet as never)
  const db = new Db(join(dataDir, 'space-station.db'))
  const app = {
    cfg: { dataDir },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    settings: new Settings(db),
  } as unknown as App
  app.notify = new Notifier(app)
  const backups = join(dataDir, 'backups')
  return { app, db, backups, api: caller(app) }
}

const caller = (app: App, signedIn = true) =>
  appRouter.createCaller({
    app,
    user: signedIn ? { userId: 'u1', username: 'admin', tokenHash: 'x' } : null,
    token: signedIn ? 't' : null,
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  })

const MANUAL_NAME = /^space-station-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/

/** What a copy holds: the names of the projects in it. */
function projectsIn(file: string): string[] {
  const copy = new DatabaseSync(file, { readOnly: true })
  try {
    return (copy.prepare('SELECT name FROM projects ORDER BY name').all() as { name: string }[]).map(
      (r) => r.name,
    )
  } finally {
    copy.close()
  }
}

const addProject = (db: Db, name: string) =>
  db.run('INSERT INTO projects (id, name, slug, created_at, updated_at) VALUES (:id, :name, :slug, 0, 0)', {
    id: `p-${name}`,
    name,
    slug: name,
  })

describe('system.backupNow', () => {
  it("makes an owner-only copy of the database now, next to the day's copy, and counts it as the last backup", async () => {
    const { app, db, backups, api } = panel()
    addProject(db, 'before')
    const daily = nightlyBackup(db.raw, backups)
    // the day's copy exists: a copy on demand neither waits for tomorrow nor replaces it
    addProject(db, 'after')
    app.settings.set('lastBackupError', 'the disk was full last night')

    const made = await api.system.backupNow()
    expect(made.name).toMatch(MANUAL_NAME)
    const file = join(backups, made.name)
    expect(made.size).toBe(statSync(file).size)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(projectsIn(file)).toEqual(['after', 'before'])
    expect(projectsIn(daily)).toEqual(['before'])

    const shown = await api.system.backups()
    expect(shown.files.map((f) => [f.name, f.kind])).toEqual([
      [made.name, 'manual'],
      [basename(daily), 'nightly'],
    ])
    expect(shown.lastBackupAt).toBeGreaterThan(Date.now() - 60_000)
    expect(shown.lastBackupError).toBeNull()
    const [entry] = listAudit(db, 1)
    expect(entry).toMatchObject({
      actor: 'admin',
      action: 'system.backup',
      target: 'database',
      ip: '127.0.0.1',
    })
    expect(entry?.detail).toContain(made.name)
  })

  it('refuses a second copy in the same millisecond (its name is taken), and makes the next one after it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const { backups, api } = panel()
      const [first, second] = await Promise.allSettled([api.system.backupNow(), api.system.backupNow()])
      expect(first.status).toBe('fulfilled')
      expect(second.status).toBe('rejected')
      const err = (second as PromiseRejectedResult).reason
      expect(err).toBeInstanceOf(TRPCError)
      expect(err).toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/being made right now/) })
      expect(readdirSync(backups).filter((f) => MANUAL_NAME.test(f))).toHaveLength(1)

      vi.advanceTimersByTime(1)
      const next = await api.system.backupNow()
      expect(readdirSync(backups).filter((f) => MANUAL_NAME.test(f))).toContain(next.name)
      expect(readdirSync(backups).filter((f) => MANUAL_NAME.test(f))).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('another data dir backs up at the same time', async () => {
    const a = panel()
    const b = panel()
    const [ra, rb] = await Promise.all([a.api.system.backupNow(), b.api.system.backupNow()])
    expect(readdirSync(a.backups)).toContain(ra.name)
    expect(readdirSync(b.backups)).toContain(rb.name)
  })

  it('records why a copy failed, shows and audits it, and the next copy clears it', async () => {
    const { app, db, backups, api } = panel()
    const told = vi.spyOn(app.notify, 'backupDone')
    // a file where the backup folder goes: no copy can be written
    writeFileSync(backups, '')
    const failed = api.system.backupNow()
    await expect(failed).rejects.toBeInstanceOf(TRPCError)
    await expect(failed).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: expect.stringMatching(/^The backup failed: \S/),
    })
    expect(told.mock.calls).toEqual([[false]])
    const reason = app.settings.get('lastBackupError')
    expect(reason).toMatch(/\S/)
    const shown = await api.system.backups()
    expect(shown.lastBackupError).toBe(reason)
    expect(shown.lastBackupAt).toBeNull()
    expect(listAudit(db, 1)[0]).toMatchObject({ action: 'system.backup', detail: `failed: ${reason}` })

    rmSync(backups)
    const made = await api.system.backupNow()
    expect(app.settings.get('lastBackupError')).toBeNull()
    expect(told.mock.calls).toEqual([[false], [true]])
    expect((await api.system.backups()).files.map((f) => f.name)).toEqual([made.name])
  })

  it('needs a signed-in admin', async () => {
    const { app, backups } = panel()
    await expect(caller(app, false).system.backupNow()).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(statSync(backups, { throwIfNoEntry: false })).toBeUndefined()
  })
})

describe('manualBackup', () => {
  it('keeps the newest seven copies made on demand, and never touches the daily or pre-migration ones', async () => {
    const { db, backups } = panel()
    mkdirSync(backups, { recursive: true })
    const preMigrate = 'pre-migrate-2026-01-01T09-00-00-000Z.db'
    writeFileSync(join(backups, preMigrate), '')
    for (let day = 1; day <= 3; day++) nightlyBackup(db.raw, backups, 7, new Date(Date.UTC(2026, 0, day)))
    const made: string[] = []
    for (let i = 0; i < 9; i++)
      made.push(await manualBackup(db.raw, backups, 7, new Date(Date.UTC(2026, 0, 3, 10, i, 5, 250))))

    expect(basename(made[0] ?? '')).toBe('space-station-2026-01-03T10-00-05-250Z.db')
    expect(readdirSync(backups).sort()).toEqual(
      [
        preMigrate,
        nightlyBackupFile(backups, new Date(Date.UTC(2026, 0, 1))),
        nightlyBackupFile(backups, new Date(Date.UTC(2026, 0, 2))),
        nightlyBackupFile(backups, new Date(Date.UTC(2026, 0, 3))),
        ...made.slice(2),
      ]
        .map((f) => basename(f))
        .sort(),
    )
  })

  // root writes to a read-only folder all the same
  it.skipIf(process.getuid?.() === 0)(
    'a copy that cannot be written leaves nothing behind and holds nothing',
    async () => {
      const { db, backups } = panel()
      mkdirSync(backups, { recursive: true })
      // a folder the copy cannot be written to (the owner may still list it)
      chmodSync(backups, 0o500)
      try {
        await expect(manualBackup(db.raw, backups)).rejects.toThrow()
        expect(readdirSync(backups)).toEqual([])
      } finally {
        chmodSync(backups, 0o700)
      }
      // the folder is free again: a failed copy does not hold it
      await expect(manualBackup(db.raw, backups)).resolves.toMatch(/\.db$/)
    },
  )
})
