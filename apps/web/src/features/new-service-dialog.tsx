import {
  type GithubSource,
  groupExposedPorts,
  hasReferences,
  type IconColor,
  IMAGE_TAG_RE,
  imageRefSchema,
  imageTemplateSchema,
  likeliestHttpPort,
  MAX_PORTS,
  MAX_ROUTES,
  type Mount,
  shortSha,
  slugify,
  splitImageRef,
  uniqueVolumeName,
} from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Box,
  CircleCheck,
  Container,
  Download,
  GitBranch,
  Search,
  Star,
  TriangleAlert,
  X,
} from 'lucide-react'
import { Progress as ProgressPrimitive } from 'radix-ui'
import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { toast } from 'sonner'
import { Combobox, type ComboItem } from '@/components/combobox'
import { BlockedButton, InfoTip, LabelInfo } from '@/components/common'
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
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ExposedPorts } from '@/features/exposed-ports'
import { emptyGithubSource, GithubSourceFields, githubSourceValid } from '@/features/github-source'
import { HttpAddresses, type HttpAddressesHandle } from '@/features/http-addresses'
import { IconPicker } from '@/features/icon-picker'
import { MountsEditor, mountsValid } from '@/features/mounts-editor'
import { PortForwarding, type PortForwardingHandle } from '@/features/port-forwarding'
import { ResolvedLine, useResolvedTexts } from '@/features/reference-text'
import { type FieldReferences, ReferenceInput, useDraftFieldReferences } from '@/features/variable-suggest'
import { DraftVariablesEditor } from '@/features/variables'
import { useDebounced } from '@/hooks/use-debounced'
import { useForgetOnEdit } from '@/hooks/use-forget-on-edit'
import { useLetGoOnClose } from '@/hooks/use-let-go-on-close'
import { useReturnFocus } from '@/hooks/use-return-focus'
import {
  draftVariablesToCreate,
  emptyVariablesDraft,
  rawProblem,
  type VariablesDraft,
} from '@/lib/draft-variables'
import { compactCount, plural, timeAgo } from '@/lib/format'
import { GithubIcon, guessIcon } from '@/lib/icons'
import { type MountRow, mountRowsFor, serviceSlugProblem } from '@/lib/new-service'
import {
  type DraftMapping,
  type DraftRoute,
  draftPorts,
  mappingsValid,
  newMapping,
  routesValid,
  stagedMappings,
  stagedRoutes,
} from '@/lib/port-drafts'
import { type PullLayerState, pullAnnouncement, pullProgress, pullStatusText } from '@/lib/pull-progress'
import type { ResolvedTextView } from '@/lib/resolved-references'
import { errorMessage, type RouterOutputs, signedOut, trpc, trpcClient, UNBATCHED } from '@/lib/trpc'
import { cn } from '@/lib/utils'

/** A message of the images.pull subscription (RouterOutputs has the stream of them). */
type PullUpdate = RouterOutputs['images']['pull'] extends AsyncIterable<infer U> ? U : never
type Pulled = Extract<PullUpdate, { type: 'done' }>
type Inspected = Pulled['image']
type Exposed = ReturnType<typeof groupExposedPorts>

/** e.g. "8 ports + 2 ranges" */
function portSummary(e: Exposed): string {
  if (e.ranges.length === 0) return plural(e.ports.length, 'port')
  if (e.ports.length === 0) return plural(e.ranges.length, 'port range')
  return `${plural(e.ports.length, 'port')} + ${plural(e.ranges.length, 'range')}`
}

/** The image with another tag; a digest goes with the old tag. */
function withTag(image: string, tag: string): string {
  return `${splitImageRef(image.trim()).repository}:${tag}`
}

/** One page of Docker Hub tags; the picker asks for them when it opens (or when a search result is chosen). */
const tagsQuery = (image: string) => ({
  ...trpc.images.tags.queryOptions({ image }, UNBATCHED),
  staleTime: 5 * 60_000,
})

/**
 * The image of a new service: a combobox that suggests Docker Hub repositories while typing, and a tag picker
 * with the newest tags of the repository. Both only help: typing image:tag by hand always works. The suggestions
 * are a popover in a portal, so the scrolling dialog body cannot clip them, and as the topmost layer they take the
 * first Escape (the dialog closes on the next one). A name with `${{…}}` references (`nginx:${{global.NGINX_TAG}}`)
 * has them completed instead, and what it resolves to under it: neither Docker Hub nor the tags are asked about it.
 */
