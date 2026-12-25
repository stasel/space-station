/**
 * The Files page of a volume (`/volumes/<volume>/files`, the open file in `?file=`): its folders and files in a tree
 * (features/file-tree.tsx) and the file picked in an editor (features/file-editor.tsx), so a config file is edited
 * here rather than over SSH. The top names the services that mount the volume and where; the open file's bar gives
 * its path in each of their containers.
 *
 * Save writes the file and nothing else: restarting the services that read it is the user's to do, once every file
 * of a change is saved. Several files can hold unsaved edits at once: a file with edits keeps its editor (its text
 * and its undo history) while another is shown, the tree marks it, Discard takes its edits out again, and leaving the
 * page asks once for all of them.
 *
 * The editor's text is the user's until they save: a copy that changed on the server meanwhile is loaded only while
 * the editor holds no edits, and is otherwise announced, shown, and replaced only by a save, as its notice says
 * (lib/files.ts onServerCopy).
 */
import {
  diffLines,
  FILE_EDIT_MAX,
  fileBaseName,
  fileParent,
  filePathProblem,
  formatBytes,
  isInFilePath,
  joinLineEndings,
  type LineEnding,
  splitLineEndings,
} from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CatchBoundary,
  type ErrorComponentProps,
  getRouteApi,
  Link,
  useBlocker,
} from '@tanstack/react-router'
import { ArrowLeft, CircleAlert, History, Save, TriangleAlert, Undo2 } from 'lucide-react'
import {
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { toast } from 'sonner'
import {
  BlockedButton,
  Code,
  ConfirmDialog,
  CopyButton,
  InfoTip,
  LoadError,
  Loading,
} from '@/components/common'
import { PageHeader } from '@/components/page'
import { ServiceStatusBadge, TonePill } from '@/components/status'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import type { FileEditorHandle } from '@/features/file-editor'
import { FileHistoryDialog } from '@/features/file-history'
import { FileTree } from '@/features/file-tree'
import { DiffStat, TextDiffView } from '@/features/text-diff'
import { useIsMobile } from '@/hooks/use-mobile'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { isMissingChunk } from '@/lib/code-chunks'
import {
  containerPaths,
  fileLanguage,
  indentOf,
  LANGUAGE_NAME,
  leaveQuestion,
  mountNote,
  notEditableText,
  onServerCopy,
  renamedPath,
  syntaxProblemText,
} from '@/lib/files'
import { timeAgo } from '@/lib/format'
import { toastError } from '@/lib/toast-error'
import { errorCode, errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { cn, IS_MAC } from '@/lib/utils'

const route = getRouteApi('/app/volumes/$volume/files')

/** CodeMirror and the editor around it come in a chunk of their own, when the first file opens. */
const FileEditor = lazy(() => import('@/features/file-editor'))

type FileService = RouterOutputs['files']['services'][number]
type FileOpened = RouterOutputs['files']['read']
type SyntaxProblem = NonNullable<RouterOutputs['files']['check']>
/** A file the editor opens: with its text and the SHA-256 a save names. */
type TextFile = FileOpened & { text: NonNullable<FileOpened['text']>; sha256: string }

/** A copy of the file as the editor holds text: every line ending in a line feed, with how the file ends its lines. */
interface Copy {
  sha256: string
  text: string
  eol: LineEnding
  bom: boolean
}

const copyOf = (f: TextFile): Copy => {
  const { text, eol } = splitLineEndings(f.text.text)
  return { sha256: f.sha256, text, eol, bom: f.text.bom }
}

/** What the page asks of a file's editor. */
interface EditingHandle {
  /** The editor's text while it has unsaved edits; null without. */
  draft: () => string | null
  focus: () => void
}

/** Shows another file, or none. */
type Show = (path: string | null, opts?: { replace?: boolean }) => void

/** How long after the last keystroke the editor's text is checked for its syntax. */
const CHECK_AFTER_MS = 600

export function VolumeFilesPage() {
  const { volume } = route.useParams()
  // another volume's page starts over: its files, and the edits to them, are another volume's
  return <VolumeFiles key={volume} volume={volume} />
}

function VolumeFiles({ volume }: { volume: string }) {
  const search = route.useSearch()
  const navigate = route.useNavigate()
  const mobile = useIsMobile()
  const path = search.file && filePathProblem(search.file) === null ? search.file : null

  const services = useQuery(trpc.files.services.queryOptions({ volume }))

  /** The files with unsaved edits: each keeps its editor while another file is shown. */
  const [edited, setEdited] = useState<ReadonlySet<string>>(() => new Set())
  const editedNow = useRef(edited)
  useEffect(() => {
    editedNow.current = edited
  }, [edited])
  const onEdited = useCallback((file: string, dirty: boolean) => {
    setEdited((was) => {
      if (was.has(file) === dirty) return was
      const next = new Set(was)
      if (dirty) next.add(file)
      else next.delete(file)
      return next
    })
  }, [])
  /** The editors there are, by their file's path. */
  const editors = useRef(new Map<string, EditingHandle>())
  /** Unsaved text on its way to a file's new path, after a rename. */
  const carried = useRef(new Map<string, string>())
  /** The file whose editor takes the focus as it opens. */
  const focusOn = useRef<string | null>(null)
  const show = useCallback<Show>(
    (next, opts = {}) =>
      void navigate({ search: next ? { file: next } : {}, replace: opts.replace, resetScroll: false }),
    [navigate],
  )
  // The file shown and every file with edits, each in a pane of its own. By name, so that a file that gets edits or
  // loses them never moves another's pane: an editor moved in the page would lose the focus
  const panes = useMemo(() => [...new Set(path ? [...edited, path] : edited)].sort(), [edited, path])

  // leaving the page (another page, a closed tab) would throw the edits away; another file of the volume does not
  const leaving = useBlocker({
    shouldBlockFn: useCallback(
      ({ current, next }) => editedNow.current.size > 0 && next.pathname !== current.pathname,
      [],
    ),
    disabled: edited.size === 0,
    enableBeforeUnload: () => editedNow.current.size > 0,
    withResolver: true,
  })
  const question = useMemo(() => leaveQuestion([...edited].sort()), [edited])

  return (
    <>
      <PageHeader crumbs={[{ label: 'Volumes', to: '/volumes' }, { label: volume }, { label: 'Files' }]} />
      {/* fills the rest of the window (the layout's column is at least the window's height): the tree and the editor
          scroll, the page does not */}
      <div className="relative min-h-[28rem] flex-1">
        <div className="absolute inset-0 flex flex-col">
          <div className={cn('shrink-0 border-b px-4 py-3', path && 'max-md:sr-only')}>
            <div className="flex items-center gap-1">
              <h1 tabIndex={-1} className="break-all font-semibold text-lg tracking-tight outline-none">
                Files of {volume}
              </h1>
              <InfoTip
                label="About Files"
                text={`The volume's folder on the server, which the services that mount it read and write. Text files of up to ${FILE_EDIT_MAX / 1024} KB open in the editor, and a save keeps the version before it in the file's history. Most services read a config file only as they start.`}
              />
            </div>
            <Mounts services={services} />
          </div>
          <div className="flex min-h-0 flex-1">
            <FileTree
              className={cn('w-full shrink-0 md:w-72 md:border-r', path && 'max-md:hidden')}
              volume={volume}
              selected={path}
              edited={edited}
              onOpen={(next, opts) => {
                if (next === path) {
                  if (opts?.focus) editors.current.get(next)?.focus()
                  return
                }
                focusOn.current = opts?.focus ? next : null
                show(next)
              }}
              onRenamed={(from, to) => {
                // every open file in what was renamed goes by its new path, and its unsaved text goes with it
                const moved = (p: string) => renamedPath(p, from, to)
                for (const [p, editor] of editors.current) {
                  const draft = isInFilePath(p, from) ? editor.draft() : null
                  if (draft !== null) carried.current.set(moved(p), draft)
                }
                setEdited((was) => new Set([...was].map(moved)))
                if (path && isInFilePath(path, from)) show(moved(path), { replace: true })
              }}
              onRemoved={(gone) => {
                setEdited((was) => new Set([...was].filter((p) => !isInFilePath(p, gone))))
                if (path && isInFilePath(path, gone)) show(null, { replace: true })
              }}
            />
            {panes.map((p) => (
              <section
                key={p}
                aria-label={fileBaseName(p)}
                className={cn('min-w-0 flex-1 flex-col', p === path ? 'flex' : 'hidden')}
              >
                <OpenFile
                  volume={volume}
                  path={p}
                  active={p === path}
                  services={services.data}
                  wrap={mobile}
                  editors={editors}
                  carried={carried}
                  focusOn={focusOn}
                  show={show}
                  onEdited={onEdited}
                />
              </section>
            ))}
            {!path && (
              <section aria-label="No file open" className="hidden min-w-0 flex-1 md:flex">
                <p className="m-auto px-6 text-center text-muted-foreground text-sm">
                  Pick a file to open it here.
                </p>
              </section>
            )}
          </div>
        </div>
      </div>
      <ConfirmDialog
        open={leaving.status === 'blocked'}
        onOpenChange={(o) => !o && leaving.reset?.()}
        title={question.title}
        description={<p>{question.text}</p>}
        confirmLabel="Discard"
        onConfirm={() => leaving.proceed?.()}
      />
    </>
  )
}

/** The services that mount the volume, each with its status and where its container has the volume. */
function Mounts({ services }: { services: { data: readonly FileService[] | undefined; error: unknown } }) {
  if (!services.data)
    return services.error ? (
      <p className="mt-1 text-destructive text-sm">{errorMessage(services.error)}</p>
    ) : (
      <Skeleton className="mt-1.5 h-4 w-64" />
    )
  if (services.data.length === 0)
    return <p className="mt-1 text-muted-foreground text-sm">No service mounts this volume.</p>
  return (
    <ul aria-label="Mounted by" className="mt-1 flex flex-wrap gap-x-6 gap-y-1 text-sm">
      {services.data.map((s) => (
        <li key={s.serviceId} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <Link
            to="/projects/$projectSlug"
            params={{ projectSlug: s.projectSlug }}
            search={{ service: s.serviceSlug, tab: 'volumes' }}
            className="break-all font-medium underline-offset-4 hover:underline"
          >
            {s.label}
          </Link>
          <ServiceStatusBadge status={s.status} />
          {s.mounts.length > 0 && (
            <span className="flex flex-wrap items-center gap-x-1.5 text-muted-foreground">
              at
              {s.mounts.map((m) => (
                <span key={`${m.target}:${m.from}`}>
                  <Code className="break-all">{m.target}</Code>
                  {mountNote(m)}
                </span>
              ))}
            </span>
          )}
        </li>
      ))}
    </ul>
  )
}

interface OpenProps {
  volume: string
  path: string
  /** It is the file the page shows; the others are kept for their unsaved edits, out of sight. */
  active: boolean
  services: readonly FileService[] | undefined
  wrap: boolean
  editors: RefObject<Map<string, EditingHandle>>
  carried: RefObject<Map<string, string>>
  focusOn: RefObject<string | null>
  show: Show
  /** The file has unsaved edits, or has none any more. */
  onEdited: (path: string, dirty: boolean) => void
}

/** The pane of an open file: its editor, or why there is none. */
function OpenFile(props: OpenProps) {
  const { volume, path, active, show } = props
  const read = useQuery(trpc.files.read.queryOptions({ volume, path }))
  const opened = read.data
  // a link opens the file it leads to, and the address says which
  const real = opened && opened.path !== path ? opened.path : null
  useEffect(() => {
    if (real && active) show(real, { replace: true })
  }, [real, active, show])
  if (!opened || real) {
    if (!read.error || real) return <Loading className="h-full" />
    return (
      <div className="m-auto flex max-w-md flex-col items-start gap-3 px-6">
        {errorCode(read.error) === 'NOT_FOUND' ? (
          <>
            <p className="text-sm">
              <Code className="break-all">{path}</Code> is not in this volume.
            </p>
            <Button size="sm" variant="outline" onClick={() => show(null, { replace: true })}>
              Close
            </Button>
          </>
        ) : (
          <LoadError error={read.error} onRetry={() => void read.refetch()} retrying={read.isFetching} />
        )}
      </div>
    )
  }
  if (!opened.text || !opened.sha256 || opened.why)
    return (
      <>
        <FileBar path={path} onBack={() => show(null)} />
        <div className="m-auto grid max-w-md gap-1 px-6 text-center text-sm">
          <p className="text-balance">{notEditableText(opened.why ?? 'binary', opened.stat.size)}</p>
          <p className="text-muted-foreground">
            {/* the size of a file that is too large is in the sentence above */}
            {opened.why === 'too-large'
              ? `Changed ${timeAgo(opened.stat.modifiedAt)}`
              : `${formatBytes(opened.stat.size)} · changed ${timeAgo(opened.stat.modifiedAt)}`}
          </p>
        </div>
      </>
    )
  return (
    <Editing
      {...props}
      opened={opened as TextFile}
      gone={errorCode(read.error) === 'NOT_FOUND'}
      onRefetch={() => void read.refetch()}
    />
  )
}

/** The bar above the open file: its path, what is to know about it now, and its actions. */
function FileBar({
  path,
  onBack,
  marks,
  actions,
  children,
}: {
  path: string
  onBack: () => void
  marks?: ReactNode
  actions?: ReactNode
  children?: ReactNode
}) {
  const folder = fileParent(path)
  return (
    <div className="shrink-0 border-b px-3 py-1.5">
      <div className="flex min-h-7 items-center gap-2">
        <Button
          variant="ghost"
          size="icon-sm"
          className="-ml-1 md:hidden"
          aria-label="Back to the files"
          onClick={onBack}
        >
          <ArrowLeft />
        </Button>
        <p className="min-w-0 truncate font-mono text-sm" title={path}>
          {folder && <span className="text-muted-foreground">{folder}/</span>}
          {fileBaseName(path)}
        </p>
        {marks}
        {actions && <div className="ml-auto flex shrink-0 items-center gap-1.5">{actions}</div>}
      </div>
      {children}
    </div>
  )
}

/**
 * An open file in its editor. `base` is the copy the editor counts as saved, `theirs` a newer copy on the server that
 * came in while the editor held edits: the text is unsaved while it differs from the newest of the two, which is also
 * what a save replaces and what Discard goes back to.
 */
function Editing({
  volume,
  path,
  active,
  opened,
  gone,
  onRefetch,
  services,
  wrap,
  editors,
  carried,
  focusOn,
  show,
  onEdited,
}: OpenProps & { opened: TextFile; gone: boolean; onRefetch: () => void }) {
  const qc = useQueryClient()
  const name = fileBaseName(path)
  const editor = useRef<FileEditorHandle>(null)
  const [base, setBaseState] = useState(() => copyOf(opened))
  // after a rename, the unsaved text the file had under its earlier path
  const [text, setTextState] = useState(() => carried.current.get(path) ?? base.text)
  const [theirs, setTheirs] = useState<Copy | null>(null)
  // read by what answers later than a render (the server's next copy, the page): the state as it is by then
  const now = useRef({ base, text, seen: opened.sha256 })
  const setBase = useCallback((copy: Copy) => {
    now.current.base = copy
    setBaseState(copy)
  }, [])
  const setText = useCallback((next: string) => {
    now.current.text = next
    setTextState(next)
  }, [])
  const [autoFocus] = useState(() => focusOn.current === path)
  // the text carried here was for this opening of the file only
  useEffect(() => {
    carried.current.delete(path)
  }, [carried, path])
  // a file made just now is opened to be typed in; its editor may be there already, kept for its edits
  useEffect(() => {
    if (!active || focusOn.current !== path) return
    focusOn.current = null
    editor.current?.focus()
  }, [active, focusOn, path])

  const against = theirs ?? base
  const dirty = text !== against.text
  const dirtyNow = useRef(dirty)
  useEffect(() => {
    dirtyNow.current = dirty
    onEdited(path, dirty)
  }, [dirty, onEdited, path])
  // an editor that goes takes its edits with it
  useEffect(() => () => onEdited(path, false), [onEdited, path])
  useEffect(() => {
    const all = editors.current
    const handle: EditingHandle = {
      draft: () => (dirtyNow.current ? now.current.text : null),
      focus: () => editor.current?.focus(),
    }
    all.set(path, handle)
    return () => {
      if (all.get(path) === handle) all.delete(path)
    }
  }, [editors, path])

  // the server's copy changed (a save elsewhere, the app itself): see onServerCopy
  useEffect(() => {
    const n = now.current
    if (opened.sha256 === n.seen) return
    n.seen = opened.sha256
    const server = copyOf(opened)
    const action = onServerCopy({
      base: n.base.sha256,
      server: server.sha256,
      sameText: server.text === n.text,
      dirty: n.text !== n.base.text,
    })
    if (action === 'conflict') return setTheirs(server)
    setTheirs(null)
    if (action === 'none') return
    setBase(server)
    if (action === 'reload') {
      setText(server.text)
      editor.current?.setText(server.text)
    }
  }, [opened, setBase, setText])

  // the syntax and the indent are the opened file's: they do not flip while its text is typed
  const language = useMemo(() => fileLanguage(path, base.text), [path, base.text])
  const indent = useMemo(() => indentOf(base.text), [base.text])
  const inContainers = useMemo(() => containerPaths(services ?? [], path), [services, path])

  // What a parser of the file's kind trips over in the text (YAML and JSON): said in the status line, never in the
  // way of a save, since some apps read a dialect of their own. Checked once the typing pauses
  const { mutate: runCheck } = useMutation(trpc.files.check.mutationOptions())
  const [problem, setProblem] = useState<SyntaxProblem | null>(null)
  const checked = useRef(false)
  useEffect(() => {
    if (!active || !opened.syntax) return
    const timer = setTimeout(
      () => {
        checked.current = true
        runCheck({ path, text }, { onSuccess: setProblem, onError: () => setProblem(null) })
      },
      checked.current ? CHECK_AFTER_MS : 0,
    )
    return () => clearTimeout(timer)
  }, [active, opened.syntax, path, text, runCheck])

  const [historyOpen, setHistoryOpen] = useState(false)
  const [changeOpen, setChangeOpen] = useState(false)
  const save = useMutation(trpc.files.save.mutationOptions())
  const saveBlocked = gone ? `${name} is not there any more` : !dirty ? 'No changes to save' : null
  const doSave = () => {
    if (save.isPending) return
    if (saveBlocked !== null) {
      // only of edits that cannot be saved: Ctrl/Cmd+S on a file without any is no mistake to answer
      if (dirty) toast.info(saveBlocked)
      return
    }
    const sent = text
    const over = against
    save.mutate(
      { volume, path, text: joinLineEndings(sent, over.eol), bom: over.bom, expect: over.sha256 },
      {
        onSuccess: (saved) => {
          now.current.seen = saved.sha256
          setBase({ sha256: saved.sha256, text: sent, eol: over.eol, bom: over.bom })
          setTheirs(null)
          toast.success(`Saved ${name}`)
          void qc.invalidateQueries({ queryKey: trpc.files.pathKey() })
        },
        onError: (err) => {
          toastError(err)
          // the file is not what the editor counts as saved any more: the page loads it and says what changed
          if (errorCode(err) === 'CONFLICT' || errorCode(err) === 'NOT_FOUND') onRefetch()
        },
      },
    )
  }
  const saveNow = useRef(doSave)
  useEffect(() => {
    saveNow.current = doSave
  })
  // Ctrl/Cmd+S wherever the focus is on the page, and never the browser's own "save this page": the file shown
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 's' || !(IS_MAC ? e.metaKey : e.ctrlKey) || e.altKey || e.shiftKey) return
      e.preventDefault()
      // not over a dialog; one on its way out (still drawn while it fades) is not in the way any more
      if (!document.querySelector(':is([role="dialog"], [role="alertdialog"]):not([data-state="closed"])'))
        saveNow.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [active])
  /** Back to the file as it is on the server. One step of the undo history: Ctrl/Cmd+Z brings the edits back. */
  const discard = () => {
    setText(against.text)
    editor.current?.setText(against.text, { undoable: true })
    if (theirs) {
      setBase(theirs)
      setTheirs(null)
    }
  }

  const changeFocus = useReturnFocus()
  const theirDiff = useMemo(
    () => (changeOpen && theirs ? diffLines(base.text, theirs.text) : null),
    [changeOpen, theirs, base.text],
  )

  return (
    <>
      <FileBar
        path={path}
        onBack={() => show(null)}
        marks={dirty && <TonePill tone="warning">Unsaved</TonePill>}
        actions={
          <>
            <BlockedButton
              size="sm"
              variant="outline"
              blocked={opened.versions === 0 ? 'No versions yet: a save keeps the file as it was' : null}
              onClick={() => setHistoryOpen(true)}
            >
              <History />
              <span className="max-sm:sr-only">History</span>
              {opened.versions > 0 && (
                <span className="text-muted-foreground tabular-nums">{opened.versions}</span>
              )}
            </BlockedButton>
            {/* always there, so that no button takes another's place under the pointer as edits come and go */}
            <BlockedButton
              size="sm"
              variant="outline"
              blocked={dirty ? null : 'No edits to discard'}
              hint="Back to the saved text"
              onClick={discard}
            >
              <Undo2 />
              <span className="max-sm:sr-only">Discard</span>
            </BlockedButton>
            <BlockedButton size="sm" blocked={saveBlocked} hint={IS_MAC ? '⌘S' : 'Ctrl+S'} onClick={doSave}>
              {save.isPending ? <Spinner /> : <Save />}
              Save
            </BlockedButton>
          </>
        }
      >
        {inContainers.length > 0 && (
          <ul
            aria-label="Path in the containers"
            className="flex flex-wrap gap-x-5 text-muted-foreground text-xs"
          >
            {inContainers.map((c) => (
              <li key={`${c.label}:${c.path}`} className="flex min-w-0 items-center gap-1">
                <span className="shrink-0">In {c.label}</span>
                <span className="truncate font-mono text-foreground" title={c.path}>
                  {c.path}
                </span>
                <CopyButton value={c.path} label={`Copy the path in ${c.label}`} />
              </li>
            ))}
          </ul>
        )}
      </FileBar>

      {gone ? (
        <Alert variant="destructive" className="shrink-0 rounded-none border-x-0 border-t-0 px-4">
          <CircleAlert />
          <AlertTitle>
            {name} is not in this volume any more: its text below is all that is left of it.
          </AlertTitle>
        </Alert>
      ) : (
        theirs && (
          <Alert variant="warning" className="shrink-0 rounded-none border-x-0 border-t-0 px-4">
            <TriangleAlert />
            <AlertTitle>
              {name} changed on the server since you opened it. A save replaces that change.
            </AlertTitle>
            <AlertDescription>
              <div className="flex flex-wrap gap-2 pt-1">
                <Button size="sm" variant="outline" onClick={() => setChangeOpen(true)}>
                  Show the change
                </Button>
                <Button size="sm" variant="outline" onClick={discard}>
                  Load it
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )
      )}

      <div className="min-h-0 flex-1 bg-log">
        <CatchBoundary getResetKey={() => path} errorComponent={EditorError}>
          <Suspense fallback={<Loading className="h-full" />}>
            <FileEditor
              ref={editor}
              className="h-full"
              text={text}
              language={language}
              indent={indent}
              wrap={wrap}
              label={`Text of ${name}`}
              autoFocus={autoFocus}
              onChange={setText}
            />
          </Suspense>
        </CatchBoundary>
      </div>
      <p className="flex shrink-0 flex-wrap gap-x-4 border-t px-3 py-1 text-[11px] text-muted-foreground">
        <span>{formatBytes(opened.stat.size)}</span>
        <span>Changed {timeAgo(opened.stat.modifiedAt)}</span>
        <span>
          Owner {opened.stat.uid}:{opened.stat.gid}
        </span>
        <span>Mode {opened.stat.mode}</span>
        {against.eol === 'crlf' && (
          <span title="Its lines end in a carriage return and a line feed">CRLF</span>
        )}
        {/* it takes the room that is left, cut short where that is too little (the whole of it is its title): the
            line keeps its height, and the syntax's name its place at the end */}
        {problem && (
          <span
            className="flex min-w-48 flex-1 basis-0 items-center gap-1 text-warning"
            title={syntaxProblemText(problem)}
          >
            <TriangleAlert className="size-3 shrink-0" />
            <span className="truncate">{syntaxProblemText(problem)}</span>
          </span>
        )}
        {language && <span className="ml-auto shrink-0">{LANGUAGE_NAME[language]}</span>}
      </p>

      <FileHistoryDialog
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        volume={volume}
        path={path}
        name={name}
        current={against.text}
        currentSha256={against.sha256}
        buffer={text}
        onOpenVersion={(version) => editor.current?.setText(version, { undoable: true })}
      />
      <Dialog open={changeOpen && !!theirs} onOpenChange={setChangeOpen}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-3xl" {...changeFocus}>
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-x-3 gap-y-1">
              Changed on the server
              {theirDiff && <DiffStat diff={theirDiff} />}
            </DialogTitle>
            <DialogDescription>From the {name} you opened to the one on the server now.</DialogDescription>
          </DialogHeader>
          {theirDiff && (
            <TextDiffView
              diff={theirDiff}
              label={`What changed in ${name} on the server`}
              className="max-h-[60dvh]"
            />
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setChangeOpen(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

/** Only a reload helps (lib/code-chunks.ts), and it is the user's to press. */
function EditorError({ error }: ErrorComponentProps) {
  return (
    <div className="flex flex-col items-start gap-2 p-6 text-sm">
      <p className="font-medium">The editor could not be loaded</p>
      <p className="whitespace-pre-line text-muted-foreground">
        {isMissingChunk(error)
          ? 'Space station may have been updated since this page was opened'
          : errorMessage(error)}
      </p>
      <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
        Reload the page
      </Button>
    </div>
  )
}
