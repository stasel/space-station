/**
 * The folder tree of the Files page (pages/volume-files.tsx): a volume's folders and files, each folder listed when it
 * is first opened (files.list), with the file the page shows marked, and a dot on every file with unsaved edits (and
 * on a closed folder that holds one). One row is in the tab order; the arrow keys move over the rows and open and
 * close folders (lib/files.ts treeStep), Enter opens, F2 renames, Delete deletes. A right click, a long press, the
 * context-menu key or a row's "…" button opens the row's menu; on empty space, the volume's.
 *
 * New file, new folder, rename and delete ask in a dialog and go through files.* (the server's engine/file-saves.ts
 * audits them). The server tells every page of a change (`files` on the bus), which lists the open folders again.
 */
import {
  type FileEntry,
  fileAncestors,
  fileBaseName,
  fileNameProblem,
  fileParent,
  formatBytes,
  joinFilePath,
} from '@space-station/shared'
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ChevronRight,
  Copy,
  File,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Link2,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Code, ConfirmDialog, copyText, RowAction } from '@/components/common'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { useLetGoOnClose } from '@/hooks/use-let-go-on-close'
import { useMenuActions } from '@/hooks/use-menu-actions'
import { useOnOpen } from '@/hooks/use-on-open'
import { useReturnFocus } from '@/hooks/use-return-focus'
import {
  type FolderState,
  folderFor,
  rowEdited,
  type TreeKey,
  type TreeRow,
  treeRows,
  treeStep,
} from '@/lib/files'
import { plural } from '@/lib/format'
import { toastError } from '@/lib/toast-error'
import { errorCode, errorMessage, trpc } from '@/lib/trpc'
import { cn, IS_MAC } from '@/lib/utils'

type EntryRow = Extract<TreeRow, { kind: 'entry' }>

/** What a dialog of the tree asks about. */
type Ask =
  | { kind: 'file' | 'folder'; folder: string }
  | { kind: 'rename'; path: string; folder: boolean }
  | { kind: 'delete'; path: string; folder: boolean }

const TREE_KEYS: ReadonlySet<string> = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
])

function EntryIcon({ entry, expanded }: { entry: FileEntry; expanded: boolean }) {
  const className = 'size-4 shrink-0 text-muted-foreground'
  if (entry.kind === 'folder')
    return expanded ? <FolderOpen className={className} /> : <Folder className={className} />
  if (entry.kind === 'link') return <Link2 className={className} />
  return entry.kind === 'file' ? <FileText className={className} /> : <File className={className} />
}

/** Opens the tree's menu for a row, as a right click at `x`, `y` would. */
function openMenuAt(row: HTMLElement, x: number, y: number): void {
  row.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y }),
  )
}