function ImageField({
  value,
  onChange,
  autoFocus,
  pulling,
  invalid,
  references,
  view,
}: {
  value: string
  onChange: (image: string) => void
  autoFocus: boolean
  /** A pull of the image runs: the text stays as it is (read-only, so a focused field keeps the focus). */
  pulling: boolean
  /** The text is no image reference Docker could pull (imageTemplateSchema): said at the field, and never sent. */
  invalid: boolean
  references: FieldReferences
  /** What the text resolves to, when it has references. */
  view: ResolvedTextView | undefined
}) {
  const qc = useQueryClient()
  const [listOpen, setListOpen] = useState(false)
  const [tagsOpen, setTagsOpen] = useState(false)
  const templated = hasReferences(value)
  const term = useDebounced(value.trim(), 300)
  const search = useQuery({
    ...trpc.images.search.queryOptions({ term }),
    enabled:
      listOpen && term.length >= 2 && !term.includes(':') && !term.includes('.') && !hasReferences(term),
    staleTime: 60_000,
  })
  const results = search.data ?? []
  const { repository, tag, digest } = splitImageRef(value.trim())
  const tags = useQuery({ ...tagsQuery(repository), enabled: tagsOpen && repository !== '' })
  const tagItems = useMemo<ComboItem[]>(
    () =>
      (tags.data?.tags ?? []).map((t) => ({
        value: t.name,
        label: (
          <span className="flex w-full min-w-0 items-center gap-3">
            <span className="truncate font-mono text-[13px]">{t.name}</span>
            {t.updatedAt && (
              <span className="ml-auto shrink-0 text-muted-foreground text-xs">
                <span className="sr-only">, pushed </span>
                {timeAgo(t.updatedAt)}
              </span>
            )}
          </span>
        ),
      })),
    [tags.data],
  )
  const options = results.map((r) => ({
    value: r.name,
    content: (
      <>
        <Search className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 font-mono text-sm">
            {r.name}
            {r.official && (
              <>
                <CircleCheck className="size-3.5 text-sky-400" />
                <span className="sr-only">, official image</span>
              </>
            )}
          </span>
          {r.description && (
            <span className="block truncate text-muted-foreground text-xs">{r.description}</span>
          )}
        </span>
        {/* pulls say how much an image is used; stars only when the daemon's search answered, which has none. The
            icon centred on the digits (one line box of the text's size), right next to them */}
        {r.pulls != null ? (
          <span className="mt-0.5 flex h-4 shrink-0 items-center gap-1 text-muted-foreground text-xs tabular-nums leading-none">
            <Download className="size-3 shrink-0" />
            {compactCount(r.pulls)}
            <span className="sr-only"> pulls</span>
          </span>
        ) : (
          <span className="mt-0.5 flex h-4 shrink-0 items-center gap-1 text-muted-foreground text-xs tabular-nums leading-none">
            <Star className="size-3 shrink-0" />
            {r.stars >= 1000 ? `${Math.round(r.stars / 100) / 10}k` : r.stars}
            <span className="sr-only"> stars</span>
          </span>
        )}
      </>
    ),
  }))

  return (
    <div className="space-y-2">
      <div className="flex items-start gap-3">
        <Field className="min-w-0 flex-1" data-invalid={invalid}>
          <FieldLabel htmlFor="ns-image">Docker image</FieldLabel>
          <ReferenceInput
            id="ns-image"
            references={references.sources}
            value={value}
            onValueChange={onChange}
            options={templated ? [] : options}
            onPick={(name) => {
              onChange(name)
              void qc.prefetchQuery(tagsQuery(name))
            }}
            listLabel="Docker Hub images"
            // results that arrive after the tag picker opened stay hidden behind it
            enabled={!tagsOpen && !pulling}
            onOpenChange={setListOpen}
            loading={search.isFetching}
            startAddon={<Container />}
            inputProps={{
              'aria-describedby': [
                invalid && 'ns-image-problem',
                templated && 'ns-image-resolved',
                'ns-image-hint',
              ]
                .filter(Boolean)
                .join(' '),
              'aria-invalid': invalid,
              autoFocus,
              readOnly: pulling,
              className: 'font-mono',
              placeholder: 'postgres:17, ghcr.io/owner/app:1.0',
            }}
          />
          {invalid && (
            <FieldError id="ns-image-problem">
              Not a valid image reference: write it like postgres:17 or ghcr.io/owner/app:1.0, without spaces.
            </FieldError>
          )}
          {view && <ResolvedLine id="ns-image-resolved" text={value} view={view} />}
        </Field>
        <Field className="w-44 shrink-0">
          <FieldLabel htmlFor="ns-tag">Tag</FieldLabel>
          <Combobox
            id="ns-tag"
            value={tag ?? ''}
            display={<span className="font-mono text-[13px]">{tag}</span>}
            placeholder={digest ? 'digest' : 'latest'}
            searchPlaceholder="Search, or type a tag"
            items={tagItems}
            onChange={(t) => onChange(withTag(value, t))}
            custom={(t) => (IMAGE_TAG_RE.test(t) ? t : null)}
            onOpenChange={setTagsOpen}
            loading={tags.isFetching}
            empty={tags.error ? errorMessage(tags.error) : 'No tag matches'}
            disabled={repository === '' || pulling || templated}
          />
        </Field>
        {/* after the Tag field, not beside the image's label: the next Tab from the tabs goes to the image field
            first. Level with the inputs (under the labels' line and the field's gap). */}
        <div className="mt-[1.7rem] flex h-8 shrink-0 items-center">
          <InfoTip
            label="About Docker images"
            text="Space station pulls without signing in, so Docker Hub's low limit for anonymous pulls applies. Without a tag, `latest` is used; pin a version tag to choose when to upgrade."
          />
        </div>
      </div>
      {/* the image field's description, for screen readers; the info button shows it on demand */}
      <span id="ns-image-hint" className="sr-only">
        {/* Space station sends no registry credentials (neither do deploys), so every pull is an anonymous one.
            Only Docker Hub's limit is named: other registries set their own, or none, for public images */}
        Continue pulls the image. Space station pulls without signing in, so pulls from Docker Hub fall under
        its limit for anonymous pulls, which is low. Without a tag, :latest is used. Pinning a version tag
        makes upgrades a deliberate change.
      </span>
    </div>
  )
}

