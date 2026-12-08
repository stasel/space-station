import { type Mount, SLUG_RE } from '@space-station/shared'
import { FolderOpen, HardDrive, Plus, Trash2 } from 'lucide-react'
import { useId } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'

const ABS = /^\/[^\0]*$/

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
    <div className="space-y-2">
      {mounts.length === 0 && (
        <p className="rounded-lg border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
          Nothing is mounted. Files written inside the container are lost on the next deploy.
        </p>
      )}
      {mounts.map((m, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: editable list without ids
        <div key={i} className="flex flex-wrap items-center gap-2 rounded-lg border bg-card/40 px-3 py-2.5">
          {m.type === 'volume' ? (
            <HardDrive className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <FolderOpen className="size-4 shrink-0 text-muted-foreground" />
          )}
          {m.type === 'volume' ? (
            <div className="flex flex-col gap-0.5">
              <Input
                className="h-8 w-44 font-mono"
                aria-label="Volume name"
                placeholder="data"
                value={m.volume}
                aria-invalid={m.volume !== '' && !SLUG_RE.test(m.volume)}
                onChange={(e) => update(i, { ...m, volume: e.target.value.trim().toLowerCase() })}
              />
              <span className="pl-1 font-mono text-[11px] text-muted-foreground">
                volume {projectSlug}_{m.volume || '…'}
              </span>
              {m.volume && usersOf(m.volume).length > 0 && (
                <span className="max-w-44 pl-1 text-[11px] text-warning">
                  Already used by {usersOf(m.volume).join(', ')}: both read and write the same files
                </span>
              )}
            </div>
          ) : (
            <Input
              className="h-8 w-56 font-mono"
              aria-label="Host folder"
              placeholder="/srv/media"
              value={m.source}
              aria-invalid={m.source !== '' && !ABS.test(m.source)}
              onChange={(e) => update(i, { ...m, source: e.target.value.trim() })}
            />
          )}
          <span className="text-muted-foreground">→</span>
          <Input
            className="h-8 min-w-40 flex-1 font-mono"
            aria-label="Path in the container"
            placeholder="/var/lib/app"
            value={m.target}
            aria-invalid={m.target !== '' && !ABS.test(m.target)}
            onChange={(e) => update(i, { ...m, target: e.target.value.trim() })}
          />
          <div className="flex items-center gap-1.5">
            <Switch
              id={`${id}-ro-${i}`}
              checked={m.readOnly}
              onCheckedChange={(v) => update(i, { ...m, readOnly: v })}
            />
            <Label htmlFor={`${id}-ro-${i}`} className="font-normal text-muted-foreground text-xs">
              read-only
            </Label>
          </div>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="text-muted-foreground"
            onClick={() => onChange(mounts.filter((_, j) => j !== i))}
            title="Remove mount"
          >
            <Trash2 />
          </Button>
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