export function FileTree({
  volume,
  selected,
  edited,
  onOpen,
  onRenamed,
  onRemoved,
  className,
}: {
  volume: string
  /** The path of the file the page shows; null for none. */
  selected: string | null
  /** The paths of the files with unsaved edits. */
  edited: ReadonlySet<string>
  /** Opens a file; `focus` when the editor should take the focus (a file just made). */
  onOpen: (path: string, opts?: { focus?: boolean }) => void
  /** A file or folder got another path: the page follows when it shows something in it. */
  onRenamed: (from: string, to: string) => void
  onRemoved: (path: string) => void
  className?: string
}) {
  const qc = useQueryClient()
  const tree = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set(selected ? fileAncestors(selected) : []),
  )
  // a link to a file, or a file the page moved to: the folders it is in open
  useEffect(() => {
    if (!selected) return
    const above = fileAncestors(selected)
    setOpen((was) => (above.every((a) => was.has(a)) ? was : new Set([...was, ...above])))
  }, [selected])

  // the folders in view: the volume's own, and each open folder whose folders above are open too
  const shown = useMemo(
    () => ['', ...[...open].filter((p) => fileAncestors(p).every((a) => open.has(a))).sort()],
    [open],
  )
  const lists = useQueries({
    queries: shown.map((path) => trpc.files.list.queryOptions({ volume, path })),
  })
  const folders = new Map<string, FolderState>()
  shown.forEach((path, i) => {
    const q = lists[i]
    folders.set(
      path,
      q?.data
        ? { status: 'ready', entries: q.data.entries, truncated: q.data.truncated, hidden: q.data.hidden }
        : q?.error
          ? { status: 'error', message: errorMessage(q.error) }
          : { status: 'loading' },
    )
  })
  const rows = treeRows(folders, open)
  const entries = rows.filter((r): r is EntryRow => r.kind === 'entry')
  const fetching = lists.some((q) => q.isFetching)

  // a folder that is gone (deleted or renamed, here or on the server) closes, so it is not asked for again
  const gone = shown.filter((path, i) => path !== '' && errorCode(lists[i]?.error) === 'NOT_FOUND').join('\n')
  useEffect(() => {
    if (!gone) return
    const paths = new Set(gone.split('\n'))
    setOpen((was) => new Set([...was].filter((p) => !paths.has(p))))
  }, [gone])

  /** The row in the tab order: the one the keys last moved to, else the page's file, else the first. */
  const [cursor, setCursor] = useState<string | null>(null)
  const has = (path: string | null) => path !== null && entries.some((r) => r.path === path)
  const tabbable = has(cursor) ? cursor : has(selected) ? selected : (entries[0]?.path ?? null)
  const rowAt = useCallback(
    (path: string) => tree.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`) ?? null,
    [],
  )
  /** A row to give the focus once it is listed: the file or folder just made or renamed. */
  const wanted = useRef<string | null>(null)
  useEffect(() => {
    const path = wanted.current
    if (path === null) return
    const row = rowAt(path)
    if (!row) return
    wanted.current = null
    setCursor(path)
    // only from the tree or from nowhere: the editor keeps the focus it took for a new file
    const active = document.activeElement
    if (!active || active === document.body || tree.current?.contains(active)) row.focus()
  })

  const toggle = (path: string) =>
    setOpen((was) => {
      const next = new Set(was)
      if (!next.delete(path)) next.add(path)
      return next
    })
  const activate = (row: EntryRow) => {
    setCursor(row.path)
    if (row.entry.kind === 'folder') toggle(row.path)
    else onOpen(row.path)
  }

  // ── the menu and the dialogs ───────────────────────────────────────────────
  /** The row the menu is for; null for the volume's own (empty space). */
  const [menu, setMenu] = useState<EntryRow | null>(null)
  const { later, contentProps } = useMenuActions(() => (menu ? rowAt(menu.path) : null) ?? tree.current)
  const [ask, setAsk] = useState<Ask | null>(null)
  const [asking, setAsking] = useState(false)
  /** Where the focus goes once a deleted row is gone. */
  const afterDelete = useRef<string | null>(null)
  const start = (next: Ask) => {
    setAsk(next)
    setAsking(true)
  }
  const refresh = () => void qc.invalidateQueries({ queryKey: trpc.files.list.queryKey() })
  const inUse = folderFor(rows, cursor ?? selected)

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>, row: EntryRow) => {
    if (e.target !== e.currentTarget) return
    const plain = !e.altKey && !e.ctrlKey && !e.metaKey
    if (plain && TREE_KEYS.has(e.key)) {
      e.preventDefault()
      const step = treeStep(rows, row.path, e.key as TreeKey)
      if (!step) return
      if ('toggle' in step) return toggle(step.toggle)
      setCursor(step.focus)
      rowAt(step.focus)?.focus()
    } else if (plain && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault()
      activate(row)
    } else if (plain && e.key === 'F2') {
      e.preventDefault()
      start({ kind: 'rename', path: row.path, folder: row.entry.kind === 'folder' })
    } else if (e.key === 'Delete' || (IS_MAC && e.metaKey && e.key === 'Backspace')) {
      e.preventDefault()
      start({ kind: 'delete', path: row.path, folder: row.entry.kind === 'folder' })
    } else if (plain && (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey))) {
      // browsers fire no contextmenu event for these keys on every system (hooks/use-menu-actions.ts)
      e.preventDefault()
      const box = e.currentTarget.getBoundingClientRect()
      openMenuAt(e.currentTarget, box.left + 24, box.top + 16)
    }
  }

  return (
    <div className={cn('flex min-h-0 flex-col', className)}>
      <div className="flex h-10 shrink-0 items-center gap-0.5 border-b pr-1.5 pl-3">
        <h2 className="mr-auto font-medium text-muted-foreground text-xs uppercase tracking-wide">Files</h2>
        <RowAction
          label={inUse ? `New file in ${inUse}` : 'New file'}
          blocked={null}
          onClick={() => start({ kind: 'file', folder: inUse })}
        >
          <FilePlus />
        </RowAction>
        <RowAction
          label={inUse ? `New folder in ${inUse}` : 'New folder'}
          blocked={null}
          onClick={() => start({ kind: 'folder', folder: inUse })}
        >
          <FolderPlus />
        </RowAction>
        <RowAction label="Refresh" blocked={null} onClick={refresh}>
          {fetching ? <Spinner /> : <RefreshCw />}
        </RowAction>
      </div>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            ref={tree}
            role="tree"
            aria-label={`Files of ${volume}`}
            // it can take the focus when no row is left to give it to
            tabIndex={-1}
            className="min-h-0 flex-1 overflow-y-auto py-1 outline-none"
            onContextMenu={(e) => {
              const path =
                e.target instanceof Element
                  ? e.target.closest<HTMLElement>('[data-path]')?.dataset.path
                  : null
              const row = entries.find((r) => r.path === path) ?? null
              setMenu(row)
              if (row) setCursor(row.path)
            }}
          >
            {rows.map((row) =>
              row.kind === 'entry' ? (
                <Row
                  key={row.path}
                  row={row}
                  selected={row.path === selected}
                  edited={rowEdited(edited, {
                    path: row.path,
                    folder: row.entry.kind === 'folder',
                    expanded: row.expanded,
                  })}
                  tabbable={row.path === tabbable}
                  onActivate={() => activate(row)}
                  onKeyDown={(e) => onKeyDown(e, row)}
                />
              ) : (
                <Note key={`note:${row.path}:${row.text}`} row={row} onRetry={refresh} retrying={fetching} />
              ),
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent
          className="w-56"
          aria-label={menu ? `${menu.entry.name} actions` : `${volume} actions`}
          {...contentProps}
        >
          {(!menu || menu.entry.kind === 'folder') && (
            <>
              <ContextMenuItem
                onSelect={() => later(() => start({ kind: 'file', folder: menu?.path ?? '' }))}
              >
                <FilePlus />
                New file
              </ContextMenuItem>
              <ContextMenuItem
                onSelect={() => later(() => start({ kind: 'folder', folder: menu?.path ?? '' }))}
              >
                <FolderPlus />
                New folder
              </ContextMenuItem>
            </>
          )}
          {menu ? (
            <>
              {menu.entry.kind === 'folder' && <ContextMenuSeparator />}
              <ContextMenuItem
                onSelect={() =>
                  later(() =>
                    start({ kind: 'rename', path: menu.path, folder: menu.entry.kind === 'folder' }),
                  )
                }
              >
                <Pencil />
                Rename
              </ContextMenuItem>
              {/* a copy to the clipboard is allowed only in the click itself */}
              <ContextMenuItem onSelect={() => void copyText(menu.path, 'Path copied')}>
                <Copy />
                Copy path
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem
                variant="destructive"
                onSelect={() =>
                  later(() =>
                    start({ kind: 'delete', path: menu.path, folder: menu.entry.kind === 'folder' }),
                  )
                }
              >
                <Trash2 />
                Delete
              </ContextMenuItem>
            </>
          ) : (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={refresh}>
                <RefreshCw />
                Refresh
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>

      <NameDialog
        volume={volume}
        ask={ask && ask.kind !== 'delete' ? ask : null}
        open={asking && ask !== null && ask.kind !== 'delete'}
        onOpenChange={setAsking}
        taken={(folder) => {
          const f = folders.get(folder)
          return f?.status === 'ready' ? new Set(f.entries.map((e) => e.name)) : new Set()
        }}
        onDone={(done) => {
          if (done.kind === 'rename') {
            setOpen(
              (was) =>
                new Set(
                  [...was].map((p) =>
                    p === done.from || p.startsWith(`${done.from}/`)
                      ? `${done.to}${p.slice(done.from.length)}`
                      : p,
                  ),
                ),
            )
            wanted.current = done.to
            onRenamed(done.from, done.to)
            return
          }
          // the folder it went into opens, and a new folder too, ready for its first file
          setOpen(
            (was) =>
              new Set([...was, ...fileAncestors(done.path), ...(done.kind === 'folder' ? [done.path] : [])]),
          )
          wanted.current = done.path
          if (done.kind === 'file') onOpen(done.path, { focus: true })
        }}
      />
      <DeleteDialog
        volume={volume}
        ask={ask?.kind === 'delete' ? ask : null}
        open={asking && ask?.kind === 'delete'}
        onOpenChange={setAsking}
        focusFallback={() =>
          (afterDelete.current === null ? null : rowAt(afterDelete.current)) ?? tree.current
        }
        onDone={(path) => {
          // the row is gone once the folder is listed again: the one that takes its place, else the last one
          const at = entries.findIndex((r) => r.path === path)
          const left = entries.filter((r) => !isIn(r.path, path))
          afterDelete.current = (left[at] ?? left.at(-1))?.path ?? null
          setOpen((was) => new Set([...was].filter((p) => !isIn(p, path))))
          onRemoved(path)
        }}
      />
    </div>
  )
}

const isIn = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`)