function nameFromImage(ref: string): string {
  const repo = splitImageRef(ref.trim()).repository
  return repo.split('/').pop() ?? repo
}

/**
 * Default volume name for a folder the image declares. Many images keep their data in /data, so the name includes the
 * service's slug. Volumes are server-wide, so the dialog then makes it unique (uniqueVolumeName): the same image added
 * to two projects must not get one data folder by default.
 */
function defaultVolume(serviceSlug: string, folder: string): string {
  const base = slugify(folder, 20) || 'data'
  const prefix = slugify(serviceSlug, 31 - base.length)
  return prefix ? `${prefix}-${base}` : base
}

/** What a footer button does now, in its `data-action`: what was pressed is compared with what it clicks. */
type FooterAction = 'continue' | 'cancel-pull' | 'stage'

/** The footer button under a press (null: the footer around the buttons, Cancel). */
function footerAction(target: EventTarget | null): FooterAction | null {
  const button = target instanceof Element ? target.closest<HTMLElement>('[data-action]') : null
  return (button?.dataset.action as FooterAction | undefined) ?? null
}

/**
 * Click handlers for the footer's buttons, which turn into one another in the same place: Continue into Cancel pull
 * and back (the same button), Continue into Stage service. A click does only what the button said when it was
 * pressed:
 * - a pull that ends while Cancel pull is held down (done, or failed) turns it into Continue, or puts Stage service in
 *   its place; the release must neither start the pull again nor stage the service, so it does nothing. That holds
 *   for Space too, which clicks as the key comes up (Enter clicks as it goes down);
 * - React re-renders between the two clicks of a double-click, so its second click would undo the first (cancel the
 *   pull it just started) or go past it (stage the service with what was filled in): only the first click acts. The
 *   same for Enter held down, whose repeats click again.
 * A click no press came before (one an assistive technology makes) acts on what the button says then.
 */
function useFooterClicks() {
  /** What the pointer went down on, for the click (detail 1, 2…) that its release makes. */
  const pointer = useRef<FooterAction | null>(null)
  /**
   * The Space or Enter press under way, for the click (detail 0) it makes: what it went down on, and whether it is a
   * key's repeat. Forgotten once the key is up and its click has run.
   */
  const key = useRef<{ action: FooterAction | null; repeat: boolean } | null>(null)
  const onPointerDownCapture = (e: PointerEvent) => {
    pointer.current = footerAction(e.target)
  }
  /** Listens for the key to come up, while a press is noted. */
  const keyUp = useRef<AbortController | null>(null)
  const onKeyDownCapture = (e: KeyboardEvent) => {
    if (e.key !== ' ' && e.key !== 'Enter') return
    if (!e.repeat) key.current = { action: footerAction(e.target), repeat: false }
    // Enter clicks again with each repeat of a key held down; Space clicks once, as it comes up
    else if (e.key === 'Enter') key.current = { action: key.current?.action ?? null, repeat: true }
    else return
    if (keyUp.current) return
    const up = new AbortController()
    keyUp.current = up
    // on the window: the key comes up wherever the focus is by then (Stage service took the button's place). Later
    // than the keyup itself: Space's click comes right after it
    window.addEventListener(
      'keyup',
      (u) => {
        if (u.key !== ' ' && u.key !== 'Enter') return
        up.abort()
        keyUp.current = null
        const noted = key.current
        setTimeout(() => {
          if (key.current === noted) key.current = null
        })
      },
      { capture: true, signal: up.signal },
    )
  }
  const clicked = (action: FooterAction, act: () => void) => (e: MouseEvent) => {
    if (e.detail === 0) {
      const was = key.current
      if (was && (was.repeat || (was.action !== null && was.action !== action))) return
      act()
      return
    }
    const was = pointer.current
    pointer.current = null
    if (e.detail === 1 && (was === null || was === action)) act()
  }
  return { onPointerDownCapture, onKeyDownCapture, clicked }
}

type PullState =
  | { phase: 'idle'; error: string | null; cancelled: boolean }
  | { phase: 'pulling'; ref: string; layers: PullLayerState[] }

const idle = (error: string | null = null, cancelled = false): PullState => ({
  phase: 'idle',
  error,
  cancelled,
})

/**
 * The pull behind Continue: one `images.pull` subscription per pull, with its progress, and `cancel()`, which
 * unsubscribes (the server then stops the pull). Only the pull started last may answer: one that was cancelled or
 * replaced (the dialog closed or reopened, the GitHub tab chosen) changes nothing when its answer still arrives.
 */
