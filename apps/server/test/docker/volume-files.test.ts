import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FILE_EDIT_MAX } from '@space-station/shared'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { execCollect } from '#/docker/exec.ts'
import { runFolderHelper } from '#/docker/folder-helper.ts'
import { baseLabels, instanceFilter, LABEL } from '#/docker/labels.ts'
import { claimVolumeDelete } from '#/docker/volume-backup.ts'
import { DockerVolumeFiles, fileWriteCommand, sha256Of, VolumeFileError } from '#/docker/volume-files.ts'
import { bootPanel, type Harness } from './harness.ts'

// The files of a volume for real (docker/volume-files.ts): every operation of the Files page through its helper
// container, against a volume's folder in a test instance's data dir. What a file's owner and permissions are is set
// and read from inside a container, as that is where they count (Docker Desktop shows the Mac its own).

let h: Harness
let files: DockerVolumeFiles
const run = Math.floor(Math.random() * 1e6)
/** Volumes are server-wide and the Docker tests share one prefix: names of this run's own. */
const volume = `files${run}`
const folder = (name = volume) => join(realpathSync(h.panel.app.cfg.dataDir), 'volumes', name)

/** Runs a script in a helper of the test's own, as root with what changing owners takes, in the volume's folder. */
async function inVolume(script: string, name = volume): Promise<string> {
  const r = await runFolderHelper(h.panel.app.docker.get().docker, h.panel.app.instanceId, {
    hostPath: folder(name),
    readOnly: false,
    script: `cd /folder && ${script}`,
    capAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER'],
    timeoutMs: 20_000,
  })
  if (r.code !== 0) throw new Error(`setup script failed (${r.code}): ${r.stderr}`)
  return r.stdout.trim()
}

/** The file helpers of this instance: kept ones run, with the volume's name as a label. */
async function fileHelpers(name = volume) {
  const { docker } = h.panel.app.docker.get()
  const all = await docker.listContainers({ all: true, filters: instanceFilter(h.panel.app.instanceId) })
  return all.filter((c) => c.Labels[LABEL.role] === 'probe' && c.Labels[LABEL.volume] === name)
}

const failsWith = async (p: Promise<unknown>, code: VolumeFileError['code'], message?: RegExp | string) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(VolumeFileError)
  expect((err as VolumeFileError).code).toBe(code)
  if (message) expect((err as VolumeFileError).message).toMatch(message)
}

beforeAll(async () => {
  h = await bootPanel()
  files = new DockerVolumeFiles(h.panel.app)
  mkdirSync(join(folder(), 'conf.d'), { recursive: true })
  writeFileSync(join(folder(), 'app.yml'), 'name: demo\nport: 8080\n')
  writeFileSync(join(folder(), 'conf.d', 'default.conf'), 'listen 80;\n')
  writeFileSync(join(folder(), 'empty'), '')
  writeFileSync(join(folder(), 'data.bin'), Buffer.from([0x00, 0xff, 0x10, 0x00]))
  writeFileSync(join(folder(), 'big.log'), Buffer.alloc(FILE_EDIT_MAX + 1, 0x61))
  writeFileSync(join(folder(), 'with space | and bar.txt'), 'x')
  writeFileSync(join(folder(), 'ünïcode ☃.txt'), 'y')
  symlinkSync('conf.d/default.conf', join(folder(), 'current.conf'))
  symlinkSync('conf.d', join(folder(), 'enabled'))
  symlinkSync('/etc/passwd', join(folder(), 'escape'))
  symlinkSync('../../master.key', join(folder(), 'key'))
  symlinkSync('nowhere', join(folder(), 'broken'))
}, 120_000)

afterAll(async () => {
  await files?.close()
  await h?.close()
})

