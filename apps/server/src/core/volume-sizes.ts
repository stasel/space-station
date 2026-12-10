/**
 * How much disk each volume's folder takes (`<data dir>/volumes/<volume>`), for the Volumes page and the System page's
 * disk usage. Docker's own disk usage (`docker system df`) leaves out volumes with mount options, as these are bound
 * to a folder, so the folders are measured here.
 *
 * Measured by walking the folders in Space station's own process, asynchronously, so a large folder never blocks the
 * server: never a sync walk, and at most WALK_CONCURRENCY file system calls at once, so the walk leaves room in Node's
 * thread pool for everything else. Not by `du` in a helper container: Space station runs as root in its container
 * (deploy/Dockerfile) with Docker's default capabilities, which read every file a service writes, whatever its owner,
 * so a helper would read nothing more there; it would cost a container per measurement and the storage check to pass,
 * and could only stop at its own timeout. Where Space station runs as a user (development on Linux), a folder a
 * container made for another user, such as a database's 0700 data folder, cannot be read: the size then says so.
 *
 * The answer is never a wrong exact number. A folder is `complete` only when every file in it was counted; otherwise
 * `bytes` is what was counted, a lower bound ("at least"), and `incomplete` says why: folders Space station may not
 * read, or the time limit (SIZE_TIME_LIMIT_MS per call). Sizes are kept for SIZE_CACHE_MS per folder; a folder that was
 * replaced meanwhile (deleted and made again: another inode) is measured afresh.
 */