function useImagePull() {
  const [state, setState] = useState<PullState>(() => idle())
  const current = useRef<{ unsubscribe: () => void } | null>(null)
  /**
   * `said`: the user cancelled, so a screen reader is told; a reset (dialog, tabs) says nothing. The user's cancel of a
   * pull that has already ended (its answer and Cancel pull came together) does nothing: the pull's answer stands.
   */
  const cancel = useCallback((said = false) => {
    if (said && !current.current) return
    current.current?.unsubscribe()
    current.current = null
    setState(idle(null, said))
  }, [])
  const start = useCallback(
    (ref: string, onDone: (done: Pulled) => void) => {
      cancel()
      setState({ phase: 'pulling', ref, layers: [] })
      const sub = trpcClient.images.pull.subscribe(
        { ref },
        {
          onData: (u) => {
            if (current.current !== sub) return
            if (u.type === 'progress') {
              setState((s) => (s.phase === 'pulling' ? { ...s, layers: u.layers } : s))
              return
            }
            current.current = null
            sub.unsubscribe()
            setState(idle())
            onDone(u)
          },
          onError: (err) => {
            if (current.current !== sub) return
            current.current = null
            if (signedOut(err)) return
            setState(idle(errorMessage(err)))
          },
          // the server always ends with an answer or an error; this is a stream cut short some other way
          onComplete: () => {
            if (current.current !== sub) return
            current.current = null
            setState(idle(`The pull of ${ref} ended without an answer. Try again.`))
          },
        },
      )
      current.current = sub
    },
    [cancel],
  )
  useEffect(() => () => current.current?.unsubscribe(), [])
  return { state, start, cancel }
}

/**
 * The pull's progress: a bar (a share of the bytes once every layer's size is known, indeterminate before) and what
 * it is doing in words. The words change with every snapshot, so a screen reader hears them only through the polite
 * status line in the form, which speaks at the steps `pullAnnouncement` makes.
 *
 * Docker says a layer's size only when its download starts, a few layers at a time, so a pull of an image with many
 * layers is indeterminate for most of its time. That state is a segment sweeping across (with reduced motion, a
 * striped bar that only fades), never a full bar, which would read as done. The bar of a known share is a new
 * element (its own key), so it starts at its width rather than shrinking from the sweep.
 */
function PullProgressBar({ image, layers }: { image: string; layers: PullLayerState[] }) {
  const labelId = useId()
  const progress = pullProgress(layers)
  const { percent } = progress
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3 text-muted-foreground text-xs">
        <span id={labelId} className="min-w-0 truncate">
          {pullStatusText(image, progress)}
        </span>
        {percent !== null && <span className="shrink-0 tabular-nums">{percent}%</span>}
      </div>
      <ProgressPrimitive.Root
        value={percent}
        aria-labelledby={labelId}
        className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        {percent === null ? (
          <ProgressPrimitive.Indicator
            key="unknown"
            className="h-full w-1/3 animate-progress-sweep rounded-full bg-primary motion-reduce:w-full motion-reduce:animate-pulse motion-reduce:progress-stripes"
          />
        ) : (
          <ProgressPrimitive.Indicator
            key="known"
            className="h-full rounded-full bg-primary transition-[width] duration-200"
            style={{ width: `${percent}%` }}
          />
        )}
      </ProgressPrimitive.Root>
    </div>
  )
}