describe('listing a folder', () => {
  it('lists the entries with what they are, folders first, names as they are', async () => {
    const list = await files.list(volume, '')
    expect(list.path).toBe('')
    expect(list.truncated).toBe(false)
    expect(list.entries.map((e) => [e.name, e.kind])).toEqual([
      ['conf.d', 'folder'],
      ['app.yml', 'file'],
      ['big.log', 'file'],
      ['broken', 'link'],
      ['current.conf', 'link'],
      ['data.bin', 'file'],
      ['empty', 'file'],
      ['enabled', 'link'],
      ['escape', 'link'],
      ['key', 'link'],
      ['ünïcode ☃.txt', 'file'],
      ['with space | and bar.txt', 'file'],
    ])
    const app = list.entries.find((e) => e.name === 'app.yml')
    expect(app?.size).toBe(22)
    expect(app?.mode).toMatch(/^[0-7]{3}$/)
    expect(Math.abs((app?.modifiedAt ?? 0) - Date.now())).toBeLessThan(120_000)
    expect(list.entries.find((e) => e.name === 'big.log')?.size).toBe(FILE_EDIT_MAX + 1)
    expect(list.entries.find((e) => e.name === 'empty')?.size).toBe(0)
  })

  it('lists a folder inside, and one reached through a link by its own path', async () => {
    expect((await files.list(volume, 'conf.d')).entries.map((e) => e.name)).toEqual(['default.conf'])
    const linked = await files.list(volume, 'enabled')
    expect(linked.path).toBe('conf.d')
    expect(linked.entries.map((e) => e.name)).toEqual(['default.conf'])
  })

  it('counts a name it cannot address instead of listing it', async () => {
    await inVolume(`mkdir odd && touch "odd/$(printf 'two\\nlines')" odd/fine`)
    const list = await files.list(volume, 'odd')
    expect(list.entries.map((e) => e.name)).toEqual(['fine'])
    expect(list.hidden).toBe(1)
    await files.remove(volume, 'odd')
  })

  it('says what is wrong with a path that is no folder', async () => {
    await failsWith(files.list(volume, 'gone'), 'not-found', 'gone is not there any more')
    await failsWith(files.list(volume, 'app.yml'), 'wrong-kind', 'app.yml is not a folder')
    // a link out of the volume is never followed, whatever it leads to
    await failsWith(files.list(volume, 'escape'), 'link', 'leads out of the volume')
    await failsWith(files.list(volume, 'key'), 'link', 'leads out of the volume')
  })
})

describe('reading a file', () => {
  it('gives a small file with the hash a save names', async () => {
    const r = await files.read(volume, 'app.yml')
    expect(r.path).toBe('app.yml')
    expect(r.stat).toMatchObject({ kind: 'file', size: 22 })
    expect(r.bytes?.toString()).toBe('name: demo\nport: 8080\n')
    expect(r.sha256).toBe(sha256Of(Buffer.from('name: demo\nport: 8080\n')))
    const empty = await files.read(volume, 'empty')
    expect(empty.bytes?.length).toBe(0)
    expect(empty.sha256).toBe(sha256Of(Buffer.alloc(0)))
  })

  it('gives bytes as they are, and none of a file too large to edit or of a folder', async () => {
    expect([...((await files.read(volume, 'data.bin')).bytes ?? [])]).toEqual([0x00, 0xff, 0x10, 0x00])
    const big = await files.read(volume, 'big.log')
    expect(big.stat.size).toBe(FILE_EDIT_MAX + 1)
    expect(big.bytes).toBeNull()
    expect(big.sha256).toBeNull()
    const dir = await files.read(volume, 'conf.d')
    expect(dir.stat.kind).toBe('folder')
    expect(dir.bytes).toBeNull()
  })

  it('reads names with spaces, bars and letters beyond ASCII', async () => {
    expect((await files.read(volume, 'with space | and bar.txt')).bytes?.toString()).toBe('x')
    expect((await files.read(volume, 'ünïcode ☃.txt')).bytes?.toString()).toBe('y')
  })

  it('follows a link inside the volume and names where it leads', async () => {
    const r = await files.read(volume, 'current.conf')
    expect(r.path).toBe('conf.d/default.conf')
    expect(r.bytes?.toString()).toBe('listen 80;\n')
    expect((await files.read(volume, 'enabled/default.conf')).path).toBe('conf.d/default.conf')
    const dir = await files.read(volume, 'enabled')
    expect(dir).toMatchObject({ path: 'conf.d', stat: { kind: 'folder' } })
  })

  it('never reads through a link that leads out of the volume, or nowhere', async () => {
    await failsWith(
      files.read(volume, 'escape'),
      'link',
      'escape is a link that leads out of the volume, to /etc/passwd',
    )
    await failsWith(files.read(volume, 'key'), 'link', 'to ../../master.key')
    await failsWith(files.read(volume, 'broken'), 'link', 'broken is a link to nowhere that is not there')
    await failsWith(files.read(volume, 'nope.txt'), 'not-found')
    await failsWith(files.read(volume, 'gone/nope.txt'), 'not-found')
  })
})