import type { Dirent, Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { SLUG_RE } from '@space-station/shared'
import type { App } from '#/app.ts'
import { volumesRoot } from './volume-storage.ts'

/** How long one call may walk folders. What is not counted by then makes the size "at least". */
export const SIZE_TIME_LIMIT_MS = 10_000
/** How long a folder's size is kept before it is measured again. */
export const SIZE_CACHE_MS = 60_000
/** File system calls a measurement makes at once, over all the folders it walks. */
const WALK_CONCURRENCY = 16
/** Entries of one directory looked at before the time limit is checked again. */
const BATCH = 64

/** The size of a volume's folder, as `du` counts it: the blocks allocated on disk, hard-linked files once. */
export interface FolderSize {
  /** Bytes counted; null when nothing could be counted (the folder itself could not be read, or time ran out first). */
  bytes: number | null
  /** Every file in the folder was counted: `bytes` is its size. Otherwise `bytes` is at least the size. */
  complete: boolean
  /** Why the size is not complete, in words; null when it is. */
  incomplete: string | null
  /** When it was measured (ms since the epoch). */
  measuredAt: number
}

/** What a measurement needs besides the folder: the clock, the deadline, the shared limit on file system calls. */
export interface WalkOptions {
  deadline: number
  /** The time limit the deadline comes from, for the message: SIZE_TIME_LIMIT_MS unless a test sets another. */
  limitMs?: number
  now?: () => number
  limit?: Limiter
}

/** Runs at most `max` of the given calls at once; the others wait their turn, first come first served. */
export type Limiter = <T>(fn: () => Promise<T>) => Promise<T>

export function limiter(max: number): Limiter {
  let active = 0
  const waiting: (() => void)[] = []
  return async (fn) => {
    if (active < max) active++
    // the slot of the call that finishes is handed to the next one in line: `active` stays as it is
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      return await fn()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

/** Bytes a file takes on disk: its blocks (512 bytes each, whatever the file system's block size), or its length. */
const onDisk = (st: Stats): number => (Number.isFinite(st.blocks) ? st.blocks * 512 : st.size)

const errorCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | null)?.code

/**
 * Measures one folder (see the top of this file). Never follows a symbolic link (a link counts as itself), never
 * throws: what it cannot read makes the size incomplete. Files deleted while it walks are simply not counted.
 */
export async function measureFolder(dir: string, o: WalkOptions): Promise<FolderSize> {
  const now = o.now ?? Date.now
  const limit = o.limit ?? limiter(WALK_CONCURRENCY)
  const done = (bytes: number | null, incomplete: string | null): FolderSize => ({
    bytes,
    complete: incomplete === null,
    incomplete,
    measuredAt: now(),
  })
  let bytes = 0
  try {
    bytes += onDisk(await limit(() => lstat(dir)))
  } catch (err) {
    return done(null, `Cannot read the folder: ${(err as Error).message}`)
  }
  /** Inodes of files with more than one name: a hard-linked file takes its space once. */
  const linked = new Set<string>()
  let denied = 0
  let failed: string | null = null
  let outOfTime = false
  /** Folders whose entries were listed: none when time ran out before the first. */
  let listed = 0
  const stack = [dir]
  walk: while (stack.length) {
    if (now() >= o.deadline) {
      outOfTime = true
      break
    }
    const folder = stack.pop() as string
    let entries: Dirent[]
    try {
      entries = await limit(() => readdir(folder, { withFileTypes: true }))
    } catch (err) {
      const code = errorCode(err)
      // gone meanwhile: nothing left to count
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      if (code === 'EACCES' || code === 'EPERM') denied++
      else failed ??= (err as Error).message
      continue
    }
    listed++
    for (let i = 0; i < entries.length; i += BATCH) {
      if (now() >= o.deadline) {
        outOfTime = true
        break walk
      }
      await Promise.all(
        entries.slice(i, i + BATCH).map(async (e) => {
          const path = join(folder, e.name)
          let st: Stats
          try {
            st = await limit(() => lstat(path))
          } catch (err) {
            const code = errorCode(err)
            if (code === 'ENOENT') return
            if (code === 'EACCES' || code === 'EPERM') denied++
            else failed ??= (err as Error).message
            return
          }
          if (st.isDirectory()) stack.push(path)
          else if (st.nlink > 1) {
            const key = `${st.dev}:${st.ino}`
            if (linked.has(key)) return
            linked.add(key)
          }
          bytes += onDisk(st)
        }),
      )
    }
  }
  const reasons = [
    outOfTime
      ? `measuring stopped after ${(o.limitMs ?? SIZE_TIME_LIMIT_MS) / 1000} s, before every file was counted`
      : '',
    denied
      ? `Space station may not read ${denied === 1 ? 'one folder or file' : `${denied} folders or files`} in it (a container wrote them for another user)`
      : '',
    failed ? `some files could not be read: ${failed}` : '',
  ].filter(Boolean)
  if (!reasons.length) return done(bytes, null)
  const why = reasons.join('; ')
  // time ran out before anything in the folder was counted: no number at all rather than a near-zero one
  return done(outOfTime && listed === 0 ? null : bytes, `${why.charAt(0).toUpperCase()}${why.slice(1)}`)
}

interface Cached {
  /** The folder's inode when it was measured: a folder deleted and made again under the same name is another. */
  ino: number
  size: Promise<FolderSize>
}

const caches = new WeakMap<App, Map<string, Cached>>()

/**
 * The size of every volume folder in the data dir (`volumes/<volume>`, by volume name): those measured in the last
 * SIZE_CACHE_MS as they were, the others measured now, all within one SIZE_TIME_LIMIT_MS. A call made while another
 * measures a folder waits for that measurement. Hidden folders (the storage check's file, folders being deleted) and
 * anything that is not a folder are not volumes and are left out. `opts.now` and `opts.timeLimitMs` are for the tests.
 */
export async function volumeSizes(
  app: App,
  opts: { now?: () => number; timeLimitMs?: number } = {},
): Promise<Record<string, FolderSize>> {
  const now = opts.now ?? Date.now
  let cache = caches.get(app)
  if (!cache) {
    cache = new Map()
    caches.set(app, cache)
  }
  const root = volumesRoot(app)
  let names: string[]
  try {
    names = (await readdir(root, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && SLUG_RE.test(e.name))
      .map((e) => e.name)
  } catch (err) {
    if (errorCode(err) === 'ENOENT') names = []
    else throw err
  }
  for (const name of cache.keys()) if (!names.includes(name)) cache.delete(name)
  const limitMs = opts.timeLimitMs ?? SIZE_TIME_LIMIT_MS
  const deadline = now() + limitMs
  const limit = limiter(WALK_CONCURRENCY)
  const sizes = await Promise.all(
    names.map(async (name): Promise<[string, FolderSize] | null> => {
      const dir = join(root, name)
      let ino: number
      try {
        ino = (await lstat(dir)).ino
      } catch {
        // gone since the folder was listed
        return null
      }
      const cached = cache.get(name)
      const fresh = cached?.ino === ino ? await cached.size : null
      if (fresh && now() - fresh.measuredAt < SIZE_CACHE_MS) return [name, fresh]
      // measured by the first call that finds it missing or old; calls meanwhile wait for that one
      const again = cache.get(name)
      if (again && again !== cached) return [name, await again.size]
      const size = measureFolder(dir, { deadline, limitMs, now, limit })
      cache.set(name, { ino, size })
      return [name, await size]
    }),
  )
  return Object.fromEntries(sizes.filter((s) => s !== null))
}
