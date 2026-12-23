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
import {
  emptyFolderAsRoot,
  removeLocalFolder,
  rootHelperProblem,
  runFolderHelper,
} from '#/docker/folder-helper.ts'

// The root helper that removes files Space station's own process may not (a container wrote them as root or another
// user), with a fake helper container: what it is asked to run, and the cleanups' rule that only a folder's contents
// ever go to it, never what a link points to.

type Run = typeof runFolderHelper
type HelperCall = Parameters<Run>[2]
const docker = {} as Docker
const skip = process.getuid?.() === 0 // root may remove anything: no permission error to test

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'panel-fh-'))
  cleanup.push(() => {
    if (existsSync(dir)) execFileSync('chmod', ['-R', 'u+rwx', dir])
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

/** A helper container running as root: empties the folder it was given, whoever owns the files. */
function rootHelper(calls: HelperCall[]): Run {
  return async (_docker, _id, o) => {
    calls.push(o)
    execFileSync('chmod', ['-R', 'u+rwx', o.hostPath])
    for (const name of readdirSync(o.hostPath))
      rmSync(join(o.hostPath, name), { recursive: true, force: true })
    return { code: 0, stdout: '', stderr: '' }
  }
}

describe('runFolderHelper', () => {
  /** A Docker whose helper's start never answers, and whose remove waits for that start, as both take its lock. */
  function hangingDocker() {
    const calls: { call: string; signal: AbortSignal | undefined }[] = []
    const hang = (call: string, o?: { abortSignal?: AbortSignal }) => {
      calls.push({ call, signal: o?.abortSignal })
      return new Promise<never>((_, reject) =>
        o?.abortSignal?.addEventListener('abort', () => reject(o.abortSignal?.reason)),
      )
    }
    const hanging = {
      getImage: () => ({ inspect: async () => ({ Id: 'sha256:busybox', RepoDigests: [], Config: {} }) }),
      createContainer: async (o: { abortSignal?: AbortSignal }) => {
        calls.push({ call: 'create', signal: o.abortSignal })
        return {
          start: (s?: { abortSignal?: AbortSignal }) => hang('start', s),
          remove: (r?: { abortSignal?: AbortSignal }) => hang('remove', r),
        }
      },
    }
    return { calls, docker: hanging as unknown as Docker }
  }

  it('ends each of its calls at their deadline, the remove too, so a mount that is down holds nothing up', async () => {
    const { docker, calls } = hangingDocker()
    await expect(
      runFolderHelper(docker, 'fh-test', {
        hostPath: '/mnt/nas',
        readOnly: true,
        script: 'true',
        callTimeoutMs: 30,
      }),
    ).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(calls.map((c) => c.call)).toEqual(['create', 'start', 'remove'])
    // a deadline each: the remove's starts when the start's has passed
    expect(new Set(calls.map((c) => c.signal)).size).toBe(3)
  })

  it('has no deadline unless asked: a deploy or a delete may wait for a busy server', async () => {
    const { docker, calls } = hangingDocker()
    void runFolderHelper(docker, 'fh-test', { hostPath: '/srv', readOnly: true, script: 'true' })
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    expect(calls.map((c) => c.signal)).toEqual([undefined, undefined])
  })
})

describe('emptyFolderAsRoot', () => {
  it('runs as root with only the capabilities that removing other users’ files takes, on a writable mount', async () => {
    const calls: HelperCall[] = []
    const run: Run = async (_docker, _id, o) => {
      calls.push(o)
      return { code: 0, stdout: '', stderr: '' }
    }
    await emptyFolderAsRoot(docker, 'fh-test', '/srv/station/volumes/.deleting-pg-1', run)
    expect(calls).toEqual([
      {
        hostPath: '/srv/station/volumes/.deleting-pg-1',
        readOnly: false,
        // what is in the folder, never the folder itself, and it must be empty afterwards
        script: 'find /folder -mindepth 1 -delete; test -z "$(ls -A /folder)"',
        capAdd: ['DAC_OVERRIDE', 'FOWNER'],
        timeoutMs: 60_000,
      },
    ])
    // no user: the helper's default, root
    expect(calls[0]?.user).toBeUndefined()
  })

  it('fails with the helper’s output when anything is left', async () => {
    const left: Run = async () => ({
      code: 1,
      stdout: '',
      stderr: 'find: /folder/x: Operation not permitted\n',
    })
    await expect(emptyFolderAsRoot(docker, 'fh-test', '/srv/x', left)).rejects.toThrow(
      'Could not empty /srv/x: find: /folder/x: Operation not permitted',
    )
    const quiet: Run = async () => ({ code: 1, stdout: '', stderr: '' })
    await expect(emptyFolderAsRoot(docker, 'fh-test', '/srv/x', quiet)).rejects.toThrow(
      'Could not empty /srv/x: files are left in it',
    )
  })
})

describe('removeLocalFolder', () => {
  it('removes a folder with Node alone when it may, and is fine with a missing one', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'data', 'sub'), { recursive: true })
    writeFileSync(join(dir, 'data', 'sub', 'file'), 'x')
    const calls: HelperCall[] = []
    await removeLocalFolder(docker, 'fh-test', join(dir, 'data'), rootHelper(calls))
    await removeLocalFolder(docker, 'fh-test', join(dir, 'missing'), rootHelper(calls))
    expect(existsSync(join(dir, 'data'))).toBe(false)
    expect(calls).toEqual([])
  })

  it.skipIf(skip)('empties what Node may not remove through the root helper, by its real path', async () => {
    const dir = tempDir()
    const locked = join(dir, 'data', 'locked')
    mkdirSync(locked, { recursive: true })
    writeFileSync(join(locked, 'file'), 'x')
    chmodSync(locked, 0o500)
    const calls: HelperCall[] = []
    await removeLocalFolder(docker, 'fh-test', join(dir, 'data'), rootHelper(calls))
    expect(calls.map((c) => c.hostPath)).toEqual([join(realpathSync(dir), 'data')])
    expect(existsSync(join(dir, 'data'))).toBe(false)
  })

  it.skipIf(skip)(
    'never sends a symbolic link to the helper, so what it points to is never touched',
    async () => {
      const dir = tempDir()
      const precious = join(dir, 'precious')
      mkdirSync(precious)
      writeFileSync(join(precious, 'file'), 'keep me')
      // a link Node may not remove (its folder is not writable): the error stands
      const parent = join(dir, 'parent')
      mkdirSync(parent)
      symlinkSync(precious, join(parent, 'data'))
      chmodSync(parent, 0o500)
      const calls: HelperCall[] = []
      await expect(
        removeLocalFolder(docker, 'fh-test', join(parent, 'data'), rootHelper(calls)),
      ).rejects.toThrow(/EACCES/)
      expect(calls).toEqual([])
      expect(readFileSync(join(precious, 'file'), 'utf8')).toBe('keep me')
    },
  )

  it.skipIf(skip)(
    'leaves what Node may not remove, saying why, when Docker sees the data folder under another path',
    async () => {
      const dir = tempDir()
      const locked = join(dir, 'data', 'locked')
      mkdirSync(locked, { recursive: true })
      writeFileSync(join(locked, 'file'), 'x')
      chmodSync(locked, 0o500)
      const calls: HelperCall[] = []
      // dev-reset with SPACE_STATION_HOST_DATA_DIR set to where another machine has the data folder
      const why = rootHelperProblem(dir, '/srv/space-station')
      expect(why).toBe(
        `Docker sees the data folder as /srv/space-station (SPACE_STATION_HOST_DATA_DIR), not as ${dir}, so the helper that removes such files as root would mount another folder`,
      )
      await expect(
        removeLocalFolder(docker, 'fh-test', join(dir, 'data'), rootHelper(calls), { noRootHelper: why }),
      ).rejects.toThrow(
        `Some files in ${join(dir, 'data')} belong to another user, and ${why}. Remove them yourself (sudo rm -r ${join(dir, 'data')})`,
      )
      // the path on the Docker host may be another folder: the helper never mounts it
      expect(calls).toEqual([])
      expect(existsSync(join(locked, 'file'))).toBe(true)
      chmodSync(locked, 0o700)
    },
  )

  it('lets the helper in only where Docker sees the data folder at the same path', () => {
    const dir = tempDir()
    expect(rootHelperProblem(dir, null)).toBeNull()
    expect(rootHelperProblem(dir, dir)).toBeNull()
    // macOS's /var is /private/var: the same folder
    expect(rootHelperProblem(dir, realpathSync(dir))).toBeNull()
    expect(rootHelperProblem(dir, join(dir, 'elsewhere'))).toMatch(/would mount another folder$/)
  })

  it('throws any other error as it is, without the helper', async () => {
    const dir = tempDir()
    const calls: HelperCall[] = []
    // a name longer than the file system allows
    await expect(
      removeLocalFolder(docker, 'fh-test', join(dir, 'x'.repeat(300)), rootHelper(calls)),
    ).rejects.toThrow()
    expect(calls).toEqual([])
  })
})
