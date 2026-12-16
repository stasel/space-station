/**
 * The System page's Clean up: one row with what can be freed, "Clean up now", the last automatic run and the
 * Automatic switch, and the dialog the button opens. The dialog lists what the run would remove, grouped, with sizes,
 * and the two options that reach the whole Docker host (its build cache, its untagged images), unticked, each with
 * what it costs. The server checks every object again right before it removes it (engine/cleanup.ts), so the list
 * can be a little old. Texts are in lib/cleanup.ts.
 */
import { formatBytes } from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import { type ReactNode, useEffect, useId, useState } from 'react'
import { BlockedButton, InfoTip } from '@/components/common'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { useReturnFocus } from '@/hooks/use-return-focus'
import {
  type CleanupExtras,
  type CleanupImageLike,
  cleanupTotal,
  confirmBlocked,
  confirmLabel,
  extraAmount,
  extraUnavailable,
  imageGroups,
  imageLabel,
  lastRunText,
  openBlocked,
  outcomeText,
  ownCount,
  reclaimableText,
} from '@/lib/cleanup'
import { dateTime, timeAgo } from '@/lib/format'
import { toastError } from '@/lib/toast-error'
import { errorMessage, type RouterOutputs, trpc, UNBATCHED } from '@/lib/trpc'

type Preview = RouterOutputs['system']['cleanupPreview']
type Outcome = RouterOutputs['system']['cleanupRun']

