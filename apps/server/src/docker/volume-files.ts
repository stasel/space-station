/**
 * The files of a volume, listed, read and changed for the Files page (trpc/routers/files.ts, engine/file-saves.ts).
 *
 * Every file is reached through a busybox helper container that bind-mounts only that volume's folder, by the path
 * Docker sees (prepareVolumeBackup's checks), never through Space station's own process:
 * - a volume's files belong to the containers that write them, and one of those can plant a symbolic link. Followed
 *   by Space station's process, a link could name any file it can reach (its master key, the database); inside the
 *   helper it can only lead to the helper's own file system, which holds busybox and is read-only. Where a link leads
 *   is still checked, so that the page can say "leads out of the volume" rather than show busybox's files;
 * - the helper runs as root with the capabilities that take reading and writing other users' files, so a file reads
 *   and saves whoever owns it, also when Space station runs as a user (development);
 * - it sees the folder as Docker does, which is the server's when Space station runs in a container.
 *
 * Starting a container takes far longer than running a command in one, and a page asks many times in a row (each
 * folder opened, the file, the save). So one helper per volume is kept for HELPER_IDLE_MS after its last use, as the
 * health gate keeps its probe helper (engine/health.ts HttpProber), and made anew when it is gone. It carries the
 * labels of a backup helper (role probe, the volume's name), so what already clears those clears it too: a start of
 * Space station (bootstrap.ts), a delete of the volume (Engine.removeVolume), and the clean-up once it has exited.
 * It sleeps HELPER_LIFE_SECONDS at most and removes itself, so a Space station that stops halfway leaves none behind
 * for long; it takes new calls only for HELPER_FRESH_MS, so that none is cut short by the end of that sleep.
 *
 * Paths are checked before they get here (packages/shared files.ts) and reach a script as arguments, never as part
 * of its text. A script ends with one of the exit codes below, which `failure` puts into words.
 */
import { createHash } from 'node:crypto'
import {
  FILE_EDIT_MAX,
  type FileEntry,
  type FileKind,
  FOLDER_ENTRIES_MAX,
  fileBaseName,
  fileNameProblem,
  fileParent,
  filePathProblem,
  sortFileEntries,
} from '@space-station/shared'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { KeyedMutex } from '#/engine/locks.ts'
import { CALL_TIMEOUT_MS, dockerErrorMessage, isConflict, isNotFound } from './client.ts'
import { type ExecResult, ExecTimeoutError, execCollect } from './exec.ts'
import { baseLabels, LABEL } from './labels.ts'
import { BackupRefusedError, prepareVolumeBackup, volumeBeingDeleted } from './volume-backup.ts'

/** Where the helper sees the volume's folder. */
const ROOT = '/folder'
/** The helper's only other place to write: memory, for a write's new content and the content it replaces. */
const TMP = '/tmp'
/** Room in TMP: two files of FILE_EDIT_MAX bytes, and to spare. */
const TMP_BYTES = 4 * FILE_EDIT_MAX
/**
 * How long a helper is kept after its last use: about as long as an edit takes between opening a file and saving it,
 * so that the save does not wait for a container to start.
 */
export const HELPER_IDLE_MS = 5 * 60_000
/**
 * How long a helper lives at most, in use or not; the next call then makes a new one. Shorter than what a download
 * counts as a helper left behind and removes (STALE_HELPER_SECONDS), which would end a write halfway.
 */
export const HELPER_LIFE_SECONDS = 8 * 60
/** Volumes with a helper at once; the one unused for longest gives way to a new one. */
const HELPERS_MAX = 4
/** Bytes of a listing read at most: a folder with more entries than fit is listed in part. */
export const LIST_OUTPUT_MAX = 1 << 20
/** Entries counted at most for a delete's confirmation. */
export const COUNT_MAX = 1000
/**
 * How long a script may take. The scripts themselves take milliseconds: this is for a Docker under load, which takes
 * seconds to run a command in a container, and a page that waits a while longer gets its answer.
 */
const SCRIPT_TIMEOUT_MS = 30_000
/** A write is given up on later still: one that is given up on may land all the same, which nobody is told. */
const WRITE_TIMEOUT_MS = 60_000
/** A delete may take this long: a folder with many thousands of files. */
const REMOVE_TIMEOUT_MS = 120_000
/**
 * How long a call waits for a helper to start: the storage check, its image and its container. A Docker under load
 * takes a call and answers much later, or never, and a page that waits must hear of it.
 */
