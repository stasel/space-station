import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Docker from 'dockerode'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import {
  FileInPlaceError,
  type HostDataDir,
  hostVolumeDir,
  removeLeftoverFolders,
  removeVolumeFolder,
  resolveHostDataDir,
  StorageError,
  verifyStorage,
  volumeDir,
  volumeMountHint,
  volumePath,
  volumesRoot,
} from '#/core/volume-storage.ts'
import type { runFolderHelper } from '#/docker/folder-helper.ts'

// Where volumes keep their files, without Docker: the folder rules, where the data dir is for Docker, and the
// storage check with a fake helper container standing in for the one that reads the check file back.

// The helpers Space station runs when the tests below do not pass their own: the storage check's reads the check
// file from the folder it was given, as Docker on this machine would (`sees` stands in for a Docker that finds
// another folder there), and the root helper empties a folder whoever owns its files.
const helper = vi.hoisted(() => ({ sees: null as string | null, emptied: [] as string[] }))
vi.mock('#/docker/folder-helper.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#/docker/folder-helper.ts')>()),
  runFolderHelper: async (_docker: unknown, _id: string, o: { hostPath: string }) => {
    const file = join(o.hostPath, '.storage-check')
    const stdout = helper.sees ?? (existsSync(file) ? readFileSync(file, 'utf8') : '')
    return { code: 0, stdout, stderr: '' }
  },
  emptyFolderAsRoot: async (_docker: unknown, _id: string, hostPath: string) => {
    helper.emptied.push(hostPath)
    execFileSync('chmod', ['-R', 'u+rwx', hostPath])
    for (const name of readdirSync(hostPath)) rmSync(join(hostPath, name), { recursive: true, force: true })
  },
}))
// not in a container, wherever the tests run: the data dir is the folder Docker sees
vi.mock('#/docker/self.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#/docker/self.ts')>()),
  inContainer: () => false,
}))

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
  helper.sees = null
  helper.emptied = []
})

function setup(cfg: { hostDataDir?: string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'panel-vs-'))
  // a folder a test locked is opened again first, so it can go
  cleanup.push(() => {
    if (existsSync(dir)) execFileSync('chmod', ['-R', 'u+rwx', dir])
    rmSync(dir, { recursive: true, force: true })
  })
  const app = {
    cfg: { dataDir: dir, hostDataDir: cfg.hostDataDir ?? null },
    docker: { get: () => ({ docker: {} }) },
    log: { info() {}, warn() {} },
    instanceId: 'vs-test',
  } as unknown as App
  return { app, dir }
}

/**
 * A volume folder with files Space station's process may not remove, as a container that wrote them as another user
 * leaves them: a folder without write permission, with a file in it.
 */
function lockedFolder(dir: string, volume: string) {
  const locked = join(dir, 'volumes', volume, 'locked')
  mkdirSync(locked, { recursive: true })
  writeFileSync(join(locked, 'file'), 'x')
  chmodSync(locked, 0o500)
}

/** A mount as a container's inspect info lists it. */
type Mount = Partial<Docker.ContainerInspectInfo['Mounts'][number]>

/** A container's inspect info with these mounts. */
const container = (mounts: Mount[]) =>
  ({ Id: 'self', Name: '/space-station', Mounts: mounts }) as unknown as Docker.ContainerInspectInfo

type Run = typeof runFolderHelper
type HelperCall = Parameters<Run>[2]

/** A helper container that reads the folder it is given from this machine, as Docker on the same machine would. */
function localHelper(calls: HelperCall[] = []): Run {
  return async (_docker, _id, o) => {
    calls.push(o)
    const file = join(o.hostPath, '.storage-check')
    return { code: 0, stdout: existsSync(file) ? readFileSync(file, 'utf8') : '', stderr: '' }
  }
}

