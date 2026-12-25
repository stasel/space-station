import { FOLDER_ENTRIES_MAX } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import { CALL_TIMEOUT_MS } from '#/docker/client.ts'
import { STALE_HELPER_SECONDS } from '#/docker/volume-backup.ts'
import {
  fileWriteCommand,
  HELPER_FRESH_MS,
  HELPER_IDLE_MS,
  HELPER_LIFE_SECONDS,
  parseFolderListing,
  sha256Of,
} from '#/docker/volume-files.ts'

// What needs no Docker of the Files page's file access (docker/volume-files.ts): reading a folder's listing as the
// helper writes it, whatever the names in it hold, and that a path reaches the helper's script as an argument,
// never as part of its text. The Docker suite (test/docker/volume-files.test.ts) runs every operation for real.

/** One record of a listing, as `stat -c '%F|%s|%Y|%u|%g|%a|%n//'` writes it for an entry `find .` named. */
const record = (
  type: string,
  name: string | Buffer,
  o: { size?: number; mode?: string; uid?: number } = {},
) =>
  Buffer.concat([
    Buffer.from(`${type}|${o.size ?? 12}|1700000000|${o.uid ?? 0}|0|${o.mode ?? '644'}|./`),
    Buffer.from(name),
    Buffer.from('//\n'),
  ])
const listing = (...records: Buffer[]) => Buffer.concat(records)
const names = (out: Buffer, opts?: { max?: number; cut?: boolean }) =>
  parseFolderListing(out, opts).entries.map((e) => e.name)

describe('a folder’s listing', () => {
  it('gives each entry with its kind, size, time, owner and mode', () => {
    const list = parseFolderListing(
      listing(
        record('regular file', 'default.conf', { size: 312, uid: 101, mode: '640' }),
        record('directory', 'conf.d', { size: 4096, mode: '755' }),
        record('regular empty file', '.keep', { size: 0 }),
        record('symbolic link', 'current', { size: 7, mode: '777' }),
        record('socket', 'app.sock', { size: 0 }),
        record('fifo', 'events', { size: 0 }),
      ),
    )
    expect(list).toEqual({
      entries: [
        {
          name: 'conf.d',
          kind: 'folder',
          size: 4096,
          modifiedAt: 1_700_000_000_000,
          mode: '755',
          uid: 0,
          gid: 0,
        },
        { name: '.keep', kind: 'file', size: 0, modifiedAt: 1_700_000_000_000, mode: '644', uid: 0, gid: 0 },
        {
          name: 'app.sock',
          kind: 'other',
          size: 0,
          modifiedAt: 1_700_000_000_000,
          mode: '644',
          uid: 0,
          gid: 0,
        },
        {
          name: 'current',
          kind: 'link',
          size: 7,
          modifiedAt: 1_700_000_000_000,
          mode: '777',
          uid: 0,
          gid: 0,
        },
        {
          name: 'default.conf',
          kind: 'file',
          size: 312,
          modifiedAt: 1_700_000_000_000,
          mode: '640',
          uid: 101,
          gid: 0,
        },
        {
          name: 'events',
          kind: 'other',
          size: 0,
          modifiedAt: 1_700_000_000_000,
          mode: '644',
          uid: 0,
          gid: 0,
        },
      ],
      truncated: false,
      hidden: 0,
    })
    expect(parseFolderListing(Buffer.alloc(0))).toEqual({ entries: [], truncated: false, hidden: 0 })
  })

  it('sorts folders first, then names as people read them', () => {
    expect(
      names(
        listing(
          record('regular file', 'data10.yml'),
          record('regular file', 'Zeta.conf'),
          record('directory', 'sites'),
          record('regular file', 'data2.yml'),
          record('regular file', 'alpha.conf'),
          record('directory', 'Certs'),
        ),
      ),
    ).toEqual(['Certs', 'sites', 'alpha.conf', 'data2.yml', 'data10.yml', 'Zeta.conf'])
  })

  it('takes a name as it is: spaces, bars, quotes, a leading dash, any script', () => {
    const odd = [
      'my notes.txt',
      'a|b|c.conf',
      '-rf',
      '$(reboot)',
      'it\'s "here"',
      'größe.yml',
      '日本語.json',
      '.',
      '*',
    ]
    // `find .` never names an entry `.`; a record that says so is no entry
    expect(names(listing(...odd.map((n) => record('regular file', n)))).sort()).toEqual(
      odd.filter((n) => n !== '.').sort(),
    )
  })

  it('hides an entry no call could name, and counts it', () => {
    const list = parseFolderListing(
      listing(
        record('regular file', 'fine.conf'),
        // bytes that are no UTF-8
        record('regular file', Buffer.from([0x63, 0x61, 0x66, 0xe9])),
        record('regular file', 'two\nlines'),
        record('regular file', 'bell\u0007'),
      ),
    )
    expect(list.entries.map((e) => e.name)).toEqual(['fine.conf'])
    expect(list.hidden).toBe(3)
  })

  it('reads a name that holds a line feed and a record of its own as one name, never as a second entry', () => {
    const forged = 'a\ndirectory|4096|1700000000|0|0|755|./etc'
    const list = parseFolderListing(listing(record('regular file', forged), record('regular file', 'b')))
    expect(list.entries.map((e) => [e.name, e.kind])).toEqual([['b', 'file']])
    expect(list.hidden).toBe(1)
  })

  it('drops the part of a record that output cut off left, and says the listing is not whole', () => {
    const whole = listing(record('regular file', 'a.conf'), record('regular file', 'b.conf'))
    const cut = Buffer.concat([whole, record('regular file', 'c.conf').subarray(0, 30)])
    expect(parseFolderListing(cut, { cut: true })).toMatchObject({ truncated: true, hidden: 0 })
    expect(names(cut, { cut: true })).toEqual(['a.conf', 'b.conf'])
    // the same bytes of a listing that ended on its own are just what was listed
    expect(parseFolderListing(whole)).toMatchObject({ truncated: false })
  })

  it('lists at most as many entries as the page shows, the first by name', () => {
    const many = listing(...Array.from({ length: 30 }, (_, i) => record('regular file', `f${30 - i}.conf`)))
    const list = parseFolderListing(many, { max: 5 })
    expect(list.entries.map((e) => e.name)).toEqual(['f1.conf', 'f2.conf', 'f3.conf', 'f4.conf', 'f5.conf'])
    expect(list.truncated).toBe(true)
    expect(parseFolderListing(many, { max: 30 }).truncated).toBe(false)
    expect(parseFolderListing(many).entries).toHaveLength(30)
    expect(FOLDER_ENTRIES_MAX).toBeGreaterThan(30)
  })

  it('skips what is no record: a stat line with a field missing, a size that is no number, no ./ before the name', () => {
    expect(
      names(
        listing(
          Buffer.from('regular file|12|1700000000|0|0|./short//\n'),
          Buffer.from('regular file|big|1700000000|0|0|644|./nan//\n'),
          Buffer.from('regular file|12|1700000000|0|0|999|./mode//\n'),
          Buffer.from('regular file|12|1700000000|0|0|644|name//\n'),
          Buffer.from('find: ./gone: No such file or directory//\n'),
          record('regular file', 'kept.conf'),
        ),
      ),
    ).toEqual(['kept.conf'])
  })
})

