/**
 * The mounts of a service, in the service sheet's Volumes tab and the New service dialog: volumes (a folder of the
 * server, `volumes/<name>` in Space station's data folder, picked from the server's volumes or new) and host folders
 * (a path on the server itself, with its folders suggested). The short captions under a row say what it mounts and
 * what to know about it (new, shared, missing, its size), and in the service sheet a volume whose folder is there
 * has a folder button to its files (pages/volume-files.tsx), as its row on the Volumes page has; "How volumes work"
 * explains both, and where the folders are. Each field may hold `${{…}}` references, resolved when deploying:
 * completed as typed, with what they resolve to under the row, and the captions say what the resolved name or
 * folder is. A path in the container that an earlier row mounts already is said under the later one
 * (lib/mount-drafts.ts).
 */
import { hasReferences, type Mount, pathTemplateProblem, volumeTemplateProblem } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Folder, FolderOpen, HardDrive, Info, Plus, Trash2 } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { EmptyHint } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { HostFolderInput, useHostFolderCheck } from '@/features/host-folder-input'
import { ResolvedLine, useResolvedTexts } from '@/features/reference-text'
import { type FieldReferences, ReferenceInput } from '@/features/variable-suggest'
import { VolumePicker } from '@/features/volume-picker'
import { useRowFocus } from '@/hooks/use-row-focus'
import { useRowKeys } from '@/hooks/use-row-keys'
import { folderCaption } from '@/lib/host-folders'
import { mountProblem } from '@/lib/mount-drafts'
import type { ResolvedTextView } from '@/lib/resolved-references'
import { errorMessage, trpc, UNBATCHED } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { type CaptionLine, type PickerContext, type PickerVolume, volumeCaption } from '@/lib/volume-picker'
import type { VolumeSize } from '@/lib/volumes'

/**
 * One grid for the heading and every row, so volumes and host folders line up whatever their captions. Narrow:
 * icon, source, read-only, remove, with the container path on its own line. From @xl (36rem): icon, source, arrow,
 * container path, read-only, remove on one line. Captions take the next free line from the second column.
 *
 * `files` is the service sheet's: a column as wide as the folder button that opens a volume's files, before
 * read-only. Every row has the column, so the switches line up whether a row has the button or not.
 */
const GRID = {
  plain: {
    row: 'grid-cols-[1.25rem_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1.5 @xl:grid-cols-[1.25rem_minmax(0,14rem)_1rem_minmax(0,1fr)_auto_auto]',
    readOnly: 'col-start-3 @xl:col-start-5',
    remove: 'col-start-4 @xl:col-start-6',
  },
  files: {
    row: 'grid-cols-[1.25rem_minmax(0,1fr)_1.75rem_auto_auto] items-center gap-x-2 gap-y-1.5 @xl:grid-cols-[1.25rem_minmax(0,14rem)_1rem_minmax(0,1fr)_1.75rem_auto_auto]',
    readOnly: 'col-start-4 @xl:col-start-6',
    remove: 'col-start-5 @xl:col-start-7',
  },
}

const TONE: Record<CaptionLine['tone'], string> = {
  muted: 'text-muted-foreground',
  warning: 'text-warning',
  danger: 'text-destructive',
}

/**
 * The rules of the spec (spec.ts absPathTemplate): absolute, no NUL, no `..`, not too long, for what is written
 * around any references. What they resolve to is checked when staged and deployed.
 */
const absolute = (path: string) => pathTemplateProblem(path) === null
const volumeName = (name: string) => volumeTemplateProblem(name) === null

export function mountsValid(mounts: Mount[]): boolean {
  return mounts.every(
    (m, i) =>
      absolute(m.target) &&
      (m.type === 'volume' ? volumeName(m.volume) : absolute(m.source)) &&
      mountProblem(mounts, i) === null,
  )
}

/** A mount's source text: the volume's name or the host folder. */
const sourceText = (m: Mount) => (m.type === 'volume' ? m.volume : m.source)

