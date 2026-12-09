/**
 * What the host folder field asks the server and suggests: the folder whose sub-folders follow the typed text
 * (hostFolders.list, apps/server/src/docker/host-folders.ts), the suggestions among them, what a pick turns the text
 * into, and the line under the row. Which paths are looked up and how they are cleaned is packages/shared paths.ts,
 * which the server uses too: the field compares an answer's path to the one it asked for. Pure, so the unit tests
 * import it (no imports from the web app).
 */
import { absPathProblem, cleanAbsPath } from '@space-station/shared'
import type { CaptionLine } from './volume-picker.ts'

/**
 * The folder to list for the typed text and the start of the name typed after it: `/srv/me` lists `/srv` for names
 * starting with `me`; `/srv/` lists `/srv` for all of them; `/` lists `/`. Null for text the server would not look up
 * (empty, relative, with `..`, too long; absPathProblem): no call is made then.
 */
export function folderLookup(text: string): { parent: string; partial: string } | null {
  if (absPathProblem(text) !== null) return null
  const cut = text.lastIndexOf('/')
  return { parent: cleanAbsPath(text.slice(0, cut + 1)), partial: text.slice(cut + 1) }
}

/** At most this many suggestions are shown; typing more of the name narrows them. */
export const MAX_SUGGESTIONS = 100

/**
 * The sub-folders to suggest for the start of a name: those that start with it, the same case first, then those
 * that do in another case (a server's paths are case-sensitive, but a user may not remember the case). Hidden folders
 * (`.cache`) only once the name typed starts with a dot. The folder typed in full is suggested too: picking it goes
 * on to its own sub-folders.
 */
export function folderSuggestions(
  folders: readonly string[],
  partial: string,
  max = MAX_SUGGESTIONS,
): string[] {
  const shown = partial.startsWith('.') ? folders : folders.filter((f) => !f.startsWith('.'))
  const lower = partial.toLowerCase()
  const exact = shown.filter((f) => f.startsWith(partial))
  const otherCase = shown.filter((f) => !f.startsWith(partial) && f.toLowerCase().startsWith(lower))
  return [...exact, ...otherCase].slice(0, max)
}

/** The text after picking `name` among the sub-folders of `parent`: the folder with a `/`, so its own follow. */
export function pickFolder(parent: string, name: string): string {
  return parent === '/' ? `/${name}/` : `${parent}/${name}/`
}

/** The text once the field is left: `/srv/media/` → `/srv/media`, as Docker mounts it either way. `/` stays. */
export function tidyFolder(text: string): string {
  return text.length > 1 && text.endsWith('/') ? text.replace(/\/+$/, '') || '/' : text
}

/** The answer of hostFolders.list, as far as these helpers read it. */
export interface FolderListing {
  path: string
  state: 'folder' | 'missing' | 'not-a-folder' | 'denied' | 'unavailable'
  folders: readonly string[]
  truncated: boolean
  problem: string | null
}

/**
 * What the listing of a folder's parent says about it, so the folder need not be looked up on its own: `folder` when
 * the parent lists it, `missing` when the parent itself is missing. While the field has the focus (`typing`), `wait`
 * when the name is still the start of a suggestion (half typed, or about to be picked) or the parent's listing is not
 * in yet (the suggestions are loading it); otherwise `look-up`: a name the parent does not list may be a link to a
 * folder, a file, a folder past the first 500, or missing, which only its own lookup tells apart.
 */
export function parentSays(
  path: string,
  parent: FolderListing | undefined,
  typing: boolean,
): 'folder' | 'missing' | 'wait' | 'look-up' {
  const l = folderLookup(cleanAbsPath(path))
  if (!l || l.partial === '') return 'look-up'
  if (!parent || parent.path !== l.parent) return typing ? 'wait' : 'look-up'
  if (parent.state === 'missing') return 'missing'
  if (parent.state !== 'folder') return 'look-up'
  if (parent.folders.includes(l.partial)) return 'folder'
  return typing && folderSuggestions(parent.folders, l.partial).length > 0 ? 'wait' : 'look-up'
}

/** The line shown in place of suggestions: why there are none, in words. Null when there are some. */
export function noSuggestions(
  listing: FolderListing | undefined,
  partial: string,
  suggested: number,
): string | null {
  if (suggested > 0 || !listing) return null
  if (listing.state === 'missing') return `${listing.path} does not exist`
  if (listing.state !== 'folder') return listing.problem ?? `Cannot list ${listing.path}`
  const where = partial ? `starting with ${partial} ` : ''
  if (listing.truncated)
    return `No folder ${where}among the first ${listing.folders.length} in ${listing.path}`
  return `No folders ${where}in ${listing.path}`
}

/**
 * The line under a host folder row, from what is known of the folder (useHostFolderCheck): only what matters for the
 * mount. A missing folder is created by Docker, as root, when the service starts; a file is mounted as that one
 * file; a path Docker cannot mount says why. Nothing for a folder that is there, nor for one Space station may not
 * read (Docker mounts it all the same), nor while nothing is known.
 */
export function folderCaption(folder: FolderListing | null): CaptionLine[] {
  if (folder?.state === 'missing')
    return [{ text: 'Missing: Docker creates it when the service starts, owned by root', tone: 'warning' }]
  if (folder?.state === 'not-a-folder')
    return [{ text: 'A file, not a folder: the container sees this one file at its path', tone: 'muted' }]
  if (folder?.state === 'unavailable' && folder.problem) return [{ text: folder.problem, tone: 'warning' }]
  return []
}
