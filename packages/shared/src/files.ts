/**
 * The files of a volume, as the Files page lists and edits them (apps/server/src/docker/volume-files.ts reads and
 * writes them through a helper container that mounts the volume's folder): the rules of a path inside a volume, what
 * the editor opens as text, and the limits. One copy for the browser and the server, so the page asks only for what
 * the server takes.
 */
import { z } from 'zod'

/** The largest file the editor opens, in bytes: a config file is far smaller, and a save travels as one request. */
export const FILE_EDIT_MAX = 512 * 1024
/** Entries of one folder listed at most; a folder with more is listed in part, and says so. */
export const FOLDER_ENTRIES_MAX = 2000
/** The longest name of a file or folder, in bytes of UTF-8: what Linux file systems take. */
export const FILE_NAME_MAX = 255
/** The longest path inside a volume, in characters. */
export const FILE_PATH_MAX = 1024
/** Versions of one file its history keeps: the oldest go first. */
export const FILE_VERSIONS_KEEP = 20

// TextEncoder and TextDecoder are the host's (every browser, Node), not the language's, and this package is
// type-checked without any host's types: what is used of them is spelled out here.
declare const TextEncoder: new () => { encode(text: string): Uint8Array }
declare const TextDecoder: new (
  label: string,
  options: { fatal: boolean; ignoreBOM: boolean },
) => { decode(bytes: Uint8Array): string }

const utf8 = new TextEncoder()
/** C0 control characters and DEL: a name with one cannot be told from another on a line, so none is addressed. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this looks for
const CONTROL = /[\u0000-\u001f\u007f]/

/**
 * What is wrong with the name of a file or folder, in words; null when there is nothing: not empty, not `.` or `..`,
 * no `/`, no control characters, and at most FILE_NAME_MAX bytes. Names that start with a dot are names like any
 * other (`.env`).
 */
export function fileNameProblem(name: string): string | null {
  if (name === '') return 'Enter a name'
  if (name === '.' || name === '..') return `${name} is not a name`
  if (name.includes('/')) return 'A name cannot contain /'
  if (CONTROL.test(name)) return 'A name cannot contain control characters'
  if (utf8.encode(name).length > FILE_NAME_MAX) return `Use at most ${FILE_NAME_MAX} bytes`
  return null
}

/**
 * What is wrong with a path inside a volume, in words; null when there is nothing. A path is relative to the volume's
 * folder, its names joined by `/`: `conf.d/default.conf`. The empty path is the folder itself. No leading or trailing
 * slash and no empty, `.` or `..` name, so a path never leaves the folder by how it is written (where a symbolic link
 * in it leads is the helper's to check, docker/volume-files.ts).
 */
export function filePathProblem(path: string): string | null {
  if (path === '') return null
  if (path.length > FILE_PATH_MAX) return `Use at most ${FILE_PATH_MAX} characters`
  for (const name of path.split('/')) {
    const problem = fileNameProblem(name)
    if (problem) return name === '' ? 'A path cannot start or end with /, or contain //' : problem
  }
  return null
}

/** A path inside a volume (filePathProblem); the empty path is the volume's folder. */
export const filePathSchema = z
  .string()
  .max(FILE_PATH_MAX)
  .superRefine((path, ctx) => {
    const problem = filePathProblem(path)
    if (problem) ctx.addIssue({ code: 'custom', message: problem })
  })

/** A path inside a volume that names something in it: never the volume's folder itself. */
export const fileInVolumeSchema = filePathSchema.refine((p) => p !== '', 'Name a file or folder')

/** The path of `name` in the folder `dir` (the empty path: the volume's folder). */
export const joinFilePath = (dir: string, name: string): string => (dir === '' ? name : `${dir}/${name}`)

/** The folder a path is in; the empty path for a name directly in the volume's folder. */
export function fileParent(path: string): string {
  const cut = path.lastIndexOf('/')
  return cut === -1 ? '' : path.slice(0, cut)
}

