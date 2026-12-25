/**
 * What the Files page of a volume shows and decides, apart from its components: the rows of the folder tree, how the
 * arrow keys move through them and which of them hold unsaved edits, where a file is inside each service's container,
 * which syntax colours a file gets, what to do when the server's copy of an open file changes, and the texts of a
 * version, of a syntax problem and of the question a page with unsaved edits asks. Pure, so the unit tests import it
 * (no imports from the web app, no DOM types).
 */
import {
  FILE_EDIT_MAX,
  type FileEntry,
  type FileVersion,
  fileBaseName,
  fileParent,
  formatBytes,
  isInFilePath,
  joinFilePath,
  listNames,
} from '@space-station/shared'

// ── the tree ──────────────────────────────────────────────────────────────────

/** A folder's listing as the tree has it: on its way, failed, or there. */
export type FolderState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; entries: readonly FileEntry[]; truncated: boolean; hidden: number }

/** A line of the tree: an entry, or a note about the folder above it (empty, loading, why it could not be listed). */
export type TreeRow =
  | { kind: 'entry'; path: string; depth: number; entry: FileEntry; expanded: boolean }
  | { kind: 'note'; path: string; depth: number; text: string; tone: 'muted' | 'danger'; retry: boolean }

/**
 * The tree's lines from top to bottom: the volume's entries, and under each open folder its own, a level deeper. A
 * folder that is open but not listed yet, empty, or cut short gets a note in place of (or after) its entries.
 */
export function treeRows(
  folders: ReadonlyMap<string, FolderState>,
  open: ReadonlySet<string>,
  folder = '',
  depth = 0,
): TreeRow[] {
  const state = folders.get(folder) ?? { status: 'loading' }
  const note = (text: string, tone: 'muted' | 'danger' = 'muted', retry = false): TreeRow => ({
    kind: 'note',
    path: folder,
    depth,
    text,
    tone,
    retry,
  })
  if (state.status === 'loading') return [note('Loading…')]
  if (state.status === 'error') return [note(state.message, 'danger', true)]
  const rows: TreeRow[] = []
  for (const entry of state.entries) {
    const path = joinFilePath(folder, entry.name)
    const expanded = entry.kind === 'folder' && open.has(path)
    rows.push({ kind: 'entry', path, depth, entry, expanded })
    if (expanded) rows.push(...treeRows(folders, open, path, depth + 1))
  }
  if (!state.entries.length && !state.hidden)
    rows.push(note(folder === '' ? 'This volume is empty' : 'Empty'))
  if (state.hidden)
    rows.push(
      note(
        `${state.hidden} ${state.hidden === 1 ? 'entry has a name' : 'entries have names'} that cannot be shown`,
      ),
    )
  if (state.truncated) rows.push(note(`Only the first ${state.entries.length} entries are listed`))
  return rows
}

export type TreeKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End'

/**
 * What an arrow key does on the tree's row `path`: the row that takes the focus, or the folder that opens or closes.
 * Up and Down move over the entries (notes are skipped); Right opens a closed folder, or goes to an open one's first
 * entry; Left closes an open folder, or goes to the folder the row is in. Null when the key does nothing there.
 */
export function treeStep(
  rows: readonly TreeRow[],
  path: string,
  key: TreeKey,
): { focus: string } | { toggle: string } | null {
  const entries = rows.filter((r) => r.kind === 'entry')
  const at = entries.findIndex((r) => r.path === path)
  const to = (r: TreeRow | undefined) => (r && r.path !== path ? { focus: r.path } : null)
  if (key === 'Home') return to(entries[0])
  if (key === 'End') return to(entries.at(-1))
  const row = entries[at]
  if (!row) return to(entries[0])
  if (key === 'ArrowDown') return to(entries[at + 1])
  if (key === 'ArrowUp') return to(entries[at - 1])
  const folder = row.entry.kind === 'folder'
  if (key === 'ArrowRight') {
    if (!folder) return null
    if (!row.expanded) return { toggle: row.path }
    const first = entries[at + 1]
    return first && fileParent(first.path) === row.path ? { focus: first.path } : null
  }
  if (folder && row.expanded) return { toggle: row.path }
  return row.depth > 0 ? { focus: fileParent(row.path) } : null
}