describe('volumeDir', () => {
  it('is <data dir>/volumes/<volume>, for a volume name only', () => {
    const { app, dir } = setup()
    expect(volumesRoot(app)).toBe(join(dir, 'volumes'))
    expect(volumeDir(app, 'pg-data')).toBe(join(dir, 'volumes', 'pg-data'))
    expect(volumePath(app, 'pg-data')).toBe(join(dir, 'volumes', 'pg-data'))
    for (const bad of [
      '',
      '.',
      '..',
      '../etc',
      'a/b',
      '/etc',
      'Data',
      '-x',
      'a b',
      'a\0b',
      '.deleting-pg-1',
    ]) {
      expect(() => volumeDir(app, bad), bad).toThrow(StorageError)
      expect(() => volumePath(app, bad), bad).toThrow(StorageError)
    }
  })

  it('refuses a symbolic link or a file where the folder should be; a missing folder is fine', () => {
    const { app, dir } = setup()
    mkdirSync(join(dir, 'volumes', 'real'), { recursive: true })
    mkdirSync(join(dir, 'elsewhere'))
    symlinkSync(join(dir, 'elsewhere'), join(dir, 'volumes', 'link'))
    writeFileSync(join(dir, 'volumes', 'file'), 'x')
    expect(volumeDir(app, 'real')).toBe(join(dir, 'volumes', 'real'))
    expect(volumeDir(app, 'missing')).toBe(join(dir, 'volumes', 'missing'))
    expect(() => volumeDir(app, 'link')).toThrow(/is a symbolic link/)
    expect(() => volumeDir(app, 'file')).toThrow(/is a file, not the folder of volume file/)
    // for a removal, the name alone: what is there is removeVolumeFolder's to handle
    expect(volumePath(app, 'link')).toBe(join(dir, 'volumes', 'link'))
  })

  it('as Docker sees it, joins the data dir as Docker sees it', () => {
    expect(hostVolumeDir('/srv/space-station', 'pg')).toBe('/srv/space-station/volumes/pg')
  })
})

describe('resolveHostDataDir', () => {
  const never = {
    inContainer: () => {
      throw new Error('not asked')
    },
    selfContainer: async () => {
      throw new Error('not asked')
    },
  }

  it('takes SPACE_STATION_HOST_DATA_DIR first, without asking Docker', async () => {
    const { app } = setup({ hostDataDir: '/srv/station' })
    expect(await resolveHostDataDir(app, never)).toEqual({ path: '/srv/station', from: 'env' })
  })

  it('outside a container, is the data dir itself with links resolved', async () => {
    const { app, dir } = setup()
    const found = await resolveHostDataDir(app, {
      inContainer: () => false,
      realpath: (p) => `/private${p}`,
    })
    expect(found).toEqual({ path: `/private${dir}`, from: 'local' })
  })

  it('in a container, is the source of its own bind mount at the data dir, or the closest above it', async () => {
    const { app, dir } = setup()
    const at = (mounts: Mount[]) =>
      resolveHostDataDir(app, { inContainer: () => true, selfContainer: async () => container(mounts) })
    expect(await at([{ Type: 'bind', Source: '/srv/space-station', Destination: dir }])).toEqual({
      path: '/srv/space-station',
      from: 'mount',
    })
    // a mount above the data dir; the closest one wins over one further up, and unrelated ones are ignored
    const parent = join(dir, '..')
    expect(
      await at([
        { Type: 'bind', Source: '/srv/root', Destination: '/' },
        { Type: 'bind', Source: '/srv/tmp', Destination: parent },
        { Type: 'bind', Source: '/srv/other', Destination: `${dir}-other` },
      ]),
    ).toEqual({ path: join('/srv/tmp', dir.slice(parent.length + 1)), from: 'mount' })
    // Docker Desktop reports shared folders under /host_mnt; a volume's device takes the path as given
    expect(await at([{ Type: 'bind', Source: '/host_mnt/Users/me/station', Destination: dir }])).toEqual({
      path: '/Users/me/station',
      from: 'mount',
    })
  })

  it('in a container, refuses a data dir that is a named Docker volume, not mounted, or a container it cannot find', async () => {
    const { app, dir } = setup()
    const inside = (self: Docker.ContainerInspectInfo | null) =>
      resolveHostDataDir(app, { inContainer: () => true, selfContainer: async () => self })
    await expect(
      inside(
        container([
          {
            Type: 'volume',
            Name: 'space-station-data',
            Source: '/var/lib/docker/volumes/x',
            Destination: dir,
          },
        ]),
      ),
    ).rejects.toThrow(`${dir} is the Docker volume space-station-data, not a folder of the server`)
    await expect(inside(container([]))).rejects.toThrow(`${dir} is not mounted from the server`)
    await expect(inside(null)).rejects.toThrow(/cannot find it.*SPACE_STATION_HOST_DATA_DIR/)
    await expect(inside(null)).rejects.toBeInstanceOf(StorageError)
  })
})