export function NewServiceDialog({
  projectId,
  projectSlug,
  existingSlugs,
  open,
  onOpenChange,
  onCreated,
  initialKind = 'image',
}: {
  projectId: string
  projectSlug: string
  existingSlugs: string[]
  open: boolean
  onOpenChange: (o: boolean) => void
  onCreated: (slug: string) => void
  /** The tab it opens on: a Docker image, or a GitHub repository (the project canvas's menu offers both). */
  initialKind?: 'image' | 'github'
}) {
  const [step, setStep] = useState<'source' | 'configure'>('source')
  const [kind, setKind] = useState<'image' | 'github'>(initialKind)
  const [gh, setGh] = useState<GithubSource>(emptyGithubSource)
  const [image, setImage] = useState('')
  const [inspected, setInspected] = useState<Inspected | null>(null)
  /** The registry's message when the pull failed and the copy the server already had was read instead. */
  const [fallback, setFallback] = useState<string | null>(null)
  const [name, setName] = useState('')
  /** A name the user typed: the next source chosen (after Change) no longer replaces it, nor the slug made of it. */
  const [nameTouched, setNameTouched] = useState(false)
  const [slug, setSlug] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [icon, setIcon] = useState('box')
  const [iconColor, setIconColor] = useState<IconColor | ''>('')
  /** An icon the user picked: the next source chosen (after Change) no longer replaces it with a guess. */
  const [iconPicked, setIconPicked] = useState(false)
  const [mappings, setMappings] = useState<DraftMapping[]>([])
  const [routes, setRoutes] = useState<DraftRoute[]>([])
  const [mountRows, setMountRows] = useState<MountRow[]>([])
  /**
   * The variables, with the raw view's text while it is open: kept here, not in the editor, so that "Change" (which
   * unmounts it) loses nothing, and a text that does not parse blocks Stage service in the same render (rawProblem).
   */
  const [variables, setVariables] = useState<VariablesDraft>(emptyVariablesDraft)
  /** "Pin a commit" is on in the GitHub fields but no commit is chosen yet. */
  const [ghPinPending, setGhPinPending] = useState(false)
  /**
   * Which source field takes the focus when it appears: the field of the tab the dialog opens on (`initialKind`), the
   * field of the source being changed when Change goes back to it (the focused button goes away), none when a tab is
   * chosen, as the arrow keys between the tabs keep the focus there.
   */
  const [focusSource, setFocusSource] = useState<'image' | 'github' | null>(initialKind)
  // The tab it opens on, and the field that takes the focus, are set in the render that opens it: the content mounts
  // then, and the field of the tab it shows takes the focus only as it mounts. The reset below runs after that render.
  const [shown, setShown] = useState(open)
  if (open !== shown) {
    setShown(open)
    if (open) {
      setKind(initialKind)
      setFocusSource(initialKind)
    }
  }

  const domains = useQuery({ ...trpc.domains.list.queryOptions(), enabled: open })
  // undefined while they load: an HTTP address added meanwhile has no domain yet, and none is called removed
  const domainOptions = domains.data?.map((d) => ({ id: d.id, name: d.name, scheme: d.scheme }))
  // the exposed ports add their HTTP addresses through the list, which asks for a domain first when there is none
  const addresses = useRef<HttpAddressesHandle>(null)
  const forwarding = useRef<PortForwardingHandle>(null)
  const settings = useQuery({ ...trpc.settings.get.queryOptions(), enabled: open })
  // loaded on open, so the default volume names are unique by the time the configure step shows them
  const volumes = useQuery({ ...trpc.volumes.list.queryOptions(), enabled: open })

  /**
   * To the configure step, with what the source suggests. After Change it holds what was filled in before, and only
   * what the user left alone is replaced: port mappings and HTTP addresses are always the user's own, never the
   * image's, so they stay (as the variables do). Except a default mount the user removed or moved to another path,
   * which comes back with the image's folders (mountRowsFor). `info`: what was read of an image; null when nothing was.
   */
  const showConfigure = (suggestedName: string, iconSource: string, info: Inspected | null) => {
    setInspected(info)
    if (!nameTouched) setName(suggestedName)
    if (!iconPicked) setIcon(guessIcon(iconSource))
    setMountRows((rows) => mountRowsFor(info?.volumes ?? [], rows, inspected?.volumes ?? []))
    setStep('configure')
  }

  /** A repository has no image to inspect before its first build: ports are entered by hand. */
  const configureGithub = () => {
    setFallback(null)
    showConfigure(gh.repo.split('/')[1] ?? gh.repo, gh.repo, null)
  }

  const configure = ({ image: info, fallback: why }: Pulled) => {
    // a name with references stays as written: the deploy resolves it again, pulling what it resolves to then
    if (!hasReferences(image)) setImage(info.ref)
    setFallback(why)
    // the image's ports are listed for reference; the user chooses which to map or give an HTTP address
    showConfigure(nameFromImage(info.ref), info.ref, info)
  }

  // opened by a plain button or the command palette, not a trigger of its own: closing gives the focus back to it
  const returnFocus = useReturnFocus()
  const pull = useImagePull()
  const { cancel: cancelPull } = pull
  const footer = useFooterClicks()
  const pulling = pull.state.phase === 'pulling'
  // the server checks the reference the same way (images.pull, services.create): a typo is said at the field
  const imageOk = imageTemplateSchema.safeParse(image).success
  const exposed = useMemo(() => (inspected ? groupExposedPorts(inspected.exposedPorts) : null), [inspected])

  const variablesProblem = rawProblem(variables)
  const effectiveSlug = slugTouched ? slug : slugify(name)
  const slugProblem = serviceSlugProblem(effectiveSlug, {
    taken: existingSlugs.includes(effectiveSlug),
    project: 'This project',
    required: name.trim() !== '' || slugTouched,
  })
  const slugOk = effectiveSlug !== '' && slugProblem === null
  // Default volume names follow the slug until the user edits them, and never name a volume that exists or is staged
  // anywhere on the server (volumes are the server's), nor another row's: sharing one is chosen in the volume field.
  const taken = new Set([
    ...(volumes.data ?? []).map((v) => v.volume),
    ...mountRows.flatMap((r) => (r.auto === null && r.mount.type === 'volume' ? [r.mount.volume] : [])),
  ])
  const mounts = mountRows.map((r) => {
    if (r.auto === null || r.mount.type !== 'volume') return r.mount
    const volume = uniqueVolumeName(defaultVolume(effectiveSlug, r.auto), taken)
    taken.add(volume)
    return { ...r.mount, volume }
  })
  // a default name is checked against the server's volumes before it is staged (unless they cannot be loaded)
  const defaultsChecked = !volumes.isPending || mountRows.every((r) => r.auto === null)
  const setMounts = (next: Mount[]) =>
    setMountRows(
      next.map((m, i) => {
        const kept = mounts.indexOf(m)
        if (kept >= 0) return mountRows[kept] ?? { mount: m, auto: null }
        // changed in place (target, read-only): still the default name unless the name itself changed
        const row = next.length === mounts.length ? mountRows[i] : undefined
        const old = mounts[i]
        const sameName = m.type === 'volume' && old?.type === 'volume' && m.volume === old.volume
        return { mount: m, auto: row && row.auto !== null && sameName ? row.auto : null }
      }),
    )
  const create = useMutation(
    trpc.services.create.mutationOptions({
      // the sheet that opens on it says it is not deployed yet
      onSuccess: (_r, vars) => toast.success(`${vars.name} staged`),
    }),
  )
  // closed while it saves, the service is still staged, but its sheet does not open
  useLetGoOnClose(open, create)
  const { reset: resetCreate } = create
  // what the configure step edits, not what is made of it: default volume names follow the server's volumes
  useForgetOnEdit(
    resetCreate,
    [name, effectiveSlug, icon, iconColor, mappings, routes, mountRows, variables],
    create.isPending,
  )

  // the image name and the mounts may have references, which resolve as in the draft's variables' values
  const fieldTexts = [image, ...mounts.flatMap((m) => [m.type === 'volume' ? m.volume : m.source, m.target])]
  const references = useDraftFieldReferences(projectId, effectiveSlug, variables, fieldTexts)
  const [imageView] = useResolvedTexts(references.target, [image])
  /**
   * What Continue pulls: the name, or what its references resolve to. Null while that is not known, or it does not
   * resolve (the line under the field says why), or names no image (imageRefSchema). A name that reaches a secret
   * cannot be resolved in the browser: Continue then goes on without reading the image, as for a repository.
   */
  const imageTemplated = hasReferences(image)
  const pullRef = !imageTemplated
    ? image.trim()
    : imageView?.value != null && imageRefSchema.safeParse(imageView.value).success
      ? imageView.value
      : null
  const unreadable =
    imageTemplated && !!imageView?.parts.some((p) => p.kind === 'secret') && !imageView.errors.length
  const resolvedProblem =
    imageTemplated && imageView?.value != null && pullRef === null
      ? `${image.trim()} resolves to "${imageView.value}", which is not an image Docker can pull.`
      : null
  const canContinue = imageOk && (pullRef !== null || unreadable)
  /** Without reading the image (its name reaches a secret): its ports and folders are entered by hand. */
  const configureUnread = () => {
    setFallback(null)
    showConfigure(nameFromImage(image), image, null)
  }
  const startPull = () => {
    if (!canContinue || pulling) return
    if (pullRef === null) configureUnread()
    else pull.start(pullRef, configure)
  }

  useEffect(() => {
    // closing stops a pull, and a pull from an earlier session must not land in this one (useImagePull)
    cancelPull()
    if (!open) return
    resetCreate()
    setStep('source')
    setGh(emptyGithubSource())
    setImage('')
    setInspected(null)
    setFallback(null)
    setName('')
    setNameTouched(false)
    setSlug('')
    setSlugTouched(false)
    setIcon('box')
    setIconColor('')
    setIconPicked(false)
    setMappings([])
    setRoutes([])
    setMountRows([])
    setVariables(emptyVariablesDraft)
  }, [open, cancelPull, resetCreate])

  const ghOk = githubSourceValid(gh) && !ghPinPending
  const sourceOk = kind === 'github' ? ghOk : imageOk
  const portsOk =
    mappingsValid(mappings, false) && routesValid(routes, domainOptions?.map((d) => d.id) ?? null)
  const valid =
    sourceOk &&
    name.trim() &&
    slugOk &&
    portsOk &&
    mountsValid(mounts) &&
    defaultsChecked &&
    variablesProblem === null
  const submit = () => {
    if (!valid || create.isPending) return
    create.mutate(
      {
        projectId,
        name: name.trim(),
        slug: effectiveSlug,
        icon,
        iconColor,
        source: kind === 'github' ? gh : { type: 'image', image: image.trim() },
        ports: stagedMappings(mappings, false),
        routes: stagedRoutes(routes),
        mounts,
        // a build arg only for a source that is built
        variables: draftVariablesToCreate(variables, kind === 'github'),
      },
      {
        onSuccess: (r) => {
          onOpenChange(false)
          onCreated(r.slug)
        },
      },
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* one height for both tabs and both steps, so switching never resizes it; the body scrolls inside */}
      <DialogContent className="flex h-[min(720px,92vh)] flex-col gap-0 p-0 sm:max-w-2xl" {...returnFocus}>
        <DialogHeader className="border-b p-5">
          <DialogTitle>New service</DialogTitle>
          {/* the dialog's accessible description; on screen the tabs and the Stage service button say it */}
          <DialogDescription className="sr-only">
            {step === 'configure'
              ? 'Nothing runs yet: the service is staged until you deploy.'
              : 'Start from a public Docker image, or build a Dockerfile from a GitHub repository.'}
          </DialogDescription>
        </DialogHeader>

        {step === 'source' ? (
          <Tabs
            value={kind}
            onValueChange={(v) => {
              setKind(v as 'image' | 'github')
              setFocusSource(null)
              // the GitHub tab has no use for the image: its pull stops
              cancelPull()
              resetCreate()
            }}
            className="min-h-0 flex-1 gap-0"
          >
            {/* the active tab's underline sits on the strip's border */}
            <div className="border-b px-5 pt-1">
              <TabsList variant="line" className="h-10">
                <TabsTrigger value="image" className="flex-none px-2">
                  <Container />
                  Docker image
                </TabsTrigger>
                <TabsTrigger value="github" className="flex-none px-2">
                  <GithubIcon />
                  GitHub repository
                </TabsTrigger>
              </TabsList>
            </div>
            {/* the panels are no Tab stop of their own (Radix makes them one): each starts with its field, so the
                next Tab from the tabs goes there, and moving through the fields scrolls it */}
            <TabsContent value="image" tabIndex={-1} className="min-h-0 overflow-y-auto">
              <form
                className="space-y-4 p-5"
                onSubmit={(e) => {
                  e.preventDefault()
                  startPull()
                }}
              >
                <ImageField
                  value={image}
                  onChange={setImage}
                  autoFocus={focusSource === 'image'}
                  pulling={pulling}
                  invalid={image.trim() !== '' && !imageOk}
                  references={references}
                  view={imageView}
                />
                {resolvedProblem && (
                  <Alert variant="destructive">
                    <Box />
                    <AlertDescription>{resolvedProblem}</AlertDescription>
                  </Alert>
                )}
                {pull.state.phase === 'pulling' && (
                  <PullProgressBar image={pull.state.ref} layers={pull.state.layers} />
                )}
                {/* in the page before it speaks, so screen readers announce what it says (politely) */}
                <p role="status" className="sr-only">
                  {pull.state.phase === 'pulling'
                    ? pullAnnouncement(pull.state.ref, pullProgress(pull.state.layers))
                    : pull.state.cancelled
                      ? 'Pull cancelled'
                      : ''}
                </p>
                {pull.state.phase === 'idle' && pull.state.error && (
                  <Alert variant="destructive">
                    <Box />
                    <AlertDescription className="whitespace-pre-line">{pull.state.error}</AlertDescription>
                  </Alert>
                )}
                <button type="submit" className="hidden" />
              </form>
            </TabsContent>
            <TabsContent value="github" tabIndex={-1} className="min-h-0 overflow-y-auto">
              <form
                className="space-y-4 p-5"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (ghOk) configureGithub()
                }}
              >
                <GithubSourceFields
                  value={gh}
                  onChange={setGh}
                  onPinPendingChange={setGhPinPending}
                  idPrefix="ns-gh"
                  autoFocus={focusSource === 'github'}
                />
                <button type="submit" className="hidden" />
              </form>
            </TabsContent>
          </Tabs>
        ) : (
          <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-5">
            <div className="flex items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-sm">
              {kind === 'github' ? (
                <>
                  <GithubIcon className="size-4 text-muted-foreground" />
                  <span className="font-mono">{gh.repo}</span>
                  <span className="inline-flex items-center gap-1 font-mono text-muted-foreground text-xs">
                    <GitBranch className="size-3" />
                    {gh.branch}
                    {gh.commit && ` @ ${shortSha(gh.commit)}`}
                  </span>
                </>
              ) : (
                <>
                  <Container className="size-4 text-muted-foreground" />
                  <span className="font-mono">{image}</span>
                </>
              )}
              {inspected && exposed && (
                <span className="ml-auto text-muted-foreground text-xs">
                  {portSummary(exposed)} · {plural(inspected.volumes.length, 'volume')}
                  {inspected.hasHealthcheck && ' · health check'}
                </span>
              )}
              <Button
                size="xs"
                variant="ghost"
                className={cn(!inspected && 'ml-auto')}
                onClick={() => {
                  setFocusSource(kind)
                  setStep('source')
                  // the error was about the source before; one still being sent keeps its answer
                  if (create.error) resetCreate()
                }}
              >
                Change
              </Button>
            </div>

            {fallback !== null && (
              <Alert variant="warning">
                <TriangleAlert />
                <AlertTitle>Using this server's copy of {image}</AlertTitle>
                <AlertDescription>
                  <p className="whitespace-pre-line break-words">The pull failed: {fallback}</p>
                  <p>It may be older than the registry's; deploys pull again.</p>
                </AlertDescription>
              </Alert>
            )}

            <div className="flex flex-wrap items-end gap-3">
              <IconPicker
                icon={icon}
                color={iconColor}
                seed={effectiveSlug || 'new'}
                onIconChange={(id) => {
                  setIcon(id)
                  setIconPicked(true)
                }}
                onColorChange={setIconColor}
              />
              <Field className="w-56">
                <FieldLabel htmlFor="ns-name">Name</FieldLabel>
                <Input
                  id="ns-name"
                  value={name}
                  maxLength={64}
                  onChange={(e) => {
                    setNameTouched(true)
                    setName(e.target.value)
                  }}
                />
              </Field>
              <Field className="w-56" data-invalid={!!slugProblem}>
                <LabelInfo
                  htmlFor="ns-slug"
                  label="Slug"
                  info={`Other services reach it as \`${effectiveSlug || '…'}\` or \`${effectiveSlug || '…'}.${projectSlug}.internal\`.`}
                  descriptionId="ns-slug-hint"
                />
                <Input
                  id="ns-slug"
                  className="font-mono"
                  aria-invalid={!!slugProblem}
                  aria-describedby={slugProblem ? 'ns-slug-problem ns-slug-hint' : 'ns-slug-hint'}
                  value={effectiveSlug}
                  onChange={(e) => {
                    setSlugTouched(true)
                    setSlug(e.target.value)
                  }}
                />
              </Field>
            </div>
            {/* only while the slug cannot be used: under the row, as the fields share it */}
            {slugProblem && (
              <p id="ns-slug-problem" className="-mt-3 text-destructive text-xs">
                {slugProblem}
              </p>
            )}

            <section className="space-y-2">
              <h3 className="font-medium text-sm">Exposed ports</h3>
              <ExposedPorts
                exposed={exposed ?? { ports: [], ranges: [] }}
                mappings={mappings}
                routes={routes}
                canForward={mappings.length < MAX_PORTS}
                canRoute={routes.length < MAX_ROUTES}
                onForward={(p) => forwarding.current?.add(newMapping(p.port, p.protocol))}
                onAddAddress={(p) => addresses.current?.addFor(p.port)}
                empty={
                  kind === 'github'
                    ? 'Its ports are known after the first build: map the port your app listens on below, or give it an HTTP address.'
                    : inspected
                      ? 'The image exposes no ports: map the port your app listens on below, or give it an HTTP address.'
                      : 'The image was not read, as its name uses a secret: map the port your app listens on below, or give it an HTTP address.'
                }
              />
            </section>

            <section className="space-y-2">
              <h3 className="font-medium text-sm">Port mappings</h3>
              <PortForwarding
                ref={forwarding}
                mappings={mappings}
                onChange={setMappings}
                serverLanIp={settings.data?.serverLanIp ?? ''}
              />
            </section>

            <section className="space-y-2">
              <h3 className="font-medium text-sm">HTTP addresses</h3>
              <HttpAddresses
                ref={addresses}
                routes={routes}
                onChange={setRoutes}
                domains={domainOptions}
                // the ports the user mapped or gave an address first, then the image's single ports
                suggestedPort={likeliestHttpPort(draftPorts(mappings, routes), exposed?.ports ?? [])}
              />
            </section>

            <section className="space-y-2">
              <h3 className="font-medium text-sm">Volumes</h3>
              <MountsEditor
                mounts={mounts}
                onChange={setMounts}
                projectSlug={projectSlug}
                references={references}
              />
            </section>

            <section className="space-y-2">
              <h3 className="font-medium text-sm">Variables</h3>
              <DraftVariablesEditor
                value={variables}
                onChange={setVariables}
                projectId={projectId}
                self={effectiveSlug}
                buildArgs={kind === 'github'}
              />
            </section>
            {create.error && (
              <Alert variant="destructive">
                <AlertDescription className="whitespace-pre-line">
                  {errorMessage(create.error)}
                </AlertDescription>
              </Alert>
            )}
          </div>
        )}

        <DialogFooter
          className="m-0 border-t p-4"
          onPointerDownCapture={footer.onPointerDownCapture}
          onKeyDownCapture={footer.onKeyDownCapture}
        >
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          {step === 'source' && kind === 'github' ? (
            <Button
              data-action="continue"
              disabled={!ghOk}
              onClick={footer.clicked('continue', configureGithub)}
            >
              Continue
            </Button>
          ) : step === 'source' ? (
            // one button that turns into Cancel pull and back, enabled throughout, so it keeps the focus. Its own
            // key: Stage service must not take its place (and its focus) when a pull ends as Cancel pull is pressed
            <Button
              key="pull"
              data-action={pulling ? 'cancel-pull' : 'continue'}
              variant={pulling ? 'outline' : 'default'}
              disabled={!pulling && !canContinue}
              onClick={
                pulling
                  ? footer.clicked('cancel-pull', () => cancelPull(true))
                  : footer.clicked('continue', startPull)
              }
            >
              {pulling && <X />}
              {pulling ? 'Cancel pull' : 'Continue'}
            </Button>
          ) : variablesProblem ? (
            // the raw variables text, which can sit scrolled out of sight, is what blocks it: the reason is given
            <BlockedButton key="stage" data-action="stage" blocked={variablesProblem}>
              Stage service
            </BlockedButton>
          ) : (
            <Button
              key="stage"
              data-action="stage"
              disabled={!valid || create.isPending}
              // Continue (either tab) turns into Stage service in its place
              onClick={footer.clicked('stage', submit)}
            >
              {create.isPending && <Spinner />}
              Stage service
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