/** The folder a new file or folder goes into when the tree's row `path` is the one in use: itself, or its own. */
export function folderFor(rows: readonly TreeRow[], path: string | null): string {
  if (path === null) return ''
  const row = rows.find((r) => r.kind === 'entry' && r.path === path)
  if (row?.kind !== 'entry') return ''
  return row.entry.kind === 'folder' ? row.path : fileParent(row.path)
}

/** A path after the file or folder `from` was renamed to `to`: itself when it is not `from` or inside it. */
export function renamedPath(path: string, from: string, to: string): string {
  if (path === from) return to
  return isInFilePath(path, from) ? `${to}${path.slice(from.length)}` : path
}

// ── where a file is in a container ────────────────────────────────────────────

export interface MountLike {
  /** The path in the container. */
  target: string
  readOnly: boolean
  /** The folder of the volume mounted there; empty for the volume's own. */
  from: string
}

/** The path a file of the volume has through a mount; null when the mount is of a folder the file is not in. */
export function pathInContainer(mount: MountLike, path: string): string | null {
  if (!isInFilePath(path, mount.from)) return null
  const rest = mount.from === '' ? path : path.slice(mount.from.length + 1)
  const base = mount.target.replace(/\/+$/, '')
  return rest === '' ? base || '/' : `${base}/${rest}`
}

/** Where each service's container has a file of the volume, one line per path. */
export function containerPaths(
  services: readonly { label: string; mounts: readonly MountLike[] }[],
  path: string,
): { label: string; path: string; readOnly: boolean }[] {
  const out: { label: string; path: string; readOnly: boolean }[] = []
  for (const s of services)
    for (const m of s.mounts) {
      const inside = pathInContainer(m, path)
      if (inside !== null && !out.some((o) => o.label === s.label && o.path === inside))
        out.push({ label: s.label, path: inside, readOnly: m.readOnly })
    }
  return out
}

// ── the editor ────────────────────────────────────────────────────────────────

/** The syntaxes the editor colours. */
export type FileLanguage = 'yaml' | 'json' | 'toml' | 'properties' | 'nginx' | 'shell' | 'xml'

/** What the editor's status line calls each. */
export const LANGUAGE_NAME: Record<FileLanguage, string> = {
  yaml: 'YAML',
  json: 'JSON',
  toml: 'TOML',
  properties: 'INI',
  nginx: 'nginx',
  shell: 'Shell',
  xml: 'XML',
}

const BY_ENDING: readonly [string, FileLanguage][] = [
  ['.yml', 'yaml'],
  ['.yaml', 'yaml'],
  ['.json', 'json'],
  ['.jsonc', 'json'],
  ['.toml', 'toml'],
  ['.ini', 'properties'],
  ['.cfg', 'properties'],
  ['.cnf', 'properties'],
  ['.properties', 'properties'],
  ['.env', 'properties'],
  ['.sh', 'shell'],
  ['.bash', 'shell'],
  ['.xml', 'xml'],
]

