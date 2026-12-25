import { FILE_VERSIONS_KEEP, type FileVersionKind } from '@space-station/shared'
import { afterEach, describe, expect, it } from 'vitest'
import {
  dropVersions,
  keepVersion,
  latestVersion,
  listVersions,
  moveVersions,
  versionContent,
} from '#/core/file-history.ts'
import { sha256Of } from '#/docker/volume-files.ts'
import { type FilesApp, filesApp } from './file-fakes.ts'

// The history of the files edited on the Files page (core/file-history.ts): what it keeps and for how long, that the
// content is sealed in the database, and that a history follows its file through a rename and goes with it.

const open: FilesApp[] = []
afterEach(async () => {
  for (const s of open.splice(0)) await s.close()
})

function setup() {
  const s = filesApp()
  open.push(s)
  const keep = (
    path: string,
    text: string,
    o: { volume?: string; kind?: FileVersionKind; actor?: string; maxBytes?: number } = {},
  ) =>
    keepVersion(s.app, {
      volume: o.volume ?? 'conf',
      path,
      kind: o.kind ?? 'saved',
      actor: o.actor ?? 'admin',
      bytes: Buffer.from(text),
      sha256: sha256Of(Buffer.from(text)),
      maxBytes: o.maxBytes,
    })
  /** The texts a file's history holds, newest first. */
  const texts = (path: string, volume = 'conf') =>
    listVersions(s.app, volume, path).map(
      (v) => versionContent(s.app, volume, path, v.id)?.bytes.toString() ?? null,
    )
  return { ...s, keep, texts }
}

describe('a file’s history', () => {
  it('lists its versions newest first, each with who wrote it and what it held', () => {
    const s = setup()
    const found = s.keep('app.yml', 'port: 80\n', { kind: 'found', actor: '' })
    const saved = s.keep('app.yml', 'port: 8080\n')
    const versions = listVersions(s.app, 'conf', 'app.yml')
    expect(versions).toMatchObject([
      {
        id: saved,
        kind: 'saved',
        actor: 'admin',
        size: 11,
        sha256: sha256Of(Buffer.from('port: 8080\n')),
      },
      { id: found, kind: 'found', actor: '', size: 9 },
    ])
    expect(versions.every((v) => Math.abs(v.at - Date.now()) < 60_000)).toBe(true)
    expect(latestVersion(s.app, 'conf', 'app.yml')?.id).toBe(saved)
    expect(versionContent(s.app, 'conf', 'app.yml', found)).toMatchObject({
      version: { id: found, kind: 'found' },
      bytes: Buffer.from('port: 80\n'),
    })
    expect(listVersions(s.app, 'conf', 'other.yml')).toEqual([])
    expect(latestVersion(s.app, 'conf', 'other.yml')).toBeNull()
  })

  it('is of one file of one volume: a version is not given by another path', () => {
    const s = setup()
    const id = s.keep('app.yml', 'a\n')
    s.keep('app.yml', 'other volume\n', { volume: 'data' })
    expect(versionContent(s.app, 'conf', 'App.yml', id)).toBeNull()
    expect(versionContent(s.app, 'data', 'app.yml', id)).toBeNull()
    expect(versionContent(s.app, 'conf', 'app.yml', id + 50)).toBeNull()
    expect(s.texts('app.yml')).toEqual(['a\n'])
    expect(s.texts('app.yml', 'data')).toEqual(['other volume\n'])
  })

  it('keeps the content sealed in the database', () => {
    const s = setup()
    s.keep('app.env', 'DB_PASSWORD=hunter2\n')
    const rows = s.db.all<{ content: string; path: string }>('SELECT path, content FROM file_versions')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.path).toBe('app.env')
    expect(rows[0]?.content).not.toContain('hunter2')
    expect(rows[0]?.content).not.toContain(Buffer.from('DB_PASSWORD=hunter2\n').toString('base64'))
    expect(s.app.box.open(rows[0]?.content ?? '')).toBe('DB_PASSWORD=hunter2\n')
  })

  it('holds text only, and an empty file is text', () => {
    const s = setup()
    expect(() =>
      keepVersion(s.app, {
        volume: 'conf',
        path: 'blob.bin',
        kind: 'found',
        actor: '',
        bytes: Buffer.from([0x63, 0xff, 0xfe]),
        sha256: sha256Of(Buffer.from([0x63, 0xff, 0xfe])),
      }),
    ).toThrow('Only text files have a history')
    expect(listVersions(s.app, 'conf', 'blob.bin')).toEqual([])
    s.keep('empty.conf', '')
    expect(s.texts('empty.conf')).toEqual([''])
    // what a byte order mark and a CRLF are in a file, they are in its history
    s.keep('win.ini', '\ufeffa = 1\r\n')
    expect(s.texts('win.ini')).toEqual(['\ufeffa = 1\r\n'])
  })

  it('keeps the newest versions of a file, and those of another file all the same', () => {
    const s = setup()
    s.keep('other.yml', 'other\n')
    for (let i = 1; i <= FILE_VERSIONS_KEEP + 5; i++) s.keep('app.yml', `v${i}\n`)
    const texts = s.texts('app.yml')
    expect(texts).toHaveLength(FILE_VERSIONS_KEEP)
    expect(texts[0]).toBe(`v${FILE_VERSIONS_KEEP + 5}\n`)
    expect(texts.at(-1)).toBe('v6\n')
    expect(s.texts('other.yml')).toEqual(['other\n'])
  })

  it('keeps no more content than its limit over all files: the oldest go, never the one just kept', () => {
    const s = setup()
    const ten = 'x'.repeat(10)
    s.keep('a.conf', ten, { maxBytes: 35 })
    s.keep('b.conf', ten, { maxBytes: 35 })
    s.keep('a.conf', ten, { maxBytes: 35 })
    expect(s.texts('a.conf')).toHaveLength(2)
    // the fourth is over the limit: the oldest of all goes, which is a.conf's first
    s.keep('c.conf', ten, { maxBytes: 35 })
    expect(s.texts('a.conf')).toHaveLength(1)
    expect(s.texts('b.conf')).toHaveLength(1)
    // one that is larger than the limit alone stays, with nothing else
    const big = s.keep('big.conf', 'y'.repeat(100), { maxBytes: 35 })
    expect(s.db.all<{ id: number }>('SELECT id FROM file_versions')).toEqual([{ id: big }])
  })

  it('reads a kind it does not know as a save', () => {
    const s = setup()
    const id = s.keep('app.yml', 'a\n')
    s.db.run(`UPDATE file_versions SET kind = 'imported' WHERE id = :id`, { id })
    expect(latestVersion(s.app, 'conf', 'app.yml')?.kind).toBe('saved')
  })
})