const START_TIMEOUT_MS = 60_000
/**
 * How long a helper takes new calls. Later, what is left of its life might not see the longest call through (a
 * delete, and Docker's own calls around it), and a write that ends with its helper would leave a file half written:
 * the next call gets a new helper, and this one goes once the calls it still runs are over.
 */
export const HELPER_FRESH_MS = HELPER_LIFE_SECONDS * 1000 - (REMOVE_TIMEOUT_MS + CALL_TIMEOUT_MS) - 15_000

/** `work`, or what `late` gives thrown once it has taken longer than `ms`. The work is not stopped: nobody reads it. */
async function within<T>(work: Promise<T>, ms: number, late: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(late()), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** The scripts' exit codes. */
const EXIT = {
  missing: 44,
  outside: 45,
  notFolder: 46,
  noEntry: 47,
  brokenLink: 48,
  notFile: 49,
  exists: 50,
  changed: 51,
  failed: 52,
  /** A write failed and the file is as it was before. */
  unchanged: 53,
  /** A write failed and the file could not be put back as it was. */
  damaged: 54,
} as const

export type VolumeFileErrorCode =
  /** Nothing is at the path (any more). */
  | 'not-found'
  /** A symbolic link at the path, or in it, leads out of the volume or nowhere. */
  | 'link'
  /** Something else is at the path than what was asked for: a file where a folder was, or the reverse. */
  | 'wrong-kind'
  /** Something is at the path already. */
  | 'exists'
  /** The file is not what the caller last read: someone else wrote it since. */
  | 'changed'
  /** The volume cannot be opened now: no folder, the storage check fails, it is being deleted. */
  | 'unavailable'
  /** The command failed: a full disk, a read-only file system. The message has its own words. */
  | 'failed'
  /** A write failed halfway and the file could not be put back: it may hold part of the old or the new content. */
  | 'damaged'
  /** The change is not one the Files page makes: no text file, nothing to save. */
  | 'refused'

/** A file operation that did not happen; the message says why, in words for the page. */
export class VolumeFileError extends Error {
  override name = 'VolumeFileError'
  readonly code: VolumeFileErrorCode

  constructor(code: VolumeFileErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

/** What is at a path, once any symbolic link is followed. */
export interface FileStat {
  kind: Exclude<FileKind, 'link'>
  size: number
  /** In ms since 1970. */
  modifiedAt: number
  /** Permission bits as `chmod` takes them: `644`. */
  mode: string
  uid: number
  gid: number
}

export interface FolderList {
  /** The folder's path once links in it are followed; the path asked for when there are none. */
  path: string
  /** Sorted: folders first, then by name. At most FOLDER_ENTRIES_MAX. */
  entries: FileEntry[]
  /** The folder has more entries than listed. */
  truncated: boolean
  /** Entries left out because their names cannot be addressed: bytes that are no UTF-8, or control characters. */
  hidden: number
}

export interface FileRead {
  /** The file's path once links are followed; the path asked for when there are none. */
  path: string
  stat: FileStat
  /** Its bytes when it is a file of at most FILE_EDIT_MAX bytes; null for a larger one and for what is no file. */
  bytes: Buffer | null
  /** The SHA-256 of `bytes`, which a save names as the content it replaces; null without bytes. */
  sha256: string | null
}

export interface FileWritten {
  stat: FileStat
  sha256: string
}

/**
 * Reads and changes the files of volumes. The Docker one below is the real thing; the unit tests of what builds on
 * it (the history, the save with its restart, the API) pass one that keeps files in a folder of their own.
 */
export interface VolumeFileStore {
  /** The entries of a folder (`''`: the volume's folder). */
  list(volume: string, path: string): Promise<FolderList>
  /** What is at a path, and its bytes when it is a file small enough to edit. */
  read(volume: string, path: string): Promise<FileRead>
  /**
   * Writes a file's content. `expect` is the SHA-256 of the content it replaces, as read() gave it, or `new` for a
   * file that is not there yet; anything else at the path refuses the write (`changed`, `exists`, `not-found`). An
   * existing file is written in place: it keeps its owner, its permissions and its identity (a hard link, or a
   * container that mounts the file itself, still sees it). A new one gets its folder's owner and its folder's
   * permissions without the execute bits. A write that fails leaves the file as it was (`failed`), or says that it
   * could not (`damaged`).
   */
  write(volume: string, path: string, bytes: Buffer, expect: string): Promise<FileWritten>
  /** Makes a folder, with its parent's owner and permissions. */
  createFolder(volume: string, path: string): Promise<void>
  /** Renames or moves a file or folder inside the volume; never onto something that is there. */
  rename(volume: string, from: string, to: string): Promise<void>
  /** Removes a file, a link (never what it leads to) or a folder with everything in it. */
  remove(volume: string, path: string): Promise<void>
  /** How many files and folders a folder holds, at any depth, counted up to COUNT_MAX; 0 for what is no folder. */
  count(volume: string, path: string): Promise<{ entries: number; more: boolean }>
  /** Lets go of every helper. Safe to call again. */
  close(): Promise<void>
}

/** The SHA-256 of a file's bytes, as hex. */
export const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/**
 * What every script starts with. `folder <path>` finds a folder of the volume, links followed, as $D, and ends the
 * script when nothing is there, when it leads out of the volume, or when it is no folder. `there <file>` says whether
 * anything is at a path, a link that leads nowhere too.
 */
const PREAMBLE = `R=${ROOT}
folder() {
  D=$(realpath "$R/$1" 2>/dev/null) || exit ${EXIT.missing}
  case "$D/" in "$R"/*) ;; *) exit ${EXIT.outside} ;; esac
  [ -d "$D" ] && return
  [ -e "$D" ] && exit ${EXIT.notFolder}
  exit ${EXIT.missing}
}
there() { [ -e "$1" ] || [ -L "$1" ]; }
STAT='%F|%s|%Y|%u|%g|%a'
`

/**
 * $1: the folder. One record per entry, `type|size|mtime|uid|gid|mode|./name//` and a line feed: a name cannot hold
 * a slash, so two of them end a record whatever else the name holds. The folder's own path goes to stderr.
 */
const LIST_SCRIPT = `folder "$1"
cd "$D" || exit ${EXIT.noEntry}
printf '%s' "$D" >&2
find . -mindepth 1 -maxdepth 1 -exec stat -c "$STAT|%n//" {} + 2>/dev/null | head -c ${LIST_OUTPUT_MAX}
`

/**
 * $1: the folder, $2: the name. Stdout: the stat line of what the path leads to, then the file's bytes when it is a
 * file of at most FILE_EDIT_MAX bytes. Stderr: the path it leads to, or, for a link that leads out of the volume or
 * nowhere, where the link points.
 */
const READ_SCRIPT = `folder "$1"
cd "$D" || exit ${EXIT.noEntry}
f="./$2"
there "$f" || exit ${EXIT.missing}
p=$(realpath "$f" 2>/dev/null) || p=
if [ -z "$p" ] || ! [ -e "$p" ]; then readlink "$f" >&2; exit ${EXIT.brokenLink}; fi
case "$p/" in "$R"/*) ;; *) readlink "$f" >&2; exit ${EXIT.outside} ;; esac
printf '%s' "$p" >&2
st=$(stat -c "$STAT" "$p") || exit ${EXIT.failed}
printf '%s\\n' "$st"
[ -f "$p" ] || exit 0
s=\${st#*|}
[ "\${s%%|*}" -le ${FILE_EDIT_MAX} ] || exit 0
head -c ${FILE_EDIT_MAX + 1} "$p"
`

/**
 * $1: the folder, $2: the name, $3: the SHA-256 the file must have now, or `new`, $4: how many bytes of new content
 * come on stdin, $5: their SHA-256. The bytes are read on every way out (`quit`): see execCollect.
 *
 * The new content goes to the helper's memory (TMP, a tmpfs) first and is checked there, so a connection that
 * drops halfway never reaches the file. Only then is the file written, in place. Should that fail (a full disk), the
 * content it had, kept in memory too, is written back. Stdout: the stat line of the file as written.
 */
const WRITE_SCRIPT = `n="$4"
T=${TMP}/w
quit() { head -c "$n" >/dev/null; exit "$1"; }
sum() { s=$(sha256sum < "$1") || return 1; printf '%s' "\${s%% *}"; }
D=$(realpath "$R/$1" 2>/dev/null) || quit ${EXIT.missing}
case "$D/" in "$R"/*) ;; *) quit ${EXIT.outside} ;; esac
[ -d "$D" ] || { [ -e "$D" ] && quit ${EXIT.notFolder}; quit ${EXIT.missing}; }
cd "$D" || quit ${EXIT.noEntry}
f="./$2"
if there "$f"; then
  [ "$3" = new ] && quit ${EXIT.exists}
  if [ -L "$f" ]; then
    p=$(realpath "$f" 2>/dev/null) || quit ${EXIT.brokenLink}
    [ -e "$p" ] || quit ${EXIT.brokenLink}
    case "$p/" in "$R"/*) ;; *) quit ${EXIT.outside} ;; esac
    f="$p"
  fi
  [ -f "$f" ] || quit ${EXIT.notFile}
  [ "$(sum "$f")" = "$3" ] || quit ${EXIT.changed}
else
  [ "$3" = new ] || quit ${EXIT.missing}
fi
rm -f "$T".*
head -c "$n" > "$T.new" || { rm -f "$T".*; exit ${EXIT.unchanged}; }
if [ "$(sum "$T.new")" != "$5" ]; then
  echo 'the new content did not arrive whole' >&2
  rm -f "$T".*
  exit ${EXIT.unchanged}
fi
if [ "$3" = new ]; then
  if cat "$T.new" > "$f" && [ "$(sum "$f")" = "$5" ]; then
    chmod "$(printf '%o' $(( 0$(stat -c %a .) & 0666 )))" "$f"
    chown "$(stat -c %u:%g .)" "$f"
  else
    rm -f "$f" "$T".*
    exit ${EXIT.unchanged}
  fi
else
  cat "$f" > "$T.old" || { rm -f "$T".*; exit ${EXIT.unchanged}; }
  if ! { cat "$T.new" > "$f" && [ "$(sum "$f")" = "$5" ]; }; then
    if cat "$T.old" > "$f" 2>/dev/null && [ "$(sum "$f")" = "$3" ]; then
      rm -f "$T".*
      exit ${EXIT.unchanged}
    fi
    rm -f "$T".*
    exit ${EXIT.damaged}
  fi
fi
rm -f "$T".*
stat -c "$STAT" "$f"
`

/** $1: the folder, $2: the name of the folder to make in it, with its parent's owner and permissions. */
const MKDIR_SCRIPT = `folder "$1"
cd "$D" || exit ${EXIT.noEntry}
f="./$2"
there "$f" && exit ${EXIT.exists}
mkdir "$f" || exit ${EXIT.failed}
chmod "$(stat -c %a .)" "$f"
chown "$(stat -c %u:%g .)" "$f"
`

/** $1, $2: the folder and name it has; $3, $4: the folder and name it gets. A link is renamed itself. */
const RENAME_SCRIPT = `folder "$1"
from="$D/$2"
folder "$3"
to="$D/$4"
there "$from" || exit ${EXIT.missing}
there "$to" && exit ${EXIT.exists}
mv "$from" "$to" || exit ${EXIT.failed}
`

/** $1: the folder, $2: the name. A link is removed itself, never followed; a folder goes with everything in it. */
const REMOVE_SCRIPT = `folder "$1"
cd "$D" || exit ${EXIT.noEntry}
f="./$2"
there "$f" || exit ${EXIT.missing}
rm -rf "$f"
there "$f" && exit ${EXIT.failed}
exit 0
`

/** $1: the folder, $2: the name. How many entries a folder holds at any depth, up to one more than COUNT_MAX. */
const COUNT_SCRIPT = `folder "$1"
cd "$D" || exit ${EXIT.noEntry}
f="./$2"
there "$f" || exit ${EXIT.missing}
if [ -d "$f" ] && ! [ -L "$f" ]; then find "$f" -mindepth 1 | head -n ${COUNT_MAX + 1} | wc -l; else echo 0; fi
`

/** A script as the command a helper runs: its arguments reach it as $1, $2, …, never as part of its text. */
const command = (script: string, args: readonly string[]): string[] => [
  'sh',
  '-c',
  `${PREAMBLE}${script}`,
  'sh',
  ...args,
]

/**
 * The command that writes a file (WRITE_SCRIPT), which reads the bytes from its standard input. Exported for the test
 * that runs it where the disk is full.
 */
export const fileWriteCommand = (path: string, bytes: Buffer, expect: string): string[] =>
  command(WRITE_SCRIPT, [fileParent(path), fileBaseName(path), expect, String(bytes.length), sha256Of(bytes)])

const utf8 = new TextDecoder('utf-8', { fatal: true })
const RECORD_END = Buffer.from('//\n')

/** What busybox's `stat -c %F` calls each kind of entry. */
function kindOf(type: string): FileKind {
  if (type === 'directory') return 'folder'
  if (type === 'symbolic link') return 'link'
  return type === 'regular file' || type === 'regular empty file' ? 'file' : 'other'
}

/** A stat line, `type|size|mtime|uid|gid|mode`; null when it is not one. */
function parseStat(line: string): (Omit<FileStat, 'kind'> & { kind: FileKind }) | null {
  const [type, size, mtime, uid, gid, mode, ...rest] = line.split('|')
  if (type === undefined || mode === undefined || rest.length) return null
  const n = [size, mtime, uid, gid].map(Number)
  if (n.some((v) => !Number.isSafeInteger(v) || v < 0) || !/^[0-7]{1,4}$/.test(mode)) return null
  const [bytes = 0, at = 0, owner = 0, group = 0] = n
  return { kind: kindOf(type), size: bytes, modifiedAt: at * 1000, uid: owner, gid: group, mode }
}

/**
 * The entries of a folder from what LIST_SCRIPT wrote. Only records that end in their two slashes are whole: output
 * cut at LIST_OUTPUT_MAX ends in part of one, which is dropped. An entry whose name cannot be addressed (bytes that
 * are no UTF-8, a control character) is counted as hidden, not listed: no call could name it. Sorted, at most `max`
 * entries; `truncated` when there were more or the output was cut.
 */
export function parseFolderListing(
  out: Buffer,
  opts: { max?: number; cut?: boolean } = {},
): Pick<FolderList, 'entries' | 'truncated' | 'hidden'> {
  const max = opts.max ?? FOLDER_ENTRIES_MAX
  const entries: FileEntry[] = []
  let hidden = 0
  let start = 0
  for (
    let end = out.indexOf(RECORD_END);
    end >= 0;
    start = end + RECORD_END.length, end = out.indexOf(RECORD_END, start)
  ) {
    const record = out.subarray(start, end)
    // the name is everything after the sixth bar: a name may hold bars itself
    let bar = -1
    for (let i = 0; i < 6 && (i === 0 || bar >= 0); i++) bar = record.indexOf(0x7c, bar + 1)
    if (bar < 0) continue
    const stat = parseStat(record.subarray(0, bar).toString('latin1'))
    const raw = record.subarray(bar + 1)
    // find prints each entry as ./name
    if (!stat || raw[0] !== 0x2e || raw[1] !== 0x2f || raw.length < 3) continue
    let name: string
    try {
      name = utf8.decode(raw.subarray(2))
    } catch {
      hidden++
      continue
    }
    if (fileNameProblem(name) !== null) {
      hidden++
      continue
    }
    entries.push({ name, ...stat })
  }
  return {
    entries: sortFileEntries(entries).slice(0, max),
    truncated: entries.length > max || opts.cut === true,
    hidden,
  }
}

/** A path of the helper as a path inside the volume; null when it is not inside, or cannot be addressed. */
function insideVolume(helperPath: string): string | null {
  if (helperPath === ROOT) return ''
  if (!helperPath.startsWith(`${ROOT}/`)) return null
  const path = helperPath.slice(ROOT.length + 1)
  return filePathProblem(path) === null ? path : null
}

/** How a message names a path: the volume's own folder has no name. */
const named = (path: string): string => (path === '' ? "The volume's folder" : path)

/** Why a script ended with a code other than 0, as an error the page shows. */
function failure(r: ExecResult, path: string): VolumeFileError {
  const said = r.stderr.trim().replace(/\s*\n\s*/g, ' ')
  switch (r.code) {
    case EXIT.missing:
      return new VolumeFileError('not-found', `${named(path)} is not there any more`)
    case EXIT.outside:
      return new VolumeFileError(
        'link',
        `${named(path)} is a link that leads out of the volume${said ? `, to ${said}` : ''}`,
      )
    case EXIT.brokenLink:
      return new VolumeFileError(
        'link',
        `${named(path)} is a link to ${said || 'something'} that is not there`,
      )
    case EXIT.notFolder:
      return new VolumeFileError('wrong-kind', `${named(path)} is not a folder`)
    case EXIT.notFile:
      return new VolumeFileError('wrong-kind', `${named(path)} is not a file`)
    case EXIT.exists:
      return new VolumeFileError('exists', `${named(path)} exists already`)
    case EXIT.changed:
      return new VolumeFileError('changed', `${named(path)} changed on the server since it was opened`)
    case EXIT.unchanged:
      return new VolumeFileError(
        'failed',
        `${named(path)} could not be written${said ? `: ${said}` : ''}. It is as it was`,
      )
    case EXIT.damaged:
      return new VolumeFileError(
        'damaged',
        `${named(path)} could not be written${said ? `: ${said}` : ''}, and could not be put back as it was either`,
      )
    default:
      return new VolumeFileError('failed', said || `The command ended with code ${r.code}`)
  }
}

interface Session {
  volume: string
  helper: Promise<Docker.Container>
  /** When it was asked for: its helper started no earlier, so it is no older than this says. */
  since: number
  /** Calls running in it now. */
  inUse: number
  usedAt: number
  idle: NodeJS.Timeout | undefined
}

/** The files of volumes, through one kept helper container per volume (see the top of this file). */
export class DockerVolumeFiles implements VolumeFileStore {
  readonly #app: App
  readonly #sessions = new Map<string, Session>()
  readonly #writes = new KeyedMutex()
  readonly #freshMs: number
  #closed = false

  /** `freshMs`: how long a helper takes new calls, for tests that cannot wait minutes for one to grow old. */
  constructor(app: App, opts: { freshMs?: number } = {}) {
    this.#app = app
    this.#freshMs = opts.freshMs ?? HELPER_FRESH_MS
  }

  async list(volume: string, path: string): Promise<FolderList> {
    const r = await this.#run(volume, command(LIST_SCRIPT, [path]))
    if (r.code !== 0) throw failure(r, path)
    const out = r.stdoutBytes
    return {
      path: insideVolume(r.stderr) ?? path,
      ...parseFolderListing(out, { cut: out.length >= LIST_OUTPUT_MAX }),
    }
  }

  async read(volume: string, path: string): Promise<FileRead> {
    const r = await this.#run(volume, command(READ_SCRIPT, [fileParent(path), fileBaseName(path)]))
    if (r.code !== 0) throw failure(r, path)
    const nl = r.stdoutBytes.indexOf(0x0a)
    const stat = parseStat(r.stdoutBytes.subarray(0, Math.max(nl, 0)).toString('latin1'))
    // what a path leads to is never a link itself
    if (nl < 0 || !stat || stat.kind === 'link')
      throw new VolumeFileError('failed', `Cannot read ${path}: the helper gave no answer to read`)
    const content = r.stdoutBytes.subarray(nl + 1)
    const bytes = stat.kind === 'file' && stat.size <= FILE_EDIT_MAX && content.length <= FILE_EDIT_MAX
    return {
      path: insideVolume(r.stderr) ?? path,
      stat: { ...stat, kind: stat.kind },
      bytes: bytes ? Buffer.from(content) : null,
      sha256: bytes ? sha256Of(content) : null,
    }
  }

  async write(volume: string, path: string, bytes: Buffer, expect: string): Promise<FileWritten> {
    // one write of a volume at a time: they share the helper's memory, which each clears before it starts
    const r = await this.#writes.run(volume, () =>
      this.#run(volume, fileWriteCommand(path, bytes, expect), { stdin: bytes, timeoutMs: WRITE_TIMEOUT_MS }),
    )
    // a new file's folder is what is missing then, not the file
    if (r.code === EXIT.missing && expect === 'new')
      throw new VolumeFileError('not-found', `The folder ${fileParent(path)} is not there any more`)
    if (r.code !== 0) throw failure(r, path)
    const stat = parseStat(r.stdout.trim())
    if (!stat || stat.kind === 'link')
      throw new VolumeFileError(
        'failed',
        `Cannot tell whether ${path} was written: the helper gave no answer`,
      )
    return { stat: { ...stat, kind: stat.kind }, sha256: sha256Of(bytes) }
  }

  async createFolder(volume: string, path: string): Promise<void> {
    const r = await this.#run(volume, command(MKDIR_SCRIPT, [fileParent(path), fileBaseName(path)]))
    if (r.code !== 0) throw failure(r, r.code === EXIT.exists ? path : fileParent(path))
  }

  async rename(volume: string, from: string, to: string): Promise<void> {
    const r = await this.#run(
      volume,
      command(RENAME_SCRIPT, [fileParent(from), fileBaseName(from), fileParent(to), fileBaseName(to)]),
    )
    if (r.code !== 0) throw failure(r, r.code === EXIT.exists ? to : from)
  }

  async remove(volume: string, path: string): Promise<void> {
    const r = await this.#run(volume, command(REMOVE_SCRIPT, [fileParent(path), fileBaseName(path)]), {
      timeoutMs: REMOVE_TIMEOUT_MS,
    })
    if (r.code === EXIT.failed)
      throw new VolumeFileError('failed', `Not everything of ${path} could be removed`)
    if (r.code !== 0) throw failure(r, path)
  }

  async count(volume: string, path: string): Promise<{ entries: number; more: boolean }> {
    const r = await this.#run(volume, command(COUNT_SCRIPT, [fileParent(path), fileBaseName(path)]))
    if (r.code !== 0) throw failure(r, path)
    const n = Number(r.stdout.trim())
    const entries = Number.isSafeInteger(n) && n > 0 ? n : 0
    return { entries: Math.min(entries, COUNT_MAX), more: entries > COUNT_MAX }
  }

  async close(): Promise<void> {
    this.#closed = true
    await Promise.all([...this.#sessions.values()].map((s) => this.#drop(s)))
  }

  /**
   * Runs a script in the volume's helper. A helper that is gone (its life was over, a volume delete or a restart of
   * Docker removed it) is made anew once; so is one Docker says is not running. Docker's own calls have a deadline
   * too, the helper's start and those around the script (execCollect times the script alone): a call Docker never
   * answers ends as a script that takes too long does.
   */
  async #run(
    volume: string,
    cmd: string[],
    opts: { stdin?: Buffer; timeoutMs?: number } = {},
  ): Promise<ExecResult> {
    if (this.#closed) throw new VolumeFileError('unavailable', 'Space station is stopping')
    if (volumeBeingDeleted(volume))
      throw new VolumeFileError('unavailable', `Volume ${volume} is being deleted`)
    const { docker } = this.#app.docker.get()
    const timeoutMs = opts.timeoutMs ?? SCRIPT_TIMEOUT_MS
    const noAnswer = () =>
      new VolumeFileError('failed', `The files of volume ${volume} did not answer in time`)
    for (let attempt = 1; ; attempt++) {
      const s = this.#session(volume)
      s.inUse++
      s.usedAt = Date.now()
      clearTimeout(s.idle)
      let helper: Docker.Container
      let late = false
      try {
        helper = await within(s.helper, START_TIMEOUT_MS, () => {
          late = true
          return noAnswer()
        })
      } catch (err) {
        this.#released(s)
        // a start that only takes long is left to it: the next call waits for it again, and finds the helper there
        // when Docker was merely slow. One nobody waits for any more is dropped like any unused helper (#released)
        if (!late) void this.#drop(s)
        throw err
      }
      try {
        return await within(
          execCollect(docker, helper, cmd, { timeoutMs, stdin: opts.stdin }),
          timeoutMs + CALL_TIMEOUT_MS,
          () => new ExecTimeoutError(timeoutMs),
        )
      } catch (err) {
        if (err instanceof ExecTimeoutError) throw noAnswer()
        if (!isNotFound(err) && !isConflict(err)) throw err
        void this.#drop(s)
        if (attempt > 1)
          throw new VolumeFileError(
            'unavailable',
            `Cannot open the files of volume ${volume}: ${dockerErrorMessage(err)}`,
          )
      } finally {
        this.#released(s)
      }
    }
  }

  /**
   * A call in the session is over: once none runs, it is dropped after HELPER_IDLE_MS without another, and at once
   * when it takes no new calls any more (it grew old, or was dropped while this call ran).
   */
  #released(s: Session): void {
    s.inUse--
    if (s.inUse > 0) return
    if (this.#sessions.get(s.volume) !== s) return void this.#drop(s)
    clearTimeout(s.idle)
    s.idle = setTimeout(() => void this.#drop(s), HELPER_IDLE_MS)
    s.idle.unref()
  }

  /**
   * The volume's session, started when there is none, or when the one there is too old to see another call through
   * (HELPER_FRESH_MS); the one unused for longest makes room for it.
   */
  #session(volume: string): Session {
    const existing = this.#sessions.get(volume)
    if (existing && Date.now() - existing.since < this.#freshMs) return existing
    if (existing) {
      // the calls it runs end in it; without any, it goes now
      clearTimeout(existing.idle)
      this.#sessions.delete(volume)
      if (existing.inUse === 0) void this.#drop(existing)
    }
    if (this.#sessions.size >= HELPERS_MAX) {
      const idle = [...this.#sessions.values()]
        .filter((s) => s.inUse === 0)
        .sort((a, b) => a.usedAt - b.usedAt)[0]
      if (idle) void this.#drop(idle)
    }
    const now = Date.now()
    const s: Session = {
      volume,
      helper: this.#start(volume),
      since: now,
      inUse: 0,
      usedAt: now,
      idle: undefined,
    }
    // awaited by each call that uses it; a session nobody awaits yet must not fail the process
    s.helper.catch(() => {})
    this.#sessions.set(volume, s)
    return s
  }

  /** Starts the helper of a volume, once its folder is known to be what Docker mounts (prepareVolumeBackup). */
  async #start(volume: string): Promise<Docker.Container> {
    const app = this.#app
    let hostPath: string
    try {
      hostPath = await prepareVolumeBackup(app, volume)
    } catch (err) {
      if (err instanceof BackupRefusedError)
        throw new VolumeFileError(err.status === 404 ? 'not-found' : 'unavailable', err.message)
      throw err
    }
    const { docker } = app.docker.get()
    let helper: Docker.Container
    try {
      helper = await docker.createContainer({
        Image: PROBE_IMAGE,
        Cmd: ['sleep', String(HELPER_LIFE_SECONDS)],
        User: '0:0',
        Labels: { ...baseLabels(app.instanceId, 'probe'), [LABEL.volume]: volume },
        NetworkDisabled: true,
        StopTimeout: 1,
        HostConfig: {
          NetworkMode: 'none',
          CapDrop: ['ALL'],
          // root without capabilities is held to the files' permissions like any user: these read, write and remove
          // what a container wrote as another user, and give a new file its folder's owner
          CapAdd: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN'],
          SecurityOpt: ['no-new-privileges'],
          ReadonlyRootfs: true,
          Tmpfs: { [TMP]: `rw,noexec,nosuid,nodev,size=${TMP_BYTES}` },
          AutoRemove: true,
          LogConfig: { Type: 'none', Config: {} },
          Mounts: [{ Type: 'bind', Source: hostPath, Target: ROOT, ReadOnly: false }],
        },
      })
    } catch (err) {
      throw new VolumeFileError(
        'unavailable',
        `Cannot open the files of volume ${volume}: ${dockerErrorMessage(err)}`,
      )
    }
    try {
      await helper.start()
    } catch (err) {
      await helper.remove({ force: true }).catch(() => {})
      throw new VolumeFileError(
        'unavailable',
        `Cannot open the files of volume ${volume}: ${dockerErrorMessage(err)}`,
      )
    }
    return helper
  }

  /** Forgets a session and removes its helper, if it was made. Never throws. */
  async #drop(s: Session): Promise<void> {
    clearTimeout(s.idle)
    if (this.#sessions.get(s.volume) === s) this.#sessions.delete(s.volume)
    await s.helper.then(
      (helper) => helper.remove({ force: true }).catch(() => {}),
      () => {},
    )
  }
}
