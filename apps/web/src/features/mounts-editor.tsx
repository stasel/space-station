import { type Mount, SLUG_RE } from '@space-station/shared'
import { FolderOpen, HardDrive, Plus, Trash2 } from 'lucide-react'
import { useId } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'

const ABS = /^\/[^\0]*$/

/**
 * One grid for the heading and every row, so volumes and host folders line up whatever their captions. Narrow:
 * icon, source, read-only, remove, with the container path on its own line. From @xl (36rem): icon, source, arrow,
 * container path, read-only, remove on one line. Captions take the next free line from the second column.
 */
const ROW_GRID =
  'grid-cols-[1.25rem_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1.5 @xl:grid-cols-[1.25rem_minmax(0,14rem)_1rem_minmax(0,1fr)_auto_auto]'

export function mountsValid(mounts: Mount[]): boolean {
  return mounts.every(
    (m) =>
      ABS.test(m.target) &&
      !m.target.split('/').includes('..') &&
      (m.type === 'volume'
        ? SLUG_RE.test(m.volume)
        : ABS.test(m.source) && !m.source.split('/').includes('..')),
  )
}

export function MountsEditor({
  mounts,
  onChange,
  projectSlug,
  volumeUsers,
}: {
  mounts: Mount[]
  onChange: (m: Mount[]) => void
  projectSlug: string
  /** Docker volume name → the other services ("project/slug") that mount it (volumes.list). */
  volumeUsers?: ReadonlyMap<string, readonly string[]>
}) {
  // per editor: the new-service dialog's editor can be open over a service sheet's, and a label finds the first id
  const id = useId()
  const update = (i: number, m: Mount) => onChange(mounts.map((x, j) => (j === i ? m : x)))
  const usersOf = (volume: string) =>
    (volumeUsers?.get(`${projectSlug}_${volume}`) ?? []).map((u) => u.split('/').pop() ?? u)
  return (
    // @container: the editor sits in the service sheet and in the new-service dialog, which differ in width
    <div className="@container space-y-2">
      {mounts.length === 0 && (
        <p className="rounded-lg border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
          Nothing is mounted. Files written inside the container are lost on the next deploy.
        </p>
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
        // biome-ignore lint/suspicious/noArrayIndexKey: editable list without ids
        <div key={i} className={`${ROW_GRID} grid rounded-lg border bg-card/40 px-3 py-2.5`}>
          {m.type === 'volume' ? (
            <HardDrive className="col-start-1 row-start-1 size-4 text-muted-foreground" />
          ) : (
            <FolderOpen className="col-start-1 row-start-1 size-4 text-muted-foreground" />
          )}
          {m.type === 'volume' ? (
            <Input
              className="col-start-2 row-start-1 h-8 w-full font-mono"
              aria-label="Volume name"
              placeholder="data"
              value={m.volume}
              aria-invalid={m.volume !== '' && !SLUG_RE.test(m.volume)}
              onChange={(e) => update(i, { ...m, volume: e.target.value.trim().toLowerCase() })}
            />
          ) : (
            <Input
              className="col-start-2 row-start-1 h-8 w-full font-mono"
              aria-label="Host folder"
              placeholder="/srv/media"
              value={m.source}
              aria-invalid={m.source !== '' && !ABS.test(m.source)}
              onChange={(e) => update(i, { ...m, source: e.target.value.trim() })}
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
            aria-invalid={m.target !== '' && !ABS.test(m.target)}
            onChange={(e) => update(i, { ...m, target: e.target.value.trim() })}
          />
          <div className="col-start-3 row-start-1 flex items-center gap-1.5 @xl:col-start-5">
            <Switch
              id={`${id}-ro-${i}`}
              checked={m.readOnly}
              onCheckedChange={(v) => update(i, { ...m, readOnly: v })}
            />
            <Label
              htmlFor={`${id}-ro-${i}`}
              className="font-normal text-muted-foreground text-xs @xl:sr-only"
            >
              read-only
            </Label>
          </div>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="col-start-4 row-start-1 text-muted-foreground @xl:col-start-6"
            onClick={() => onChange(mounts.filter((_, j) => j !== i))}
            title="Remove mount"
          >
            <Trash2 />
          </Button>
          {m.type === 'volume' && (
            <span className="col-[2/-1] font-mono text-[11px] text-muted-foreground">
              volume {projectSlug}_{m.volume || '…'}
            </span>
          )}
          {m.type === 'volume' && m.volume && usersOf(m.volume).length > 0 && (
            <span className="col-[2/-1] text-[11px] text-warning">
              Already used by {usersOf(m.volume).join(', ')}: both read and write the same files
            </span>
          )}
        </div>
      ))}
      <div className="flex gap-2">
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
      </div>
    </div>
  )
}