describe('verifyStorage', () => {
  const local = (dir: string): HostDataDir => ({ path: dir, from: 'local' })

  it('passes when Docker reads back the check file Space station wrote, and leaves nothing behind', async () => {
    const { app, dir } = setup()
    const calls: HelperCall[] = []
    const check = await verifyStorage(app, { run: localHelper(calls), host: local(dir) })
    expect(check).toEqual({ root: join(dir, 'volumes'), hostRoot: join(dir, 'volumes'), error: null })
    // read-only, as Space station's own user, at the path Docker would use
    expect(calls).toEqual([
      expect.objectContaining({
        hostPath: join(dir, 'volumes'),
        readOnly: true,
        script: 'cat /folder/.storage-check',
        user: `${process.getuid?.()}:${process.getgid?.()}`,
      }),
    ])
    expect(existsSync(join(dir, 'volumes', '.storage-check'))).toBe(false)
  })

  it('fails when Docker finds another folder at that path, saying what to change', async () => {
    const { app, dir } = setup()
    // another folder with a check file of its own (another install), and one without any
    const other = join(dir, 'other')
    mkdirSync(join(other, 'volumes'), { recursive: true })
    writeFileSync(join(other, 'volumes', '.storage-check'), 'someone else')
    const elsewhere: Run = async (docker, id, o) =>
      localHelper()(docker, id, { ...o, hostPath: join(other, 'volumes') })
    const desktop = await verifyStorage(app, { run: elsewhere, host: local(dir) })
    expect(desktop.error).toMatch(/^Volumes cannot be created: Docker finds another check file in /)
    expect(desktop.error).toContain('Settings → Resources → File sharing')

    const empty: Run = async () => ({ code: 1, stdout: '', stderr: 'cat: no such file' })
    const env = await verifyStorage(app, { run: empty, host: { path: '/srv/wrong', from: 'env' } })
    expect(env).toMatchObject({ hostRoot: '/srv/wrong/volumes' })
    expect(env.error).toMatch(/Docker finds no check file in \/srv\/wrong\/volumes/)
    expect(env.error).toContain('SPACE_STATION_HOST_DATA_DIR says the data folder is /srv/wrong')

    const mount = await verifyStorage(app, { run: empty, host: { path: '/srv/x', from: 'mount' } })
    expect(mount.error).toContain("Space station's container mounts /srv/x")
    expect(existsSync(join(dir, 'volumes', '.storage-check'))).toBe(false)
  })

  it('fails when Docker cannot mount the folder at all', async () => {
    const { app, dir } = setup()
    const refused: Run = async () => {
      throw new Error('(HTTP code 400) bad parameter - invalid mount config: bind source path does not exist')
    }
    const check = await verifyStorage(app, { run: refused, host: local(dir) })
    expect(check.error).toMatch(/Docker cannot mount .*bind source path does not exist/)
    expect(existsSync(join(dir, 'volumes', '.storage-check'))).toBe(false)
  })

  it('fails with what is wrong when the data dir for Docker cannot be found', async () => {
    const { app } = setup()
    // resolveHostDataDir outside a container: the data dir must exist to be resolved
    rmSync(app.cfg.dataDir, { recursive: true })
    const check = await verifyStorage(app, { run: localHelper() })
    expect(check).toMatchObject({ hostRoot: null })
    expect(check.error).toMatch(/^Volumes cannot be created: Cannot read /)
  })

  it('runs checks one after the other, so they never read each other’s check file', async () => {
    const { app, dir } = setup()
    let running = 0
    let most = 0
    const slow: Run = async (docker, id, o) => {
      running++
      most = Math.max(most, running)
      await new Promise((r) => setTimeout(r, 20))
      const r = await localHelper()(docker, id, o)
      running--
      return r
    }
    const checks = await Promise.all([1, 2, 3].map(() => verifyStorage(app, { run: slow, host: local(dir) })))
    expect(checks.map((c) => c.error)).toEqual([null, null, null])
    expect(most).toBe(1)
  })
})