describe('a rename', () => {
  it('moves the history of a file, and of every file in a folder, and of nothing with a name that starts alike', () => {
    const s = setup()
    s.keep('sites/a.conf', 'a\n')
    s.keep('sites/old/b.conf', 'b\n')
    s.keep('sites-old/c.conf', 'c\n')
    s.keep('sites', 'a file of another time\n', { volume: 'data' })
    moveVersions(s.app, 'conf', 'sites', 'conf.d')
    expect(s.texts('conf.d/a.conf')).toEqual(['a\n'])
    expect(s.texts('conf.d/old/b.conf')).toEqual(['b\n'])
    expect(s.texts('sites/a.conf')).toEqual([])
    expect(s.texts('sites-old/c.conf')).toEqual(['c\n'])
    expect(s.texts('sites', 'data')).toEqual(['a file of another time\n'])

    moveVersions(s.app, 'conf', 'conf.d/a.conf', 'main.conf')
    expect(s.texts('main.conf')).toEqual(['a\n'])
    expect(s.texts('conf.d/a.conf')).toEqual([])
    expect(s.texts('conf.d/old/b.conf')).toEqual(['b\n'])
  })

  it('drops what the new name had of history: it was of a file that is gone', () => {
    const s = setup()
    s.keep('new.conf', 'of an earlier new.conf\n')
    s.keep('old.conf', 'a\n')
    s.keep('old.conf', 'b\n')
    moveVersions(s.app, 'conf', 'old.conf', 'new.conf')
    expect(s.texts('new.conf')).toEqual(['b\n', 'a\n'])
    expect(s.texts('old.conf')).toEqual([])
  })

  it('takes a name as it is written: % and _ match themselves only', () => {
    const s = setup()
    s.keep('100%/a.conf', 'percent\n')
    s.keep('100x/a.conf', 'x\n')
    s.keep('a_b/c.conf', 'underscore\n')
    s.keep('axb/c.conf', 'x\n')
    moveVersions(s.app, 'conf', '100%', 'all')
    moveVersions(s.app, 'conf', 'a_b', 'ab')
    expect(s.texts('all/a.conf')).toEqual(['percent\n'])
    expect(s.texts('100x/a.conf')).toEqual(['x\n'])
    expect(s.texts('ab/c.conf')).toEqual(['underscore\n'])
    expect(s.texts('axb/c.conf')).toEqual(['x\n'])
    expect(dropVersions(s.app, 'conf', '100_')).toBe(0)
  })
})

describe('a delete', () => {
  it('drops the history of a file, of a folder with what it holds, or of a whole volume', () => {
    const s = setup()
    s.keep('app.yml', 'a\n')
    s.keep('app.yml', 'b\n')
    s.keep('app.yml.bak', 'bak\n')
    s.keep('sites/a.conf', 'a\n')
    s.keep('sites/old/b.conf', 'b\n')
    s.keep('sites2/c.conf', 'c\n')
    s.keep('app.yml', 'other volume\n', { volume: 'data' })

    expect(dropVersions(s.app, 'conf', 'app.yml')).toBe(2)
    expect(s.texts('app.yml')).toEqual([])
    expect(s.texts('app.yml.bak')).toEqual(['bak\n'])

    expect(dropVersions(s.app, 'conf', 'sites')).toBe(2)
    expect(s.texts('sites2/c.conf')).toEqual(['c\n'])
    expect(dropVersions(s.app, 'conf', 'sites')).toBe(0)

    expect(dropVersions(s.app, 'conf')).toBe(2)
    expect(s.texts('sites2/c.conf')).toEqual([])
    expect(s.texts('app.yml', 'data')).toEqual(['other volume\n'])
    // the volume's own folder is the whole volume
    expect(dropVersions(s.app, 'data', '')).toBe(1)
    expect(s.db.all('SELECT id FROM file_versions')).toEqual([])
  })
})