export function MountsEditor({
  mounts,
  onChange,
  projectSlug,
  serviceId,
  references,
}: {
  mounts: Mount[]
  onChange: (m: Mount[]) => void
  projectSlug: string
  /** The service whose mounts these are; none in the New service dialog. Its own use of a volume is not "used by". */
  serviceId?: string
  /** What references in the fields can name, and where they resolve; none: no completion, no resolved line. */
  references?: FieldReferences
}) {
  // per editor: the new-service dialog's editor can be open over a service sheet's, and a label finds the first id
  const id = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const addVolume = useRef<HTMLButtonElement>(null)
  const update = (i: number, m: Mount) => onChange(mounts.map((x, j) => (j === i ? m : x)))
  // after a remove: the row's Remove button, not its first field as in the port mappings, as a volume's opens its
  // list when it takes the focus
  const { removed } = useRowFocus(
    (i) => listRef.current?.querySelectorAll<HTMLElement>('[data-remove-mount]')[i],
    addVolume,
  )
  const { keys, removeKey } = useRowKeys(mounts.length)
  const remove = (i: number) => {
    removeKey(i)
    onChange(mounts.filter((_, j) => j !== i))
    removed(i, mounts.length)
  }
  // the server's volumes, any project's: to pick from, and to tell a new volume from one that exists. It asks Docker,
  // which may be slow to answer: the sheet's other queries don't wait for it
  const volumes = useQuery(trpc.volumes.list.queryOptions(undefined, UNBATCHED))
  // a walk of every volume's folder: only once a volume list was opened
  const [sizesWanted, setSizesWanted] = useState(false)
  const sizes = useQuery({ ...trpc.volumes.sizes.queryOptions(undefined, UNBATCHED), enabled: sizesWanted })
  const ctx: PickerContext = { serviceId, projectSlug }
  // The way to a volume's files is the service sheet's only: in the New service dialog it would leave the dialog and
  // what was typed in it
  const grid = serviceId ? GRID.files : GRID.plain
  // every row's references in one query: each row's source, then its container path
  const views = useResolvedTexts(
    references?.target ?? null,
    mounts.flatMap((m) => [sourceText(m), m.target]),
  )
  return (
    // @container: the editor sits in the service sheet and in the new-service dialog, which differ in width
    <div ref={listRef} className="@container space-y-2">
      {/* a loss to know of, so it is said while there is no mount */}
      {mounts.length === 0 && (
        <EmptyHint>Nothing is mounted: files the container writes are lost on the next deploy.</EmptyHint>
      )}
      {mounts.length > 0 && (
        // the column headings repeat the rows' accessible names, so screen readers skip them
        <div aria-hidden="true" className={`${grid.row} hidden px-3 text-muted-foreground text-xs @xl:grid`}>
          <span className="col-start-2">Volume or host folder</span>
          <span className="col-start-4">Path in the container</span>
          <span className={grid.readOnly}>Read-only</span>
        </div>
      )}
      {mounts.map((m, i) => (
        <MountRow
          key={keys[i]}
          id={`${id}-${i}`}
          mount={m}
          problem={mountProblem(mounts, i)}
          onChange={(next) => update(i, next)}
          onRemove={() => remove(i)}
          volumes={volumes.data}
          volumesLoading={volumes.isPending}
          volumesError={volumes.error ? errorMessage(volumes.error) : null}
          sizes={sizes.data}
          onVolumeList={() => setSizesWanted(true)}
          ctx={ctx}
          grid={grid}
          references={references?.sources ?? null}
          sourceView={views[2 * i]}
          targetView={views[2 * i + 1]}
        />
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={addVolume}
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onChange([...mounts, { type: 'volume', volume: '', target: '', readOnly: false }])}
        >
          <Plus />
          Volume
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onChange([...mounts, { type: 'bind', source: '', target: '', readOnly: false }])}
        >
          <Plus />
          Host folder
        </Button>
        <VolumesHelp />
      </div>
    </div>
  )
}

function MountRow({
  id,
  mount: m,
  problem,
  onChange,
  onRemove,
  volumes,
  volumesLoading,
  volumesError,
  sizes,
  onVolumeList,
  ctx,
  grid,
  references,
  sourceView,
  targetView,
}: {
  id: string
  mount: Mount
  /** Why it cannot be staged beside the others (a path in the container mounted twice), or null. */
  problem: string | null
  onChange: (m: Mount) => void
  onRemove: () => void
  volumes: readonly PickerVolume[] | undefined
  volumesLoading: boolean
  volumesError: string | null
  sizes: Readonly<Record<string, VolumeSize>> | undefined
  onVolumeList: () => void
  ctx: PickerContext
  grid: (typeof GRID)[keyof typeof GRID]
  references: FieldReferences['sources']
  sourceView: ResolvedTextView | undefined
  targetView: ResolvedTextView | undefined
}) {
  // while the field has the focus, a name that is still the start of a suggestion is not called missing
  const [typing, setTyping] = useState(false)
  const text = sourceText(m)
  // a source with references is checked as it resolves; while that is not known (or it does not resolve), nothing
  const resolvedSource = hasReferences(text) ? (sourceView?.value ?? '') : text
  const folder = useHostFolderCheck(m.type === 'bind' ? resolvedSource : '', typing)
  const captions: CaptionLine[] =
    m.type === 'volume'
      ? volumeCaption({ volume: resolvedSource, volumes, sizes, ctx })
      : folderCaption(folder)
  // a volume whose folder is there has files to open (the Files page)
  const filesOf =
    m.type === 'volume' && grid === GRID.files
      ? volumes?.find(
          (v) => v.volume === resolvedSource && (v.state === 'ready' || v.state === 'folder-only'),
        )?.volume
      : undefined
  const source = 'col-start-2 row-start-1 w-full'
  // the lines under the row describe its source field to a screen reader too
  const captionId = (n: number) => `${id}-caption-${n}`
  const sourceLine = `${id}-source-resolved`
  const targetLine = `${id}-target-resolved`
  const problemLine = `${id}-target-problem`
  const describedBy =
    [...(hasReferences(text) ? [sourceLine] : []), ...captions.map((_, n) => captionId(n))].join(' ') ||
    undefined
  return (
    <div className={`${grid.row} grid rounded-lg border bg-card/40 px-3 py-2.5`}>
      {m.type === 'volume' ? (
        <HardDrive className="col-start-1 row-start-1 size-4 text-muted-foreground" />
      ) : (
        <FolderOpen className="col-start-1 row-start-1 size-4 text-muted-foreground" />
      )}
      {m.type === 'volume' ? (
        <VolumePicker
          id={`${id}-volume`}
          className={source}
          value={m.volume}
          onValueChange={(volume) => onChange({ ...m, volume })}
          volumes={volumes}
          sizes={sizes}
          ctx={ctx}
          loading={volumesLoading}
          loadError={volumesError}
          invalid={m.volume !== '' && !volumeName(m.volume)}
          describedBy={describedBy}
          onListOpen={onVolumeList}
          references={references}
        />
      ) : (
        <HostFolderInput
          id={`${id}-source`}
          className={source}
          value={m.source}
          onValueChange={(sourcePath) => onChange({ ...m, source: sourcePath })}
          invalid={m.source !== '' && !absolute(m.source)}
          describedBy={describedBy}
          onFocusChange={setTyping}
          references={references}
        />
      )}
      <span className="hidden text-center text-muted-foreground @xl:col-start-3 @xl:row-start-1 @xl:block">
        →
      </span>
      <ReferenceInput
        id={`${id}-target`}
        className="col-[2/-1] row-start-2 w-full @xl:col-[4/5] @xl:row-start-1"
        references={references}
        value={m.target}
        onValueChange={(target) => onChange({ ...m, target: target.trim() })}
        inputProps={{
          className: 'font-mono',
          'aria-label': 'Path in the container',
          placeholder: '/var/lib/app',
          'aria-invalid': (m.target !== '' && !absolute(m.target)) || !!problem,
          'aria-describedby':
            [...(problem ? [problemLine] : []), ...(hasReferences(m.target) ? [targetLine] : [])].join(' ') ||
            undefined,
        }}
      />
      {filesOf && <FilesLink volume={filesOf} className="col-start-3 row-start-1 @xl:col-start-5" />}
      <div className={cn(grid.readOnly, 'row-start-1 flex items-center gap-1.5')}>
        <Switch
          id={`${id}-ro`}
          checked={m.readOnly}
          onCheckedChange={(v) => onChange({ ...m, readOnly: v })}
        />
        <Label htmlFor={`${id}-ro`} className="font-normal text-muted-foreground text-xs @xl:sr-only">
          read-only
        </Label>
      </div>
      <Button
        type="button"
        data-remove-mount
        size="icon-sm"
        variant="ghost"
        className={cn(grid.remove, 'row-start-1 text-muted-foreground')}
        onClick={onRemove}
        title="Remove mount"
      >
        <Trash2 />
      </Button>
      {problem && (
        <span id={problemLine} className="col-[2/-1] text-[11px] text-destructive">
          {problem}
        </span>
      )}
      {sourceView && <ResolvedLine id={sourceLine} className="col-[2/-1]" text={text} view={sourceView} />}
      {targetView && (
        <ResolvedLine
          id={targetLine}
          className="col-[2/-1]"
          text={m.target}
          view={targetView}
          label="The path in the container resolves to"
        />
      )}
      {captions.map((c, n) => (
        <span key={c.text} id={captionId(n)} className={cn('col-[2/-1] text-[11px]', TONE[c.tone])}>
          {c.text}
        </span>
      ))}
    </div>
  )
}

/** A volume row's way to its files: the folder its row on the Volumes page has too, larger than a row's other icons. */
function FilesLink({ volume, className }: { volume: string; className?: string }) {
  const label = `Files of ${volume}`
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button asChild size="icon-sm" variant="ghost" className={className}>
          <Link to="/volumes/$volume/files" params={{ volume }} aria-label={label}>
            <Folder className="size-5" />
          </Link>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/**
 * "How volumes work": what a volume and a host folder are, and where their files are when Space station runs in a
 * container. A popover behind a real button, so the keyboard and screen readers reach it (a tooltip shows on hover
 * and focus only, and holds no more than a line).
 */
function VolumesHelp() {
  const titleId = useId()
  const [open, setOpen] = useState(false)
  // the volumes folder as Docker sees it, once the explanation is open: the storage check behind it may start a helper
  const storage = useQuery({ ...trpc.volumes.storage.queryOptions(), enabled: open, staleTime: 60_000 })
  const folder = storage.data?.folder
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="ml-auto text-muted-foreground">
          <Info />
          How volumes work
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 max-w-[calc(100vw-2rem)] gap-2" aria-labelledby={titleId}>
        <h4 id={titleId} className="font-medium">
          Volumes and host folders
        </h4>
        <p>
          A <strong>volume</strong> is a folder on the server:{' '}
          <code className="font-mono">volumes/&lt;name&gt;</code> in Space station's data folder
          {folder ? (
            <>
              , here <code className="break-all font-mono">{folder}/&lt;name&gt;</code>
            </>
          ) : null}
          . It is kept across deploys until you delete it: on the Volumes page, or with its service or its
          project by ticking <em>Also delete its volumes</em> (a volume another service mounts is kept even
          then). Any service of any project can mount it by its name, and they then share its files.
        </p>
        <p>
          The first time a service mounts an empty volume, Docker copies in the files the image has at that
          path, with their owners.
        </p>
        <p>
          A <strong>host folder</strong> is a path on the server itself, not inside Space station's container:{' '}
          <code className="font-mono">/srv/media</code> is the server's /srv/media, also when Space station
          runs in a container. Docker creates a missing one, owned by root, when the service starts.
        </p>
      </PopoverContent>
    </Popover>
  )
}