/** The last name of a path. */
export function fileBaseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** Every folder above a path, outermost first: `a/b/c.yml` is in `a` and `a/b`. */
export function fileAncestors(path: string): string[] {
  const names = path.split('/').slice(0, -1)
  return names.map((_, i) => names.slice(0, i + 1).join('/'))
}

/** Whether `path` is `folder` or inside it; everything is inside the volume's folder (the empty path). */
export function isInFilePath(path: string, folder: string): boolean {
  return folder === '' || path === folder || path.startsWith(`${folder}/`)
}

/** What a listed entry is. `link`: a symbolic link, whatever it leads to. `other`: a socket, a pipe, a device. */
export type FileKind = 'file' | 'folder' | 'link' | 'other'

/** One entry of a folder, as the tree lists it. */
export interface FileEntry {
  name: string
  kind: FileKind
  /** In bytes; a link's is the length of where it leads. */
  size: number
  /** When it was last changed, in ms since 1970. */
  modifiedAt: number
  /** Its permission bits as `ls` and `chmod` write them: `644`. */
  mode: string
  uid: number
  gid: number
}

const byName = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/** Folders first, then by name as people read names (`data2` before `data10`, capitals with their small letters). */
export function sortFileEntries<T extends Pick<FileEntry, 'name' | 'kind'>>(entries: readonly T[]): T[] {
  return [...entries].sort(
    (a, b) =>
      Number(b.kind === 'folder') - Number(a.kind === 'folder') ||
      byName.compare(a.name, b.name) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  )
}

/** A text file's content as the editor holds it, with what a save needs to write it back as it was found. */
export interface FileText {
  /** The text, without a byte order mark. */
  text: string
  /** The file starts with a UTF-8 byte order mark, which a save keeps. */
  bom: boolean
}

const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * The text of a file, or null when it is not text the editor can hold and write back unchanged: it has a NUL byte,
 * or bytes that are no UTF-8. An empty file is text. A byte order mark is taken off and remembered.
 */
export function decodeFileText(bytes: Uint8Array): FileText | null {
  if (bytes.includes(0)) return null
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  try {
    return { text: strict.decode(bom ? bytes.subarray(3) : bytes), bom }
  } catch {
    return null
  }
}

/** The bytes a save writes: the text as UTF-8, after its byte order mark when the file had one. */
export function encodeFileText(f: FileText): Uint8Array {
  const body = utf8.encode(f.text)
  if (!f.bom) return body
  const out = new Uint8Array(body.length + 3)
  out.set([0xef, 0xbb, 0xbf])
  out.set(body, 3)
  return out
}

/** How a file ends its lines: `crlf` only when every line break is one, so writing them back changes nothing. */
export type LineEnding = 'lf' | 'crlf'

/**
 * A file's text as an editor holds it, every line ending in a line feed, and how the file ended its lines. A file
 * that mixes both endings reads as `lf`, with the carriage returns of its CRLF lines gone: a save then writes line
 * feeds only, which a comparison shows as nothing, since both sides are compared as the editor holds them.
 */
export function splitLineEndings(text: string): { text: string; eol: LineEnding } {
  if (!text.includes('\r\n')) return { text, eol: 'lf' }
  const crlf = text.split('\r\n').length - 1
  const lf = text.split('\n').length - 1
  return { text: text.replaceAll('\r\n', '\n'), eol: crlf === lf ? 'crlf' : 'lf' }
}

/** The text as the file ends its lines: the reverse of splitLineEndings. */
export function joinLineEndings(text: string, eol: LineEnding): string {
  return eol === 'crlf' ? text.replaceAll('\n', '\r\n') : text
}

/** Names as a sentence lists them: `a`, `a and b`, `a, b and c`. */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** What a version in a file's history is. */
export type FileVersionKind =
  /** What the file held before a save, written by something other than the Files page (the app, a shell). */
  | 'found'
  /** What a save wrote. */
  | 'saved'

/** One version of a file in its history, without its content. */
export interface FileVersion {
  id: number
  /** When it was kept, in ms since 1970. */
  at: number
  kind: FileVersionKind
  /** Who saved it; empty for a found version. */
  actor: string
  /** Of the file's bytes, as hex. */
  sha256: string
  /** In bytes. */
  size: number
}
