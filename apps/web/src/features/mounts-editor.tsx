/**
 * The mounts of a service, in the service sheet's Volumes tab and the New service dialog: volumes (a folder of the
 * server, `volumes/<name>` in Space station's data folder, picked from the server's volumes or new) and host folders
 * (a path on the server itself, with its folders suggested). The short captions under a row say what it mounts and
 * what to know about it (new or existing, shared, missing); "How volumes work" explains both, and where the folders
 * are.
 */
import { absPathProblem, type Mount, SLUG_RE } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { FolderOpen, HardDrive, Info, Plus, Trash2 } from 'lucide-react'
import { useId, useState } from 'react'
import { EmptyHint } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import { HostFolderInput, useHostFolderCheck } from '@/features/host-folder-input'
import { VolumePicker } from '@/features/volume-picker'
import { folderCaption } from '@/lib/host-folders'
import { errorMessage, trpc, UNBATCHED } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { type CaptionLine, type PickerContext, type PickerVolume, volumeCaption } from '@/lib/volume-picker'
import type { VolumeSize } from '@/lib/volumes'

/**
 * One grid for the heading and every row, so volumes and host folders line up whatever their captions. Narrow:
 * icon, source, read-only, remove, with the container path on its own line. From @xl (36rem): icon, source, arrow,
 * container path, read-only, remove on one line. Captions take the next free line from the second column.
 */
const ROW_GRID =
  'grid-cols-[1.25rem_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1.5 @xl:grid-cols-[1.25rem_minmax(0,14rem)_1rem_minmax(0,1fr)_auto_auto]'

const TONE: Record<CaptionLine['tone'], string> = {
  muted: 'text-muted-foreground',
  warning: 'text-warning',
  danger: 'text-destructive',
}

/** The rules of the spec (spec.ts absPath): absolute, no NUL, no `..`, not too long. */
const absolute = (path: string) => absPathProblem(path) === null

export function mountsValid(mounts: Mount[]): boolean {
  return mounts.every(
    (m) => absolute(m.target) && (m.type === 'volume' ? SLUG_RE.test(m.volume) : absolute(m.source)),
  )
}

export function MountsEditor({
  mounts,
  onChange,
  projectSlug,
  serviceId,
}: {
  mounts: Mount[]
  onChange: (m: Mount[]) => void
  projectSlug: string
  /** The service whose mounts these are; none in the New service dialog. Its own use of a volume is not "used by". */
  serviceId?: string
}) {
  // per editor: the new-service dialog's editor can be open over a service sheet's, and a label finds the first id
  const id = useId()
  const update = (i: number, m: Mount) => onChange(mounts.map((x, j) => (j === i ? m : x)))
  // the server's volumes, any project's: to pick from, and to tell a new volume from one that exists
  const volumes = useQuery(trpc.volumes.list.queryOptions())
  // a walk of every volume's folder: only once a volume list was opened
  const [sizesWanted, setSizesWanted] = useState(false)
  const sizes = useQuery({ ...trpc.volumes.sizes.queryOptions(undefined, UNBATCHED), enabled: sizesWanted })
  const ctx: PickerContext = { serviceId, projectSlug }
  return (
    // @container: the editor sits in the service sheet and in the new-service dialog, which differ in width
    <div className="@container space-y-2">
      {/* a loss to know of, so it is said while there is no mount */}
      {mounts.length === 0 && (
        <EmptyHint>Nothing is mounted: files the container writes are lost on the next deploy.</EmptyHint>
      )}
      {mounts.length > 0 && (
        // the column headings repeat the rows' accessible names, so screen readers skip them
        <div aria-hidden="true" className={`${ROW_GRID} hidden px-3 text-muted-foreground text-xs @xl:grid`}>
          <span className="col-start-2">Volume or host folder</span>
          <span className="col-start-4">Path in the container</span>
          <span className="col-start-5">Read-only</span>
        </div>
      )}
      {mounts.map((m, i) => (
        <MountRow
          // biome-ignore lint/suspicious/noArrayIndexKey: editable list without ids
          key={i}
          id={`${id}-${i}`}
          mount={m}
          onChange={(next) => update(i, next)}
          onRemove={() => onChange(mounts.filter((_, j) => j !== i))}
          volumes={volumes.data}
          volumesLoading={volumes.isPending}
          volumesError={volumes.error ? errorMessage(volumes.error) : null}
          sizes={sizes.data}
          onVolumeList={() => setSizesWanted(true)}
          ctx={ctx}
        />
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Button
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
  onChange,
  onRemove,
  volumes,
  volumesLoading,
  volumesError,
  sizes,
  onVolumeList,
  ctx,
}: {
  id: string
  mount: Mount
  onChange: (m: Mount) => void
  onRemove: () => void
  volumes: readonly PickerVolume[] | undefined
  volumesLoading: boolean
  volumesError: string | null
  sizes: Readonly<Record<string, VolumeSize>> | undefined
  onVolumeList: () => void
  ctx: PickerContext
}) {
  // while the field has the focus, a name that is still the start of a suggestion is not called missing
  const [typing, setTyping] = useState(false)
  const folder = useHostFolderCheck(m.type === 'bind' ? m.source : '', typing)
  const captions: CaptionLine[] =
    m.type === 'volume' ? volumeCaption({ volume: m.volume, volumes, sizes, ctx }) : folderCaption(folder)
  const source = 'col-start-2 row-start-1 w-full'
  // the lines under the row describe its source field to a screen reader too
  const captionId = (n: number) => `${id}-caption-${n}`
  const describedBy = captions.map((_, n) => captionId(n)).join(' ') || undefined
  return (
    <div className={`${ROW_GRID} grid rounded-lg border bg-card/40 px-3 py-2.5`}>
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
          invalid={m.volume !== '' && !SLUG_RE.test(m.volume)}
          describedBy={describedBy}
          onListOpen={onVolumeList}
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
        />
      )}
      <span className="hidden text-center text-muted-foreground @xl:col-start-3 @xl:row-start-1 @xl:block">
        →
      </span>
      <Input
        className="col-[2/-1] row-start-2 h-8 w-full font-mono @xl:col-[4/5] @xl:row-start-1"
        aria-label="Path in the container"
        placeholder="/var/lib/app"
        value={m.target}
        aria-invalid={m.target !== '' && !absolute(m.target)}
        onChange={(e) => onChange({ ...m, target: e.target.value.trim() })}
      />
      <div className="col-start-3 row-start-1 flex items-center gap-1.5 @xl:col-start-5">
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
        size="icon-sm"
        variant="ghost"
        className="col-start-4 row-start-1 text-muted-foreground @xl:col-start-6"
        onClick={onRemove}
        title="Remove mount"
      >
        <Trash2 />
      </Button>
      {captions.map((c, n) => (
        <span key={c.text} id={captionId(n)} className={cn('col-[2/-1] text-[11px]', TONE[c.tone])}>
          {c.text}
        </span>
      ))}
    </div>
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
