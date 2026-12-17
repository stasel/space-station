/**
 * The host folder field of a mount: a path on the server, with the server's folders suggested as you type
 * (hostFolders.list, which a short-lived helper container answers, so a Space station that runs in a container
 * suggests the server's folders, not its own). It suggests the sub-folders of the folder typed so far, and picking
 * one goes on to its own sub-folders. `useHostFolderCheck` says whether the folder is there: Docker creates a missing
 * one as root when the service starts.
 */
import { absPathProblem, cleanAbsPath, hasReferences } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { FolderOpen } from 'lucide-react'
import { useRef, useState } from 'react'
import type { AutocompleteOption } from '@/components/autocomplete-input'
import { ReferenceInput } from '@/features/variable-suggest'
import { useDebounced } from '@/hooks/use-debounced'
import {
  type FolderListing,
  folderLookup,
  folderSuggestions,
  noSuggestions,
  parentSays,
  pickFolder,
  tidyFolder,
} from '@/lib/host-folders'
import { errorMessage, trpc, UNBATCHED } from '@/lib/trpc'
import type { ReferenceSources } from '@/lib/variable-suggest'

/** How long the text must stay unchanged before its folder is looked up: each lookup starts a container. */
const LOOKUP_DEBOUNCE_MS = 250
/** The server keeps an answer for 5 s; the suggestions for as long, so that typing back and forth asks nothing again. */
const STALE_MS = 5_000
/**
 * The check under a row is kept longer: a folder of the server rarely comes or goes while the tab is open, and a
 * sheet with several host folders would otherwise start a helper for each of them every few seconds.
 */
const CHECK_STALE_MS = 60_000

/**
 * Not refetched when the window takes the focus again, as other queries are: each lookup starts a helper container,
 * and the suggestions ask again anyway when the field takes the focus with a listing that is stale.
 */
const listOptions = (path: string) => ({
  ...trpc.hostFolders.list.queryOptions({ path }, UNBATCHED),
  refetchOnWindowFocus: false,
})

export function HostFolderInput({
  id,
  value,
  onValueChange,
  invalid,
  describedBy,
  className,
  onFocusChange,
  references = null,
}: {
  id: string
  value: string
  onValueChange: (value: string) => void
  invalid?: boolean
  /** The ids of the lines under the row that describe the field. */
  describedBy?: string
  /** For the field's box, e.g. its place in a grid. */
  className?: string
  onFocusChange?: (focused: boolean) => void
  /** What a `${{…}}` reference in the path can name; null: none is suggested. */
  references?: ReferenceSources | null
}) {
  const [focused, setFocused] = useState(false)
  // the text when the field took the focus: leaving it tidies only what was typed or picked meanwhile
  const atFocus = useRef(value)
  // a path with references suggests no folders: a pick would replace what they resolve to
  const templated = hasReferences(value)
  const lookup = templated ? null : folderLookup(value)
  const parent = useDebounced(lookup?.parent ?? null, LOOKUP_DEBOUNCE_MS)
  const settled = parent !== null && parent === lookup?.parent
  // only while the field has the focus: suggestions are only shown then
  const listing = useQuery({
    ...listOptions(parent ?? '/'),
    enabled: focused && settled,
    staleTime: STALE_MS,
  })
  // an answer for the folder typed now, not for the one before the last `/` (the debounce lags behind)
  const current = lookup && listing.data?.path === lookup.parent ? listing.data : undefined
  const names = current?.state === 'folder' ? folderSuggestions(current.folders, lookup?.partial ?? '') : []
  const options: AutocompleteOption[] = names.map((name) => ({
    value: pickFolder(lookup?.parent ?? '/', name),
    content: (
      <>
        <FolderOpen className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        {/* a long name is cut: the title shows it whole */}
        <span title={name} className="min-w-0 truncate whitespace-pre font-mono text-sm">
          {name}
        </span>
      </>
    ),
  }))
  const looking = lookup !== null && (!settled || listing.isFetching) && !current
  const empty =
    !value || templated
      ? null
      : !lookup
        ? 'A host folder is an absolute path, starting with /'
        : looking
          ? 'Looking up folders…'
          : listing.error && !current
            ? `Cannot list the folders: ${errorMessage(listing.error)}`
            : noSuggestions(current, lookup.partial, options.length)
  return (
    <ReferenceInput
      id={id}
      className={className}
      references={references}
      value={value}
      // not trimmed while typing: a folder name may hold a space, typed before the rest of the name
      onValueChange={onValueChange}
      options={options}
      onPick={onValueChange}
      // a folder goes on to its own sub-folders
      continues={() => true}
      listLabel="Folders on the server"
      // wider than the field in the editor's narrow column, so most names show whole
      listClassName="min-w-64"
      empty={empty}
      loading={focused && looking}
      inputProps={{
        className: 'font-mono',
        placeholder: '/srv/media',
        'aria-label': 'Host folder',
        'aria-invalid': invalid,
        'aria-describedby': describedBy,
        onFocus: () => {
          atFocus.current = value
          setFocused(true)
          onFocusChange?.(true)
        },
        onBlur: () => {
          setFocused(false)
          onFocusChange?.(false)
          // a stored path that tidyFolder would change (`/srv/media/`) is left as it is when only tabbed through:
          // changing it would make an untouched sheet report unstaged changes
          if (value === atFocus.current) return
          const tidy = tidyFolder(value.trim())
          if (tidy !== value) onValueChange(tidy)
        },
      }}
    />
  )
}