function Row({
  row,
  selected,
  edited,
  tabbable,
  onActivate,
  onKeyDown,
}: {
  row: EntryRow
  selected: boolean
  /** It has unsaved edits, or is a closed folder that holds a file with some. */
  edited: boolean
  tabbable: boolean
  onActivate: () => void
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void
}) {
  const { entry } = row
  const folder = entry.kind === 'folder'
  return (
    <div
      role="treeitem"
      aria-level={row.depth + 1}
      aria-expanded={folder ? row.expanded : undefined}
      aria-selected={selected}
      tabIndex={tabbable ? 0 : -1}
      data-path={row.path}
      className={cn(
        'group/row relative flex h-7 cursor-pointer select-none items-center gap-1.5 pr-1.5 text-sm outline-none',
        'hover:bg-accent/60 focus-visible:bg-accent focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset',
        selected && 'bg-accent text-accent-foreground',
      )}
      style={{ paddingLeft: `${0.5 + row.depth * 0.875}rem` }}
      onClick={onActivate}
      onKeyDown={onKeyDown}
    >
      <ChevronRight
        className={cn(
          'size-3.5 shrink-0 text-muted-foreground transition-transform',
          row.expanded && 'rotate-90',
          !folder && 'invisible',
        )}
      />
      <EntryIcon entry={entry} expanded={row.expanded} />
      <span className="min-w-0 truncate">{entry.name}</span>
      {edited && (
        <>
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
          <span className="sr-only">{folder ? 'unsaved edits inside' : 'unsaved edits'}</span>
        </>
      )}
      <span className="flex-1" />
      {entry.kind === 'file' && (
        <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums group-hover/row:hidden group-focus-within/row:hidden [@media(hover:none)]:hidden">
          {formatBytes(entry.size)}
        </span>
      )}
      {/* the mouse's and the finger's way to the row's menu; the keyboard has the context-menu key, F2 and Delete */}
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        tabIndex={-1}
        aria-label={`Actions for ${entry.name}`}
        className="hidden shrink-0 text-muted-foreground group-hover/row:inline-flex group-focus-within/row:inline-flex [@media(hover:none)]:inline-flex"
        onClick={(e) => {
          e.stopPropagation()
          const box = e.currentTarget.getBoundingClientRect()
          const item = e.currentTarget.closest<HTMLElement>('[role="treeitem"]')
          if (item) openMenuAt(item, box.left, box.bottom + 4)
        }}
      >
        <MoreHorizontal />
      </Button>
    </div>
  )
}