/** A block of nginx's configuration: a name, perhaps arguments, and an opening brace. */
const NGINX_BLOCK = /^\s*(http|server|events|upstream|location|stream|map|geo)\b[^\n;=]*\{/m

/**
 * The syntax a file is coloured as, told by its name and, where the name leaves it open, its text; null for plain
 * text. A `.conf` is nginx's when it has one of nginx's blocks, and `key = value` lines otherwise.
 */
export function fileLanguage(path: string, text = ''): FileLanguage | null {
  const name = fileBaseName(path).toLowerCase()
  if (name === '.env' || name.startsWith('.env.')) return 'properties'
  for (const [ending, language] of BY_ENDING) if (name.endsWith(ending)) return language
  if (name.endsWith('.conf'))
    return name === 'nginx.conf' || NGINX_BLOCK.test(text.slice(0, 20_000)) ? 'nginx' : 'properties'
  return /^#!.*\b(ba|z|da)?sh\b/.test(text.slice(0, 200)) ? 'shell' : null
}

/**
 * What the Tab key indents a file's lines with: a tab when its indented lines start with one, else as many spaces as
 * its least indented line has (2 to 8), and two spaces for a file that indents nothing yet.
 */
export function indentOf(text: string): string {
  let spaces = 0
  for (const line of text.slice(0, 50_000).split('\n')) {
    if (line.startsWith('\t')) return '\t'
    const lead = line.length - line.trimStart().length
    // a line of spaces only says nothing, and neither does one aligned by a single space (a comment block's ` *`)
    if (lead < 2 || lead === line.length || line[0] !== ' ') continue
    if (spaces === 0 || lead < spaces) spaces = lead
  }
  return ' '.repeat(spaces >= 2 && spaces <= 8 ? spaces : 2)
}

/** Why the editor does not open what is at a path, in words. */
export function notEditableText(why: 'folder' | 'other' | 'too-large' | 'binary', size: number): string {
  if (why === 'too-large')
    return `This file is ${formatBytes(size)}. The editor opens text files of up to ${FILE_EDIT_MAX / 1024} KB.`
  if (why === 'binary') return 'This is not a text file.'
  return why === 'folder' ? 'This is a folder.' : 'This is not a regular file.'
}

/**
 * What to do when the server's copy of an open file is no longer the one its editor counts as saved:
 * - `none`: it is, nothing changed;
 * - `rebase`: the server holds the text in the editor (its own save, answered late): only what counts as saved moves;
 * - `reload`: the editor has no edits to lose, so it shows the new copy;
 * - `conflict`: it has, so the user decides.
 */
export function onServerCopy(o: {
  /** The SHA-256 the editor counts as saved, and the server's now. */
  base: string
  server: string
  /** The server's text is the editor's. */
  sameText: boolean
  /** The editor's text differs from what it counts as saved. */
  dirty: boolean
}): 'none' | 'rebase' | 'reload' | 'conflict' {
  if (o.server === o.base) return 'none'
  if (o.sameText) return 'rebase'
  return o.dirty ? 'conflict' : 'reload'
}

/** A syntax problem as the editor's status line says it: what the text does not read as, where, and why. */
export function syntaxProblemText(p: {
  kind: 'yaml' | 'json'
  line: number | null
  column: number | null
  message: string
}): string {
  const at = p.line === null ? '' : ` at line ${p.line}${p.column === null ? '' : `, column ${p.column}`}`
  return `Does not read as ${p.kind === 'yaml' ? 'YAML' : 'JSON'}${at}: ${p.message}`
}

/** A mount as the page's header names it: its path in the container, and what is particular about it. */
export function mountNote(m: MountLike): string {
  const notes = [m.from ? `the folder ${m.from}` : '', m.readOnly ? 'read-only' : ''].filter(Boolean)
  return notes.length ? ` (${notes.join(', ')})` : ''
}

// ── versions and unsaved edits ────────────────────────────────────────────────

/**
 * A version of a file's history as its list names it. A `found` one is what the file held before a save when that was
 * no version yet: the file as its image or app made it, or as a shell changed it since.
 */
export function versionLabel(v: Pick<FileVersion, 'kind' | 'actor'>): string {
  return v.kind === 'found' ? 'Written outside Space station' : `Saved by ${v.actor}`
}

/**
 * Whether the tree marks a row as holding unsaved edits: a file that has them, and a closed folder with such a file
 * somewhere in it, so that a mark is never out of sight. An open folder shows the marks of its files instead.
 */
export function rowEdited(
  edited: ReadonlySet<string>,
  row: { path: string; folder: boolean; expanded: boolean },
): boolean {
  if (!row.folder) return edited.has(row.path)
  if (row.expanded) return false
  for (const path of edited) if (path.startsWith(`${row.path}/`)) return true
  return false
}

/** How many of the files with unsaved edits the question names, before it counts the rest. */
const NAMED = 3

/** What a page asks before it is left with unsaved edits, by the paths of the files that have them. */
export function leaveQuestion(paths: readonly string[]): { title: string; text: string } {
  const names = paths.map(fileBaseName)
  if (names.length <= 1)
    return {
      title: `Discard your edits to ${names[0] ?? 'this file'}?`,
      text: 'They are not saved. Leaving the page throws them away.',
    }
  const rest = names.length - NAMED
  const listed = listNames(rest > 0 ? [...names.slice(0, NAMED), `${rest} more`] : names)
  return {
    title: `Discard your edits to ${names.length} files?`,
    text: `${listed} have edits that are not saved. Leaving the page throws them away.`,
  }
}
