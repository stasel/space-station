/**
 * The sub-folders of a folder on the server, for the host folder field's suggestions (`hostFolders.list`). Space
 * station may run in a container, whose file system is not the server's, and a host folder mount names a path on the
 * server as Docker sees it: so the folder is read by Docker, through a folder helper (docker/folder-helper.ts
 * runFolderHelper: busybox, no network, no capabilities, a read-only root, removed when done) that bind-mounts it
 * read-only. Its `Mounts` entry never creates a folder that is missing: Docker refuses it ("bind source path does not
 * exist"), which is how a missing folder is told apart, and a lookup leaves the server as it found it.
 *
 * The helper runs as root without capabilities, so it reads what the folder's permissions let root read as an owner
 * or as anyone; a folder it may not read answers "access denied" in words rather than an empty list. Only real
 * folders are listed (`find -type d` does not follow links): inside the helper an absolute link points into the
 * helper's own file system, not the server's, so where it leads cannot be told. A link typed in full still works as a
 * mount, and its own lookup (Docker follows links when it binds) says it is there.
 *
 * `/` can be listed too: it is where the suggestions start, it is read like any other folder (names only, read-only,
 * one level), and an admin who can mount any folder of the server into a service sees nothing new in its names. On
 * Docker Desktop it may answer that Docker cannot mount it, like any folder File sharing leaves out.
 *
 * Each lookup starts a container, so at most HOST_FOLDER_HELPERS run at once for the whole server, HOST_FOLDER_QUEUE
 * more wait their turn and any beyond are refused (the browser's retry asks again a moment later); an answer is kept
 * for HOST_FOLDERS_CACHE_MS per path, and lookups of a path already being looked up share its answer. Docker's calls
 * have a deadline (CALL_TIMEOUT_MS each): on a network mount that is down it may never answer, and two such lookups
 * would keep both helpers, and so every other lookup waiting.
 */
import { cleanAbsPath } from '@space-station/shared'
import type { App } from '#/app.ts'
import { CALL_TIMEOUT_MS, dockerErrorMessage, isTimeout } from './client.ts'
import { ExecTimeoutError } from './exec.ts'
import { HELPER_FOLDER, runFolderHelper } from './folder-helper.ts'

/** Sub-folders one answer lists at most; `truncated` says when there were more. */
export const HOST_FOLDERS_MAX = 500
/**
 * Bytes of `find` output read at most: about 4,000 names of 255 bytes, many more short ones. A folder with more
 * sub-folders is listed in part, sorted, and marked truncated, so its listing never costs more than this.
 */
export const HOST_FOLDERS_OUTPUT_MAX = 1 << 20
/** How long an answer is kept for its path. */
export const HOST_FOLDERS_CACHE_MS = 5_000
/** Answers kept at most; the oldest go first. */
const CACHE_MAX = 200
/** Helpers that may run at once, for the whole server. */
export const HOST_FOLDER_HELPERS = 2
/** Lookups that may wait for a helper; more are refused. */
export const HOST_FOLDER_QUEUE = 8
/** How long the script in the helper may take. */
const LIST_TIMEOUT_MS = 5_000
/** The helper's exit code when the path is something other than a folder (a file Docker mounted as such). */
const NOT_A_FOLDER = 10

/**
 * - `folder`: listed (`folders`, `truncated`).
 * - `missing`: nothing is at the path.
 * - `not-a-folder`: a file (or another kind of file system entry), which a mount would mount as it is.
 * - `denied`: a folder the helper may not read.
 * - `unavailable`: Docker cannot mount the path (Docker Desktop's File sharing leaves it out, say) or does not answer
 *   in time (a network mount that is down); it may or may not be there.
 */
export type HostFolderState = 'folder' | 'missing' | 'not-a-folder' | 'denied' | 'unavailable'

export interface HostFolderList {
  /** The path looked up, cleaned (cleanAbsPath): no trailing slash, no empty or `.` segments. */
  path: string
  state: HostFolderState
  /** False only when Docker said nothing is at the path. */
  exists: boolean
  /** The names of its sub-folders, sorted; none unless `folder`. */
  folders: string[]
  /** It has more sub-folders than `folders` lists. */
  truncated: boolean
  /** Why no sub-folders are listed, in words: for `not-a-folder`, `denied` and `unavailable`. */
  problem: string | null
}