function Note({
  row,
  onRetry,
  retrying,
}: {
  row: Extract<TreeRow, { kind: 'note' }>
  onRetry: () => void
  retrying: boolean
}) {
  return (
    <div
      className={cn(
        'flex min-h-7 items-center gap-2 py-1 pr-3 text-xs',
        row.tone === 'danger' ? 'text-destructive' : 'text-muted-foreground',
      )}
      style={{ paddingLeft: `${1.875 + row.depth * 0.875}rem` }}
    >
      <span className="min-w-0 whitespace-pre-line">{row.text}</span>
      {row.retry && (
        <Button size="xs" variant="outline" className="shrink-0" disabled={retrying} onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  )
}

type NameAsk = Exclude<Ask, { kind: 'delete' }>
type NameDone = { kind: 'file' | 'folder'; path: string } | { kind: 'rename'; from: string; to: string }

/** Where something goes, for a dialog's description. */
function Where({ folder }: { folder: string }): ReactNode {
  return folder ? (
    <>
      In <Code className="break-all">{folder}</Code>
    </>
  ) : (
    'At the top of the volume'
  )
}

/** Asks for the name of a new file or folder, or the new name of one that is there. */
function NameDialog({
  volume,
  ask,
  open,
  onOpenChange,
  taken,
  onDone,
}: {
  volume: string
  /** The last thing asked: kept while the dialog closes. */
  ask: NameAsk | null
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The names a folder is known to hold, as far as it is listed. */
  taken: (folder: string) => ReadonlySet<string>
  onDone: (done: NameDone) => void
}) {
  const id = useId()
  const qc = useQueryClient()
  const returnFocus = useReturnFocus()
  const field = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [typed, setTyped] = useState(false)
  const renaming = ask?.kind === 'rename'
  const folder = !ask ? '' : ask.kind === 'rename' ? fileParent(ask.path) : ask.folder
  const was = ask?.kind === 'rename' ? fileBaseName(ask.path) : ''
  const settled = () => void qc.invalidateQueries({ queryKey: trpc.files.pathKey() })
  const createFile = useMutation(trpc.files.createFile.mutationOptions({ onSettled: settled }))
  const createFolder = useMutation(trpc.files.createFolder.mutationOptions({ onSettled: settled }))
  const rename = useMutation(trpc.files.rename.mutationOptions({ onSettled: settled }))
  const run = !ask
    ? createFile
    : ask.kind === 'rename'
      ? rename
      : ask.kind === 'file'
        ? createFile
        : createFolder
  useLetGoOnClose(open, run)
  const { reset: forgetFile } = createFile
  const { reset: forgetFolder } = createFolder
  const { reset: forgetRename } = rename
  useOnOpen(
    open,
    useCallback(() => {
      setName(was)
      setTyped(false)
      forgetFile()
      forgetFolder()
      forgetRename()
      // a file's name is selected up to its ending, which a rename mostly keeps
      requestAnimationFrame(() => {
        const dot = was.lastIndexOf('.')
        field.current?.setSelectionRange(0, dot > 0 ? dot : was.length)
      })
    }, [was, forgetFile, forgetFolder, forgetRename]),
  )
  const problem =
    fileNameProblem(name) ??
    (renaming && name === was
      ? 'That is its name already'
      : taken(folder).has(name)
        ? `${name} exists already`
        : null)
  const refused = run.error ? errorMessage(run.error) : null
  const shownProblem = typed ? (problem ?? refused) : refused
  const submit = () => {
    if (!ask || problem || run.isPending) return
    const path = joinFilePath(folder, name)
    if (ask.kind === 'rename')
      rename.mutate(
        { volume, from: ask.path, to: path },
        {
          onSuccess: () => {
            onOpenChange(false)
            onDone({ kind: 'rename', from: ask.path, to: path })
          },
        },
      )
    else
      (ask.kind === 'file' ? createFile : createFolder).mutate(
        { volume, path },
        {
          onSuccess: () => {
            onOpenChange(false)
            onDone({ kind: ask.kind, path })
          },
        },
      )
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" {...returnFocus}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {renaming ? `Rename ${was}` : ask?.kind === 'folder' ? 'New folder' : 'New file'}
            </DialogTitle>
            <DialogDescription>
              <Where folder={folder} />
            </DialogDescription>
          </DialogHeader>
          <Field className="py-5" data-invalid={!!shownProblem}>
            <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
            <Input
              ref={field}
              id={`${id}-name`}
              autoFocus
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              className="font-mono"
              aria-invalid={!!shownProblem}
              aria-describedby={shownProblem ? `${id}-problem` : undefined}
              value={name}
              onChange={(e) => {
                setName(e.target.value)
                setTyped(true)
                if (run.error) run.reset()
              }}
            />
            {shownProblem && <FieldError id={`${id}-problem`}>{shownProblem}</FieldError>}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!!problem || run.isPending}>
              {run.isPending && <Spinner />}
              {renaming ? 'Rename' : 'Create'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** Asks before a file or a folder is deleted, and says how much a folder holds. */
function DeleteDialog({
  volume,
  ask,
  open,
  onOpenChange,
  focusFallback,
  onDone,
}: {
  volume: string
  ask: Extract<Ask, { kind: 'delete' }> | null
  open: boolean
  onOpenChange: (open: boolean) => void
  focusFallback: () => HTMLElement | null
  onDone: (path: string) => void
}) {
  const qc = useQueryClient()
  const path = ask?.path ?? ''
  const count = useQuery({
    ...trpc.files.count.queryOptions({ volume, path }),
    enabled: open && !!ask?.folder,
    staleTime: 0,
  })
  const remove = useMutation(
    trpc.files.remove.mutationOptions({
      onSettled: () => void qc.invalidateQueries({ queryKey: trpc.files.pathKey() }),
      onError: toastError,
    }),
  )
  useLetGoOnClose(open, remove)
  const name = fileBaseName(path)
  const holds = count.data
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Delete ${name}?`}
      description={
        ask?.folder ? (
          <p>
            {count.error
              ? 'The folder is deleted with everything in it.'
              : !holds
                ? 'Counting what the folder holds…'
                : holds.entries === 0
                  ? 'The folder is empty.'
                  : `The folder is deleted with everything in it: ${holds.more ? 'more than ' : ''}${plural(holds.entries, 'file or folder', 'files and folders')}.`}{' '}
            This cannot be undone.
          </p>
        ) : (
          <p>The file and its history are deleted. This cannot be undone.</p>
        )
      }
      confirmLabel="Delete"
      pending={remove.isPending}
      confirmDisabled={!!ask?.folder && count.isPending}
      focusFallback={focusFallback}
      onConfirm={() =>
        remove.mutate(
          { volume, path },
          {
            onSuccess: () => {
              onOpenChange(false)
              onDone(path)
            },
          },
        )
      }
    />
  )
}