describe('writing a file', () => {
  it('writes in place: the owner, the permissions and the file itself stay', async () => {
    await inVolume('echo old > owned.conf && chown 1234:4321 owned.conf && chmod 640 owned.conf')
    const before = await inVolume("stat -c '%i %u:%g %a' owned.conf")
    const read = await files.read(volume, 'owned.conf')
    const written = await files.write(volume, 'owned.conf', Buffer.from('new content\n'), read.sha256 ?? '')
    expect(written.sha256).toBe(sha256Of(Buffer.from('new content\n')))
    expect(written.stat).toMatchObject({ kind: 'file', size: 12, uid: 1234, gid: 4321, mode: '640' })
    expect(await inVolume("stat -c '%i %u:%g %a' owned.conf")).toBe(before)
    expect(readFileSync(join(folder(), 'owned.conf'), 'utf8')).toBe('new content\n')
  })

  it('refuses a file that is not what was read, and leaves it as it is', async () => {
    await failsWith(
      files.write(volume, 'owned.conf', Buffer.from('mine\n'), sha256Of(Buffer.from('old\n'))),
      'changed',
      'owned.conf changed on the server since it was opened',
    )
    expect(readFileSync(join(folder(), 'owned.conf'), 'utf8')).toBe('new content\n')
    await failsWith(files.write(volume, 'owned.conf', Buffer.from('mine\n'), 'new'), 'exists')
    await failsWith(
      files.write(volume, 'vanished.conf', Buffer.from('mine\n'), sha256Of(Buffer.from('x'))),
      'not-found',
    )
    await failsWith(files.write(volume, 'conf.d', Buffer.from('x'), sha256Of(Buffer.from('x'))), 'wrong-kind')
    await failsWith(
      files.write(volume, 'gone/new.conf', Buffer.from('x'), 'new'),
      'not-found',
      'The folder gone is not there any more',
    )
    await failsWith(files.write(volume, 'app.yml/new.conf', Buffer.from('x'), 'new'), 'wrong-kind')
  })

  it("gives a new file its folder's owner, and its permissions without the execute bits", async () => {
    await inVolume('mkdir private && chown 1500:1600 private && chmod 750 private')
    const written = await files.write(volume, 'private/new.yml', Buffer.from('a: 1\n'), 'new')
    expect(written.stat).toMatchObject({ uid: 1500, gid: 1600, mode: '640', size: 5 })
    expect(await inVolume('cat private/new.yml')).toBe('a: 1')
  })

  it('writes an empty file, and one as large as the editor takes', async () => {
    const first = await files.write(volume, 'sizes.txt', Buffer.from('something'), 'new')
    const emptied = await files.write(volume, 'sizes.txt', Buffer.alloc(0), first.sha256)
    expect(emptied.stat.size).toBe(0)
    const large = randomBytes(FILE_EDIT_MAX)
    const written = await files.write(volume, 'sizes.txt', large, emptied.sha256)
    expect(written.stat.size).toBe(FILE_EDIT_MAX)
    expect(readFileSync(join(folder(), 'sizes.txt')).equals(large)).toBe(true)
    // and a shorter one after a longer one: nothing of the old content is left behind it
    const short = await files.write(volume, 'sizes.txt', Buffer.from('short\n'), written.sha256)
    expect(short.stat.size).toBe(6)
    expect(readFileSync(join(folder(), 'sizes.txt'), 'utf8')).toBe('short\n')
  })

  it('leaves nothing behind in the folder, and the helper ready for the next write', async () => {
    const before = (await files.list(volume, '')).entries.map((e) => e.name)
    const first = await files.write(volume, 'twice.txt', Buffer.from('one\n'), 'new')
    const second = await files.write(volume, 'twice.txt', Buffer.from('two\n'), first.sha256)
    expect(second.stat.size).toBe(4)
    await files.remove(volume, 'twice.txt')
    expect((await files.list(volume, '')).entries.map((e) => e.name)).toEqual(before)
    // several writes at once take their turn
    const names = ['p1.txt', 'p2.txt', 'p3.txt']
    await Promise.all(names.map((n) => files.write(volume, n, Buffer.from(`${n}\n`), 'new')))
    for (const n of names) {
      expect(readFileSync(join(folder(), n), 'utf8')).toBe(`${n}\n`)
      await files.remove(volume, n)
    }
  })

  it('writes what a link inside the volume leads to, and nothing through one that leads out', async () => {
    const read = await files.read(volume, 'current.conf')
    await files.write(volume, 'current.conf', Buffer.from('listen 8080;\n'), read.sha256 ?? '')
    expect(readFileSync(join(folder(), 'conf.d', 'default.conf'), 'utf8')).toBe('listen 8080;\n')
    expect((await files.list(volume, '')).entries.find((e) => e.name === 'current.conf')?.kind).toBe('link')
    await failsWith(files.write(volume, 'escape', Buffer.from('x'), sha256Of(Buffer.from('x'))), 'link')
    await failsWith(files.write(volume, 'broken', Buffer.from('x'), sha256Of(Buffer.from('x'))), 'link')
    await failsWith(files.write(volume, 'escape', Buffer.from('x'), 'new'), 'exists')
  })
})