describe('the command that writes a file', () => {
  it('passes the folder, the name and what the content must be as arguments, never in the script', () => {
    const bytes = Buffer.from('listen 80;\n')
    const cmd = fileWriteCommand('conf.d/$(reboot) `x`.conf', bytes, 'new')
    expect(cmd.slice(0, 2)).toEqual(['sh', '-c'])
    expect(cmd.slice(3)).toEqual(['sh', 'conf.d', '$(reboot) `x`.conf', 'new', '11', sha256Of(bytes)])
    expect(cmd[2]).not.toContain('reboot')
    expect(cmd[2]).not.toContain('listen 80')
    // a file directly in the volume's folder: the folder is the empty path
    expect(fileWriteCommand('app.yml', bytes, 'a'.repeat(64)).slice(4, 7)).toEqual([
      '',
      'app.yml',
      'a'.repeat(64),
    ])
    // the script is the same whatever is written
    expect(fileWriteCommand('other', Buffer.from('x'), 'new')[2]).toBe(cmd[2])
  })
})

describe('a helper', () => {
  it('is gone before a download would remove it as one left behind, and outlives a pause in the editing', () => {
    // with room for Docker's clock, which runs apart from this one on Docker Desktop
    expect(HELPER_LIFE_SECONDS).toBeLessThanOrEqual(STALE_HELPER_SECONDS - 60)
    expect(HELPER_IDLE_MS / 1000).toBeLessThan(HELPER_LIFE_SECONDS)
  })

  it('takes new calls for most of its life, and none so late that its end could cut one short', () => {
    // the longest call is a delete of two minutes, with Docker's own calls around it
    expect(HELPER_LIFE_SECONDS * 1000 - HELPER_FRESH_MS).toBeGreaterThan(120_000 + CALL_TIMEOUT_MS)
    // and a helper is of use for longer than an edit takes
    expect(HELPER_FRESH_MS).toBeGreaterThanOrEqual(HELPER_IDLE_MS)
  })
})