describe('removeVolumeFolder', () => {
  it('removes the folder with its files; removed: false when there is none', async () => {
    const { app, dir } = setup()
    mkdirSync(join(dir, 'volumes', 'pg', 'base'), { recursive: true })
    writeFileSync(join(dir, 'volumes', 'pg', 'base', 'file'), 'x')
    expect(await removeVolumeFolder(app, 'pg')).toEqual({ removed: true, error: null })
    expect(existsSync(join(dir, 'volumes', 'pg'))).toBe(false)
    expect(await removeVolumeFolder(app, 'pg')).toEqual({ removed: false, error: null })
    await expect(removeVolumeFolder(app, '..')).rejects.toThrow(StorageError)
  })

  it('removes a symbolic link in its place, never what it points to', async () => {
    const { app, dir } = setup()
    mkdirSync(join(dir, 'volumes'), { recursive: true })
    mkdirSync(join(dir, 'precious'))
    writeFileSync(join(dir, 'precious', 'file'), 'keep me')
    symlinkSync(join(dir, 'precious'), join(dir, 'volumes', 'pg'))
    expect(await removeVolumeFolder(app, 'pg')).toEqual({ removed: true, error: null })
    expect(existsSync(join(dir, 'volumes', 'pg'))).toBe(false)
    expect(readFileSync(join(dir, 'precious', 'file'), 'utf8')).toBe('keep me')
  })

  it('leaves a file in its place where it is, and says so: the delete dialog promised no files go', async () => {
    const { app, dir } = setup()
    mkdirSync(join(dir, 'volumes'), { recursive: true })
    // the folder's files moved out, an archive of them left under the volume's name
    writeFileSync(join(dir, 'volumes', 'pg'), 'an archive')
    const refused = await removeVolumeFolder(app, 'pg').catch((err: unknown) => err)
    // a StorageError of its own kind, so a delete that removed the Docker volume can say the file was left
    expect(refused).toBeInstanceOf(FileInPlaceError)
    expect(refused).toBeInstanceOf(StorageError)
    expect(refused).toMatchObject({
      message: `${join(dir, 'volumes', 'pg')} is a file, not the folder of volume pg. Move it away`,
      path: join(dir, 'volumes', 'pg'),
    })
    expect(readFileSync(join(dir, 'volumes', 'pg'), 'utf8')).toBe('an archive')
  })
})

describe('removeVolumeFolder, files Space station may not remove', () => {
  const skip = process.getuid?.() === 0 // root may remove anything

  it.skipIf(skip)(
    "goes through the root helper, at the folder's path for Docker, once the storage check passes",
    async () => {
      const { app, dir } = setup()
      lockedFolder(dir, 'pg')
      expect(await removeVolumeFolder(app, 'pg')).toEqual({ removed: true, error: null })
      // renamed out of the volume's name first: the helper empties that folder, by the path Docker uses
      expect(helper.emptied).toEqual([
        expect.stringMatching(new RegExp(`^${realpathSync(dir)}/volumes/\\.deleting-pg-[0-9a-f]+$`)),
      ])
      expect(readdirSync(join(dir, 'volumes'))).toEqual([])
    },
  )

  it.skipIf(skip)(
    'never goes to the helper while the storage check fails; the name is free all the same, and the rest goes at the next start',
    async () => {
      const { app, dir } = setup()
      lockedFolder(dir, 'pg')
      helper.sees = 'a check file written by someone else'
      // removed, as the folder left the volume's name: said, not thrown, so the caller records the delete
      expect(await removeVolumeFolder(app, 'pg')).toEqual({
        removed: true,
        error: expect.stringMatching(
          /^Some files in .*\.deleting-pg-[0-9a-f]+ belong to another user, and the helper container that removes those needs the storage check to pass: Volumes cannot be created: Docker finds another check file/,
        ),
      })
      expect(helper.emptied).toEqual([])
      // a deploy that mounts pg now gets a new empty folder, never half of the old files
      expect(existsSync(join(dir, 'volumes', 'pg'))).toBe(false)
      const left = readdirSync(join(dir, 'volumes'))
      expect(left).toEqual([expect.stringMatching(/^\.deleting-pg-[0-9a-f]+$/)])

      // once Docker sees the folder (a failed check is asked again), the start removes what is left
      helper.sees = null
      await removeLeftoverFolders(app)
      expect(helper.emptied).toEqual([`${realpathSync(dir)}/volumes/${left[0]}`])
      expect(readdirSync(join(dir, 'volumes'))).toEqual([])
    },
  )
})

