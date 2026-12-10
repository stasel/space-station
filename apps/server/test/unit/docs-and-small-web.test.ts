import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { listBackups, manualBackupFile, nightlyBackupFile } from '#/db/migrate.ts'

// docs/server-setup.md#backups against the code: the table names every kind of database copy the panel makes, with
// names the panel's own match, and the restore command, run with sh on a folder laid out like the data folder,
// restores a copy of each kind. So does the command that restores a volume's download into its folder.

const doc = readFileSync(new URL('../../../../docs/server-setup.md', import.meta.url), 'utf8')
const backupsSection = doc.slice(doc.indexOf('\n## Backups\n'), doc.indexOf('\n## Troubleshooting\n'))

/** The `backups/…` rows of the table: their name patterns, e.g. space-station-<date>.db. */
const documented = [...backupsSection.matchAll(/^\| `backups\/([^`]+)`/gm)].map((m) => m[1] as string)

/** A documented pattern as a regular expression for file names. */
const patternRe = (pattern: string) =>
  new RegExp(
    `^${pattern
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace('<date>', '\\d{4}-\\d{2}-\\d{2}')
      .replace('<time>', '[0-9TZ-]+')}$`,
  )

/** A documented pattern filled in the way the panel names its copies (UTC, `:` and `.` as `-`). */
const example = (pattern: string) =>
  pattern
    .replace('T<time>Z', 'T14-03-05-123Z')
    .replace('<time>', '2026-12-06T14-03-05-123Z')
    .replace('<date>', '2026-12-06')

const dirs: string[] = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'panel-docs-backups-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('docs/server-setup.md, Backups', () => {
  it('lists a row for each kind of copy the System page lists', () => {
    const dir = tempDir()
    for (const pattern of documented) writeFileSync(join(dir, example(pattern)), 'copy')
    expect(documented).toHaveLength(3)
    expect(
      listBackups(dir)
        .map((f) => f.kind)
        .sort(),
    ).toEqual(['manual', 'nightly', 'pre-migrate'])
  })

  it("matches the names of Space station's daily copies and of those made with Back up now", () => {
    const at = new Date(Date.UTC(2026, 11, 6, 14, 3, 5, 123))
    const daily = basename(nightlyBackupFile('/x', at))
    const manual = basename(manualBackupFile('/x', at))
    expect(documented.filter((p) => patternRe(p).test(daily))).toEqual(['space-station-<date>.db'])
    expect(documented.filter((p) => patternRe(p).test(manual))).toEqual(['space-station-<date>T<time>Z.db'])
  })

  it('restores a copy of each kind with the same command', () => {
    const command = /sudo sh -c '([^']*before-restore[^']*)'/.exec(backupsSection)?.[1]
    expect(command).toContain('backups/<file>.db')
    for (const pattern of documented) {
      const data = tempDir()
      mkdirSync(join(data, 'backups'))
      const name = example(pattern)
      writeFileSync(join(data, 'backups', name), `copy ${name}`)
      writeFileSync(join(data, 'space-station.db'), 'live')
      writeFileSync(join(data, 'space-station.db-wal'), 'wal')
      writeFileSync(join(data, 'space-station.db-shm'), 'shm')
      const script = (command as string)
        .replace('cd /srv/space-station', `cd '${data}'`)
        .replaceAll('<file>.db', name)
      execFileSync('sh', ['-c', script])
      expect(readFileSync(join(data, 'space-station.db'), 'utf8')).toBe(`copy ${name}`)
      // the live database moved aside with its WAL and SHM files, none left next to the restored copy
      const aside = readdirSync(data).filter((f) => f.startsWith('before-restore-'))
      expect(aside).toHaveLength(1)
      expect(readdirSync(join(data, aside[0] as string)).sort()).toEqual([
        'space-station.db',
        'space-station.db-shm',
        'space-station.db-wal',
      ])
      expect(readdirSync(data).filter((f) => f.startsWith('space-station.db'))).toEqual(['space-station.db'])
    }
  })

  it('changes nothing when the copy does not exist', () => {
    const command = /sudo sh -c '([^']*before-restore[^']*)'/.exec(backupsSection)?.[1] as string
    const data = tempDir()
    mkdirSync(join(data, 'backups'))
    writeFileSync(join(data, 'space-station.db'), 'live')
    const script = command
      .replace('cd /srv/space-station', `cd '${data}'`)
      .replaceAll('<file>.db', 'space-station-1999-01-01.db')
    expect(() => execFileSync('sh', ['-c', script], { stdio: 'ignore' })).toThrow()
    expect(readdirSync(data).sort()).toEqual(['backups', 'space-station.db'])
    expect(readFileSync(join(data, 'space-station.db'), 'utf8')).toBe('live')
  })
})

describe("docs/server-setup.md, restoring a volume's download", () => {
  const command = /sudo sh -c '(mkdir -p \/srv\/space-station\/volumes\/<name>[^']*)'/.exec(
    backupsSection,
  )?.[1] as string

  /** A volume folder with files, an archive laid out like a download (paths relative to `.`), and the command. */
  function setup() {
    const root = tempDir()
    const volume = join(root, 'volumes', 'pg')
    mkdirSync(join(volume, 'old'), { recursive: true })
    writeFileSync(join(volume, 'newer.log'), 'newer than the backup')
    writeFileSync(join(volume, 'old', 'data'), 'current')
    const src = join(root, 'src')
    mkdirSync(join(src, 'old'), { recursive: true })
    writeFileSync(join(src, 'old', 'data'), 'from the backup')
    const here = join(root, 'here')
    mkdirSync(here)
    execFileSync('tar', ['czf', join(here, 'pg-20261206-140305.tar.gz'), '-C', src, '.'])
    const run = (file: string) =>
      execFileSync(
        'sh',
        [
          '-c',
          command.replaceAll('/srv/space-station/volumes/<name>', `'${volume}'`).replaceAll('<file>', file),
        ],
        { cwd: here, stdio: 'ignore' },
      )
    return { volume, run }
  }

  it('replaces every file in the folder with the backup', () => {
    expect(command).toContain('find . -mindepth 1 -delete')
    const { volume, run } = setup()
    run('pg-20261206-140305')
    expect(readdirSync(volume)).toEqual(['old'])
    expect(readFileSync(join(volume, 'old', 'data'), 'utf8')).toBe('from the backup')
  })

  it('changes nothing when the archive is missing', () => {
    const { volume, run } = setup()
    expect(() => run('pg-19990101-000000')).toThrow()
    expect(readdirSync(volume).sort()).toEqual(['newer.log', 'old'])
    expect(readFileSync(join(volume, 'old', 'data'), 'utf8')).toBe('current')
  })

  it('on a new server, makes the folder first and unpacks the backup into it', () => {
    const { volume, run } = setup()
    rmSync(join(volume, '..'), { recursive: true })
    run('pg-20261206-140305')
    expect(readdirSync(volume)).toEqual(['old'])
    expect(readFileSync(join(volume, 'old', 'data'), 'utf8')).toBe('from the backup')
  })
})