describe('a write the disk has no room for', () => {
  // A folder of 256 KB of memory stands in for a full disk: the script is the one a save runs, in a container of the
  // test's own (the instance's labels, so the harness removes it whatever happens).
  it('leaves the file as it was, and a new file not there', async () => {
    const { docker } = h.panel.app.docker.get()
    const box = await docker.createContainer({
      Image: 'busybox:1.37',
      Cmd: ['sleep', '120'],
      Labels: { ...baseLabels(h.panel.app.instanceId, 'probe') },
      NetworkDisabled: true,
      HostConfig: {
        NetworkMode: 'none',
        AutoRemove: true,
        Tmpfs: { '/folder': 'rw,size=256k', '/tmp': 'rw,size=4m' },
      },
    })
    await box.start()
    try {
      const write = (path: string, bytes: Buffer, expect: string) =>
        execCollect(docker, box, fileWriteCommand(path, bytes, expect), { stdin: bytes, timeoutMs: 20_000 })
      const small = randomBytes(100 * 1024)
      expect((await write('app.conf', small, 'new')).code).toBe(0)
      // too large for what is left, and for the room its own old content gives back
      const large = randomBytes(400 * 1024)
      const refused = await write('app.conf', large, sha256Of(small))
      expect(refused.code).toBe(53)
      expect(refused.stderr).toMatch(/No space left/i)
      const after = await execCollect(docker, box, ['sh', '-c', 'sha256sum < /folder/app.conf; ls /tmp'])
      expect(after.stdout.trim()).toBe(`${sha256Of(small)}  -`)
      // a new file that does not fit is not left behind in part
      expect((await write('other.conf', large, 'new')).code).toBe(53)
      const listed = await execCollect(docker, box, ['ls', '/folder'])
      expect(listed.stdout.trim()).toBe('app.conf')
      // and a write that fits still works afterwards
      const next = randomBytes(120 * 1024)
      expect((await write('app.conf', next, sha256Of(small))).code).toBe(0)
      const final = await execCollect(docker, box, ['sh', '-c', 'sha256sum < /folder/app.conf'])
      expect(final.stdout.trim()).toBe(`${sha256Of(next)}  -`)
    } finally {
      await box.remove({ force: true }).catch(() => {})
    }
  })
})

describe('folders, renames and deletes', () => {
  it("makes a folder with its parent's owner and permissions", async () => {
    await files.createFolder(volume, 'private/sub')
    expect(await inVolume("stat -c '%F %u:%g %a' private/sub")).toBe('directory 1500:1600 750')
    await failsWith(files.createFolder(volume, 'private/sub'), 'exists', 'private/sub exists already')
    await failsWith(files.createFolder(volume, 'gone/sub'), 'not-found')
  })

  it('renames and moves, never onto something that is there', async () => {
    await files.write(volume, 'private/sub/a.txt', Buffer.from('a'), 'new')
    await files.rename(volume, 'private/sub/a.txt', 'private/b.txt')
    expect((await files.read(volume, 'private/b.txt')).bytes?.toString()).toBe('a')
    await failsWith(files.read(volume, 'private/sub/a.txt'), 'not-found')
    await failsWith(files.rename(volume, 'private/b.txt', 'app.yml'), 'exists', 'app.yml exists already')
    await failsWith(files.rename(volume, 'private/gone.txt', 'x.txt'), 'not-found')
    await failsWith(files.rename(volume, 'private', 'private/sub/inside'), 'failed')
    // a link is renamed itself: what it leads to stays where it is
    await files.rename(volume, 'broken', 'still-broken')
    expect((await files.list(volume, '')).entries.find((e) => e.name === 'still-broken')?.kind).toBe('link')
  })

  it('counts what a folder holds and removes it with everything in it', async () => {
    await files.createFolder(volume, 'tree')
    await files.createFolder(volume, 'tree/deep')
    await files.write(volume, 'tree/one.txt', Buffer.from('1'), 'new')
    await files.write(volume, 'tree/deep/two.txt', Buffer.from('2'), 'new')
    expect(await files.count(volume, 'tree')).toEqual({ entries: 3, more: false })
    expect(await files.count(volume, 'tree/one.txt')).toEqual({ entries: 0, more: false })
    await files.remove(volume, 'tree')
    await failsWith(files.read(volume, 'tree'), 'not-found')
    await failsWith(files.remove(volume, 'tree'), 'not-found')
  })

  it('removes a link and never what it leads to', async () => {
    await files.remove(volume, 'enabled')
    expect((await files.list(volume, 'conf.d')).entries.map((e) => e.name)).toEqual(['default.conf'])
    await files.remove(volume, 'still-broken')
    await files.remove(volume, 'escape')
    expect((await files.list(volume, '')).entries.map((e) => e.name)).not.toContain('escape')
  })
})