/**
 * Whether the host folder `text` names is there, once the text has not changed for a moment: from a listing of the
 * folder itself when one is at hand (the suggestions list a folder typed with its `/`), else from its parent's listing
 * when that can tell (parentSays), else by looking the folder up, which also finds a link to a folder and a file.
 * Null for text that is no path, for `/`, and when the lookup failed.
 *
 * Until the answer for the text comes (the debounce, a lookup, the parent's listing the suggestions load, or a name
 * that is still the start of a suggestion while typing), the last answer stays: the line under the row would
 * otherwise go with each keystroke and come back once the lookup answers, moving what is below while a new folder's
 * name is typed. It answers the same whether the field has the focus or not, so focusing or leaving the field never
 * adds or drops the line: a line that came on leaving it would move what is below, Reset or Stage, between the press
 * and the release of a click on it. `typing` (the field has the focus) only holds back the lookup of a name that is
 * still the start of a suggestion, which the user is likely to pick or finish.
 */
export function useHostFolderCheck(text: string, typing: boolean): FolderListing | null {
  const path = absPathProblem(text) === null ? cleanAbsPath(text) : null
  const debounced = useDebounced(path, LOOKUP_DEBOUNCE_MS)
  const parentPath = (path && folderLookup(path)?.parent) ?? '/'
  // never fetched here: what the suggestions loaded, if anything
  const parent = useQuery({ ...listOptions(parentPath), enabled: false })
  const says = path ? parentSays(path, parent.data, typing) : 'wait'
  const own = useQuery({
    ...listOptions(debounced ?? '/'),
    enabled: says === 'look-up' && debounced !== null && debounced === path && path !== '/',
    staleTime: CHECK_STALE_MS,
  })
  const answer = ((): FolderListing | null | undefined => {
    if (!path || path === '/') return null
    if (own.data?.path === path) return own.data
    if (says === 'folder' || says === 'missing')
      return { path, state: says, folders: [], truncated: false, problem: null }
    // the lookup of this very path failed (after its retries): nothing more is coming
    if (says === 'look-up' && debounced === path && own.isError) return null
    return undefined
  })()
  // the last answer, kept while the next one is on its way; updated during render, so no frame goes without a line
  const [held, setHeld] = useState<FolderListing | null>(null)
  if (answer !== undefined && !sameAnswer(answer, held)) setHeld(answer)
  return answer === undefined ? held : answer
}

function sameAnswer(a: FolderListing | null, b: FolderListing | null): boolean {
  return a === b || (!!a && !!b && a.path === b.path && a.state === b.state && a.problem === b.problem)
}