/** Too many lookups wait for a helper already: refused, to be asked again a moment later. */
export class HostFoldersBusyError extends Error {
  override name = 'HostFoldersBusyError'
  constructor() {
    super('Too many folder lookups at once: try again in a moment')
  }
}

const PREFIX = Buffer.from(`${HELPER_FOLDER}/`)
const utf8 = new TextDecoder('utf-8', { fatal: true })
const byName = new Intl.Collator('en', { numeric: true })

/**
 * The sub-folders' names from what `find <HELPER_FOLDER> … -print0` wrote: NUL-separated paths, of which only those
 * ending in a NUL are whole (output cut at HOST_FOLDERS_OUTPUT_MAX ends in part of a name, which is dropped). A name
 * may hold spaces and newlines; one whose bytes are not UTF-8 is left out, as a mount's path is sent to Docker as
 * UTF-8 text and could not name it. Sorted as people read names (`data2` before `data10`), at most `max`; `truncated`
 * when there were more, or the output was cut.
 */
export function parseFolderNames(
  out: Buffer,
  opts: { max?: number; cut?: boolean } = {},
): { folders: string[]; truncated: boolean } {
  const max = opts.max ?? HOST_FOLDERS_MAX
  const names: string[] = []
  let start = 0
  for (let end = out.indexOf(0); end >= 0; start = end + 1, end = out.indexOf(0, start)) {
    const entry = out.subarray(start, end)
    if (!entry.subarray(0, PREFIX.length).equals(PREFIX)) continue
    const raw = entry.subarray(PREFIX.length)
    if (raw.length === 0 || raw.includes(0x2f)) continue
    try {
      names.push(utf8.decode(raw))
    } catch {
      // not UTF-8: left out
    }
  }
  names.sort((a, b) => byName.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0))
  return { folders: names.slice(0, max), truncated: names.length > max || opts.cut === true }
}

/** The script the helper runs: whether the mount is a folder, then its sub-folders, NUL-separated, cut at a size. */
export const LIST_SCRIPT = `[ -d ${HELPER_FOLDER} ] || exit ${NOT_A_FOLDER}
find ${HELPER_FOLDER} -mindepth 1 -maxdepth 1 -type d -print0 | head -c ${HOST_FOLDERS_OUTPUT_MAX}`

/**
 * Docker's message without dockerode's prefix ("(HTTP code 500) server error - ") and on one line: Docker Desktop
 * spreads its "mounts denied" over several.
 */
function mountMessage(err: unknown): string {
  return dockerErrorMessage(err)
    .replace(/^\(HTTP code \d+\)[^-]*- /, '')
    .replace(/\s*\n\s*/g, ' ')
    .trim()
}

/** Docker refused to bind a path that is not there (a `Mounts` bind without CreateMountpoint). */
function isMissingSource(err: unknown): boolean {
  return /bind source path does not exist/i.test(dockerErrorMessage(err))
}

/**
 * Docker answered that it cannot mount the path (Docker Desktop: "mounts denied: The path … is not shared from the
 * host"), as opposed to a connection that failed or an image it could not get, which are errors of the lookup.
 */
function mountRefused(err: unknown): boolean {
  return (
    typeof (err as { statusCode?: unknown } | null)?.statusCode === 'number' &&
    /mount|bind source/i.test(dockerErrorMessage(err))
  )
}

/** Runs at most `max` lookups at once; up to `queue` more wait their turn in order, and any beyond are refused. */
export function helperQueue(max: number, queue: number) {
  let active = 0
  const waiting: (() => void)[] = []
  return {
    get active() {
      return active
    },
    get waiting() {
      return waiting.length
    },
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (active < max) active++
      else if (waiting.length >= queue) throw new HostFoldersBusyError()
      // the slot of the lookup that ends is handed to the next one in line: `active` stays as it is
      else await new Promise<void>((resolve) => waiting.push(resolve))
      try {
        return await fn()
      } finally {
        const next = waiting.shift()
        if (next) next()
        else active--
      }
    },
  }
}

interface Cached {
  answer: Promise<HostFolderList>
  /** When the answer came; null while it is being looked up. */
  at: number | null
}