describe('the helper', () => {
  it('is one container per volume, kept between calls, with nothing but the folder to reach', async () => {
    await files.list(volume, '')
    const [helper, ...more] = await fileHelpers()
    expect(more).toEqual([])
    expect(helper?.State).toBe('running')
    const info = await h.panel.app.docker
      .get()
      .docker.getContainer(helper?.Id ?? '')
      .inspect()
    expect(info.HostConfig.NetworkMode).toBe('none')
    expect(info.HostConfig.ReadonlyRootfs).toBe(true)
    expect(info.HostConfig.CapDrop).toEqual(['ALL'])
    expect([...(info.HostConfig.CapAdd ?? [])].sort()).toEqual(['CHOWN', 'DAC_OVERRIDE', 'FOWNER'])
    expect(info.HostConfig.Privileged).toBe(false)
    expect(Object.keys(info.HostConfig.Tmpfs ?? {})).toEqual(['/tmp'])
    expect(info.Mounts.map((m) => [m.Destination, m.Source.replace(/^\/host_mnt/, '')])).toEqual([
      ['/folder', folder()],
    ])
    await files.read(volume, 'app.yml')
    expect((await fileHelpers()).map((c) => c.Id)).toEqual([helper?.Id])
  })

  it('is made anew when it is gone', async () => {
    const [helper] = await fileHelpers()
    await h.panel.app.docker
      .get()
      .docker.getContainer(helper?.Id ?? '')
      .remove({ force: true })
    expect((await files.read(volume, 'app.yml')).bytes?.toString()).toBe('name: demo\nport: 8080\n')
    const again = await fileHelpers()
    expect(again).toHaveLength(1)
    expect(again[0]?.Id).not.toBe(helper?.Id)
  })

  it('opens nothing of a volume without a folder, or of one being deleted', async () => {
    await failsWith(files.list(`nofolder${run}`, ''), 'not-found', 'it has no folder')
    const release = claimVolumeDelete(volume)
    try {
      await failsWith(files.list(volume, ''), 'unavailable', `Volume ${volume} is being deleted`)
    } finally {
      release?.()
    }
    expect((await files.list(volume, '')).entries.length).toBeGreaterThan(0)
  })

  it('takes no new call once it is too old to see one through, and goes when a new one takes over', async () => {
    // a store whose helpers are too old from their first call on: a call's own helper sees it through, the next gets
    // a new one
    const own = new DockerVolumeFiles(h.panel.app, { freshMs: 0 })
    const other = `files${run}c`
    mkdirSync(folder(other), { recursive: true })
    writeFileSync(join(folder(other), 'a.conf'), 'a\n')
    try {
      expect((await own.list(other, '')).entries.map((e) => e.name)).toEqual(['a.conf'])
      const [first, ...more] = await fileHelpers(other)
      expect(more).toEqual([])
      const opened = await own.read(other, 'a.conf')
      await own.write(other, 'a.conf', Buffer.from('b\n'), opened.sha256 ?? '')
      expect(readFileSync(join(folder(other), 'a.conf'), 'utf8')).toBe('b\n')
      // only the last call's helper is left, and it is not the first
      await vi.waitFor(
        async () => {
          const now = await fileHelpers(other)
          expect(now).toHaveLength(1)
          expect(now[0]?.Id).not.toBe(first?.Id)
        },
        { timeout: 30_000, interval: 500 },
      )
    } finally {
      await own.close()
    }
    expect(await fileHelpers(other)).toEqual([])
  })

  it('is removed when the store closes', async () => {
    const own = new DockerVolumeFiles(h.panel.app)
    const other = `files${run}b`
    mkdirSync(folder(other), { recursive: true })
    await own.list(other, '')
    expect(await fileHelpers(other)).toHaveLength(1)
    await own.close()
    expect(await fileHelpers(other)).toEqual([])
    await failsWith(own.list(other, ''), 'unavailable')
  })
})