/** The row. Without Docker there is nothing to list; the switch still works, as it is only a setting. */
export function CleanupRow({ docker }: { docker: boolean }) {
  const qc = useQueryClient()
  const autoId = useId()
  const notScheduledId = useId()
  const [open, setOpen] = useState(false)
  // it asks Docker for every image, container and network (and the build cache's size): not on each visit
  const preview = useQuery({
    ...trpc.system.cleanupPreview.queryOptions(undefined, UNBATCHED),
    enabled: docker,
    staleTime: 60_000,
  })
  const auto = useQuery(trpc.settings.autoCleanup.queryOptions())
  const setAuto = useMutation(
    trpc.settings.setAutoCleanup.mutationOptions({
      onSuccess: (r) => qc.setQueryData(trpc.settings.autoCleanup.queryKey(), r),
      onError: (e) => toastError(e),
    }),
  )
  const p = preview.data
  const last = p ? lastRunText(p.lastRun, timeAgo) : null
  // a development, test or smoke start never runs the automatic cleanup, whatever the switch says
  const notScheduled = auto.data?.scheduled === false
  return (
    <Card className="gap-0 p-4">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1">
          {!docker ? (
            <p className="text-muted-foreground text-sm">Docker is not reachable</p>
          ) : p ? (
            <p className="font-medium text-sm tabular-nums">{reclaimableText(p)}</p>
          ) : preview.error ? (
            <p className="text-destructive text-sm">{errorMessage(preview.error)}</p>
          ) : (
            <Skeleton className="h-5 w-32" />
          )}
          {last && p?.lastRun && (
            <p className="mt-0.5 text-muted-foreground text-xs" title={dateTime(p.lastRun.at)}>
              {last}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Switch
            id={autoId}
            checked={auto.data?.enabled ?? false}
            disabled={!auto.data || setAuto.isPending}
            aria-describedby={notScheduled ? notScheduledId : undefined}
            onCheckedChange={(enabled) => setAuto.mutate({ enabled })}
          />
          <Label htmlFor={autoId}>Automatic</Label>
        </div>
        <BlockedButton
          size="sm"
          variant="outline"
          blocked={openBlocked(p, { docker, failed: !!preview.error })}
          onClick={() => {
            // the dialog shows the list as it is now; the server checks each object again anyway
            void preview.refetch()
            setOpen(true)
          }}
        >
          <Trash2 />
          Clean up now
        </BlockedButton>
      </div>
      {/* states, shown while they hold: the dialog would list none of these images; no automatic run comes */}
      {p?.pulledImagesOff && <p className="mt-3 text-warning text-xs">{p.pulledImagesOff}</p>}
      {notScheduled && (
        <p id={notScheduledId} className="mt-3 text-muted-foreground text-xs">
          This start runs no automatic cleanup: a development start runs it only with
          SPACE_STATION_AUTO_CLEANUP=1.
        </p>
      )}
      {p && <CleanupDialog open={open} onOpenChange={setOpen} preview={p} />}
    </Card>
  )
}

/** The preview, the two options and the confirm button; after the run, the line it ended with. */
function CleanupDialog({
  open,
  onOpenChange,
  preview: p,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  preview: Preview
}) {
  const qc = useQueryClient()
  const returnFocus = useReturnFocus()
  const [extras, setExtras] = useState<CleanupExtras>({ buildCache: false, untagged: false })
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  // each opening starts unticked, with the list
  useEffect(() => {
    if (open) {
      setExtras({ buildCache: false, untagged: false })
      setOutcome(null)
    }
  }, [open])
  const run = useMutation(
    trpc.system.cleanupRun.mutationOptions({
      onSuccess: (o) => {
        setOutcome(o)
        // the live updates do this too; a page that missed the change still shows what is left
        for (const queryKey of [
          trpc.system.cleanupPreview.queryKey(),
          trpc.system.diskUsage.queryKey(),
          ['audit-log'],
        ])
          void qc.invalidateQueries({ queryKey })
      },
      onError: (e) => toastError(e),
    }),
  )
  const groups = imageGroups(p)
  const total = cleanupTotal(p, extras)
  const blocked = confirmBlocked(p, extras)
  const confirm = () =>
    run.mutate({
      buildCache: extras.buildCache && !extraUnavailable(p, 'buildCache'),
      // the ids this dialog showed: the server removes only those that are still untagged and unused
      untagged: extras.untagged && !extraUnavailable(p, 'untagged') ? p.untagged.images.map((i) => i.id) : [],
    })
  return (
    <AlertDialog open={open} onOpenChange={(o) => !run.isPending && onOpenChange(o)}>
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg" {...returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Clean up now</AlertDialogTitle>
          {!outcome && (
            <AlertDialogDescription>
              Each one is checked again first: what a deployment started to use meanwhile is kept. Volumes are
              never removed.
            </AlertDialogDescription>
          )}
        </AlertDialogHeader>
        {outcome ? (
          <div className="space-y-2" role="status">
            <p className="text-sm">{outcomeText(outcome)}</p>
            {outcome.kept.length > 0 && (
              <ul className="list-disc space-y-0.5 pl-4 text-warning text-xs">
                {outcome.kept.map((k) => (
                  <li key={k}>{k}</li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <>
            <div className="max-h-72 space-y-3 overflow-y-auto rounded-lg border px-3 py-2">
              {ownCount(p) === 0 ? (
                <p className="py-1 text-muted-foreground text-xs">
                  Nothing of Space station's own to remove.
                </p>
              ) : (
                <>
                  <ImageGroup title="Pulled images unused for 7 days" images={groups.pulled} />
                  <ImageGroup title="Built images no deployment uses" images={groups.built} />
                  <ImageGroup
                    title="Older images"
                    info="Deployed before Space station kept track of the images it pulls. Nothing uses them and no rollback needs them. Only Clean up now removes them."
                    images={groups.backfill}
                  />
                  <Group
                    title="Helper containers"
                    aside={String(p.containers.length)}
                    count={p.containers.length}
                  >
                    {p.containers.map((c) => (
                      <Item
                        key={c.id}
                        name={c.name}
                        detail={`${c.volume ? `download helper of volume ${c.volume}` : 'helper'}, ${c.state}`}
                      />
                    ))}
                  </Group>
                  <Group
                    title="Networks left behind"
                    aside={String(p.networks.length)}
                    count={p.networks.length}
                  >
                    {p.networks.map((n) => (
                      <Item key={n.id} name={n.name} />
                    ))}
                  </Group>
                </>
              )}
            </div>
            {p.pulledImagesOff && <p className="text-warning text-xs">{p.pulledImagesOff}</p>}
            <div className="space-y-3">
              <Extra
                label="Build cache (whole Docker host)"
                amount={extraAmount(p.buildCache.size)}
                unavailable={extraUnavailable(p, 'buildCache')}
                warning="Every build on this server starts without a cache next time, not only Space station's."
                checked={extras.buildCache}
                onChange={(buildCache) => setExtras((x) => ({ ...x, buildCache }))}
              />
              <Extra
                label="Untagged images from other Docker work"
                // how many: the confirmation covers each image the server will remove
                amount={extraAmount(p.untagged.size, p.untagged.images.length)}
                unavailable={extraUnavailable(p, 'untagged')}
                warning="Images pulled by digest that no container uses are among them: whatever needs one pulls it again."
                checked={extras.untagged}
                onChange={(untagged) => setExtras((x) => ({ ...x, untagged }))}
              />
            </div>
          </>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={run.isPending}>{outcome ? 'Close' : 'Cancel'}</AlertDialogCancel>
          {!outcome && (
            <BlockedButton
              variant="destructive"
              blocked={blocked}
              // not `disabled` while it runs: that would drop the keyboard focus
              aria-disabled={run.isPending || undefined}
              className={run.isPending ? 'opacity-50' : undefined}
              onClick={() => !run.isPending && confirm()}
            >
              {run.isPending && <Spinner />}
              {confirmLabel(total)}
            </BlockedButton>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** A group of the preview: its title, its size or count beside it, and its objects. Nothing when it is empty. */
function Group({
  title,
  info,
  aside,
  count,
  children,
}: {
  title: string
  info?: string
  aside: string
  count: number
  children: ReactNode
}) {
  if (count === 0) return null
  return (
    <section aria-label={title}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <h3 className="font-medium text-xs">{title}</h3>
          {info && <InfoTip label={`About ${title}`} text={info} />}
        </div>
        <span className="text-muted-foreground text-xs tabular-nums">{aside}</span>
      </div>
      <ul className="mt-1 space-y-0.5">{children}</ul>
    </section>
  )
}

function ImageGroup({ title, info, images }: { title: string; info?: string; images: CleanupImageLike[] }) {
  return (
    <Group
      title={title}
      info={info}
      aside={formatBytes(images.reduce((a, i) => a + i.size, 0))}
      count={images.length}
    >
      {images.map((i) => (
        <Item
          key={i.id}
          name={imageLabel(i)}
          detail={
            i.source === 'built' ? (i.service ? `for ${i.service}` : 'for a deleted service') : undefined
          }
          size={i.size}
        />
      ))}
    </Group>
  )
}

function Item({ name, detail, size }: { name: string; detail?: string; size?: number }) {
  return (
    <li className="flex items-baseline justify-between gap-3 text-xs">
      <span className="min-w-0 truncate">
        <span className="font-mono">{name}</span>
        {detail && <span className="text-muted-foreground"> · {detail}</span>}
      </span>
      {size !== undefined && (
        <span className="shrink-0 text-muted-foreground tabular-nums">{formatBytes(size)}</span>
      )}
    </li>
  )
}

/** An option of the whole Docker host: unticked, with its size at most and what it costs, or why it is off. */
function Extra({
  label,
  amount,
  unavailable,
  warning,
  checked,
  onChange,
}: {
  label: string
  amount: string
  unavailable: string | null
  warning: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  const id = useId()
  return (
    <div className="flex items-start gap-2.5">
      <Checkbox
        id={id}
        className="mt-0.5"
        disabled={!!unavailable}
        checked={checked && !unavailable}
        aria-describedby={`${id}-note`}
        onCheckedChange={(v) => onChange(v === true)}
      />
      <div className="min-w-0 text-sm">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <Label htmlFor={id} className={unavailable ? 'text-muted-foreground' : undefined}>
            {label}
          </Label>
          {!unavailable && <span className="text-muted-foreground text-xs">{amount}</span>}
        </div>
        <p
          id={`${id}-note`}
          className={unavailable ? 'text-muted-foreground text-xs' : 'text-warning text-xs'}
        >
          {unavailable ?? warning}
        </p>
      </div>
    </div>
  )
}