describe('removeVolumeFolder, before anything is removed', () => {
  it.skipIf(process.getuid?.() === 0)(
    "throws when the folder cannot leave the volume's name, and leaves it as it was",
    async () => {
      const { app, dir } = setup()
      mkdirSync(join(dir, 'volumes', 'pg'), { recursive: true })
      writeFileSync(join(dir, 'volumes', 'pg', 'file'), 'x')
      // the volumes folder may not be written: no rename out of the name
      chmodSync(join(dir, 'volumes'), 0o500)
      await expect(removeVolumeFolder(app, 'pg')).rejects.toThrow(/EACCES|EPERM/)
      chmodSync(join(dir, 'volumes'), 0o755)
      expect(readFileSync(join(dir, 'volumes', 'pg', 'file'), 'utf8')).toBe('x')
      expect(readdirSync(join(dir, 'volumes'))).toEqual(['pg'])
    },
  )
})

describe('removeLeftoverFolders', () => {
  it("removes only the folders of deleted volumes, never a volume's", async () => {
    const { app, dir } = setup()
    const root = join(dir, 'volumes')
    mkdirSync(join(root, 'pg'), { recursive: true })
    writeFileSync(join(root, 'pg', 'PG_VERSION'), '17')
    mkdirSync(join(root, '.deleting-pg-0a1b2c3d', 'base'), { recursive: true })
    writeFileSync(join(root, '.deleting-pg-0a1b2c3d', 'base', 'file'), 'x')
    writeFileSync(join(root, '.deleting-not-a-folder'), 'x')
    await removeLeftoverFolders(app)
    expect(readdirSync(root).sort()).toEqual(['.deleting-not-a-folder', 'pg'])
    expect(readFileSync(join(root, 'pg', 'PG_VERSION'), 'utf8')).toBe('17')
    // no volumes folder yet: nothing to do
    await expect(removeLeftoverFolders(setup().app)).resolves.toBeUndefined()
  })
})

describe('volumeMountHint', () => {
  const mountError = (why: string) =>
    `(HTTP code 500) server error - error while mounting volume '/var/lib/docker/volumes/station_pg/_data': failed to mount local volume: mount /host_mnt/Users/me/data/volumes/pg:/var/lib/docker/volumes/station_pg/_data, flags: 0x1000: ${why}`

  it('says first that the folder may be gone when Docker finds none at that path', () => {
    const hint = volumeMountHint(mountError('no such file or directory'))
    expect(hint).toMatch(
      /^Docker finds no folder for the volume at \/Users\/me\/data\/volumes\/pg\. If the folder is gone, put its files back, or create it empty to start the volume over/,
    )
    // a folder Docker Desktop does not share looks the same to Docker
    expect(hint).toMatch(/If it is there, .*File sharing.*SPACE_STATION_HOST_DATA_DIR/)
  })

  it('explains another failure to mount a volume folder, and nothing else', () => {
    expect(volumeMountHint(mountError('permission denied'))).toMatch(
      /^Docker could not mount the folder of a volume \(\/Users\/me\/data\/volumes\/pg\)\. .*File sharing.*SPACE_STATION_HOST_DATA_DIR/,
    )
    expect(volumeMountHint('(HTTP code 404) no such image')).toBeNull()
  })
})