interface State {
  queue: ReturnType<typeof helperQueue>
  cache: Map<string, Cached>
}

/** Per App, as the server has one: its helper queue and its answers by path. */
const states = new WeakMap<App, State>()

function stateOf(app: App): State {
  let s = states.get(app)
  if (!s) {
    s = { queue: helperQueue(HOST_FOLDER_HELPERS, HOST_FOLDER_QUEUE), cache: new Map() }
    states.set(app, s)
  }
  return s
}

export interface ListOptions {
  /** The helper; the unit tests pass a fake one. */
  run?: typeof runFolderHelper
  now?: () => number
}

/**
 * The sub-folders of `path` on the server, as Docker sees it (see the top of this file). `path` must have passed
 * absPathProblem (packages/shared paths.ts, which the browser checks too); it is cleaned here (cleanAbsPath), and
 * the answer is kept by the cleaned path, the one the browser compares it to. Throws HostFoldersBusyError when too many lookups wait already, and
 * Docker's own errors when Docker could not be asked (DockerUnavailableError, a connection that failed, the helper's
 * image that cannot be pulled); a path Docker refuses to mount is an answer (`unavailable`), not an error.
 */
export async function listHostFolders(
  app: App,
  path: string,
  opts: ListOptions = {},
): Promise<HostFolderList> {
  const now = opts.now ?? Date.now
  const key = cleanAbsPath(path)
  const { queue, cache } = stateOf(app)
  const t = now()
  for (const [k, c] of cache) if (c.at !== null && t - c.at >= HOST_FOLDERS_CACHE_MS) cache.delete(k)
  const hit = cache.get(key)
  if (hit) return hit.answer
  // asks Docker now, before the queue: without Docker, fail at once rather than after waiting a turn
  const { docker } = app.docker.get()
  const entry: Cached = {
    at: null,
    answer: queue
      .run(() => lookUp(docker, app.instanceId, key, opts.run ?? runFolderHelper))
      .then(
        (answer) => {
          entry.at = now()
          return answer
        },
        (err: unknown) => {
          // an error is not kept: the next lookup asks again
          if (cache.get(key) === entry) cache.delete(key)
          throw err
        },
      ),
  }
  cache.set(key, entry)
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  return entry.answer
}

async function lookUp(
  docker: Parameters<typeof runFolderHelper>[0],
  instanceId: string,
  path: string,
  run: typeof runFolderHelper,
): Promise<HostFolderList> {
  const answer = (state: HostFolderState, problem: string | null = null): HostFolderList => ({
    path,
    state,
    exists: state !== 'missing',
    folders: [],
    truncated: false,
    problem,
  })
  let r: Awaited<ReturnType<typeof runFolderHelper>>
  try {
    r = await run(docker, instanceId, {
      hostPath: path,
      readOnly: true,
      script: LIST_SCRIPT,
      timeoutMs: LIST_TIMEOUT_MS,
      callTimeoutMs: CALL_TIMEOUT_MS,
    })
  } catch (err) {
    if (isMissingSource(err)) return answer('missing')
    if (mountRefused(err)) return answer('unavailable', `Docker cannot mount ${path}: ${mountMessage(err)}`)
    // only the script's own time running out: a pull of the helper's image that timed out is an error of the lookup
    if (err instanceof ExecTimeoutError)
      return answer('unavailable', `Listing the folders of ${path} took too long`)
    if (isTimeout(err))
      return answer(
        'unavailable',
        `Docker did not answer in time for ${path}: is it on a network mount that is down?`,
      )
    throw err
  }
  if (r.code === NOT_A_FOLDER) return answer('not-a-folder', `${path} is a file, not a folder`)
  const out = r.stdoutBytes ?? Buffer.from(r.stdout)
  if (out.length === 0 && /permission denied/i.test(r.stderr))
    return answer('denied', `Access denied: Space station may not read the folder ${path}`)
  if (r.code !== 0)
    return answer('unavailable', `Cannot list ${path}: ${r.stderr.trim() || `exit code ${r.code}`}`)
  const { folders, truncated } = parseFolderNames(out, { cut: out.length >= HOST_FOLDERS_OUTPUT_MAX })
  return { ...answer('folder'), folders, truncated }
}
