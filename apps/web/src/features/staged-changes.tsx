import type { DeployStrategy, SpecChange } from '@space-station/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ArrowRight, CircleAlert, Rocket, TriangleAlert, Undo2, Zap } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog, InfoTip, Loading } from '@/components/common'
import { pageHeading } from '@/components/page'
import { TonePill } from '@/components/status'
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
import { Kbd } from '@/components/ui/kbd'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { type ResolveTarget, useResolvedReferences, WrittenText } from '@/features/reference-text'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { plural } from '@/lib/format'
import { toastError } from '@/lib/toast-error'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { cn, IS_MAC } from '@/lib/utils'

type Summary = RouterOutputs['changes']['summary']
type Item = Summary['items'][number]

const STRATEGY: Record<
  DeployStrategy,
  { label: string; hint: string; tone: 'success' | 'info' | 'warning' }
> = {
  live: { label: 'Live', hint: 'Applied to the running container without a restart', tone: 'success' },
  'start-first': {
    label: 'Start first',
    hint: 'The new container starts next to the old one and takes over once it is healthy: no downtime',
    tone: 'info',
  },
  recreate: {
    label: 'Recreate',
    hint: 'The old container stops before the new one starts: brief downtime. Host ports, mounts, devices, GPUs, privileged mode or host networking rule out running both, as does an old one that is not running',
    tone: 'warning',
  },
}

/** Why a service with no change of its own is redeployed. */
const REDEPLOY_WHY =
  "A variable it references changed (a shared, server-wide or another service's one), so what its variables, image name or mounts resolve to changes."

const KIND_LABEL: Record<Item['kind'], string> = {
  create: 'New service',
  update: 'Update',
  delete: 'Delete',
  redeploy: 'Redeploy',
}

/** Floating bar at the bottom of the project canvas while something is staged. */
export function StagedBar({
  projectId,
  count,
  errors,
  onReview,
}: {
  projectId: string
  count: number
  errors: number
  onReview: () => void
}) {
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const discard = useMutation(
    trpc.changes.discard.mutationOptions({
      onSuccess: () => {
        setConfirmDiscard(false)
        toast.success('Staged changes discarded')
      },
      onError: (e) => toastError(e),
    }),
  )
  if (count === 0) {
    // an open confirm goes with what it was about (another tab deployed it), not back up with the next staged change
    if (confirmDiscard) setConfirmDiscard(false)
    return null
  }
  return (
    <>
      <div className="pointer-events-none sticky bottom-6 z-10 mt-8 flex justify-center">
        {/* clickable again, but not under an open menu: a click that closes the menu stops there. Where it has no room
            for one row (a phone), the buttons go below the counts */}
        <div className="pointer-events-auto-unless-modal flex flex-wrap items-center justify-center gap-x-3 rounded-3xl border border-staged/40 bg-popover/95 py-1.5 pr-1.5 pl-4 shadow-lg shadow-staged/10 backdrop-blur animate-in fade-in slide-in-from-bottom-4">
          <div className="flex items-center gap-3">
            <span className="relative flex size-2">
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-staged opacity-60" />
              <span className="relative inline-flex size-2 rounded-full bg-staged" />
            </span>
            <span className="font-medium text-sm">{plural(count, 'staged change')}</span>
            {errors > 0 && (
              <span className="inline-flex items-center gap-1 text-destructive text-xs">
                <CircleAlert className="size-3.5" />
                {plural(errors, 'problem')}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3">
            <Button
              size="sm"
              variant="ghost"
              className="rounded-full"
              onClick={() => setConfirmDiscard(true)}
            >
              Discard
            </Button>
            <Button size="sm" className="rounded-full bg-staged hover:bg-staged/85" onClick={onReview}>
              <Rocket />
              Review &amp; deploy
            </Button>
          </div>
        </div>
      </div>
      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title="Discard all staged changes?"
        description="New services that were never deployed are removed. Running services are not touched."
        confirmLabel="Discard all"
        pending={discard.isPending}
        onConfirm={() => discard.mutate({ projectId })}
      />
    </>
  )
}

export function ReviewDialog({
  projectId,
  open,
  onOpenChange,
  onDeployed,
}: {
  projectId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onDeployed: () => void
}) {
  const summary = useQuery({
    ...trpc.changes.summary.queryOptions({ projectId }),
    enabled: open,
    staleTime: 0,
  })
  const deploy = useMutation(
    trpc.changes.deploy.mutationOptions({
      onSuccess: (r) => {
        toast.success(
          r.deploymentIds.length
            ? `Deploying ${plural(r.deploymentIds.length, 'service')}`
            : 'Changes applied',
        )
        for (const e of r.deleteErrors) toast.error(`Could not delete ${e}`)
        // its deletion was taken back while the changes were applied
        for (const c of r.keptClashes) toast.error(`Kept ${c}`)
        // the service is gone in both cases; only the volume is left
        for (const v of r.volumeErrors)
          toast.error(`Deleted ${v.service}, but could not remove its volume ${v.volume}`)
        for (const v of r.keptVolumes) toast.info(`Deleted ${v.service} and kept its volume ${v.volume}`)
        onDeployed()
      },
    }),
  )
  const discardShared = useMutation(
    trpc.changes.discardShared.mutationOptions({ onError: (e) => toastError(e) }),
  )
  const data = summary.data
  const problems = data ? data.errors.length + data.items.reduce((n, i) => n + i.errors.length, 0) : 0
  const empty = data && data.items.length === 0 && data.shared.length === 0
  // the server deploys what is staged when the request arrives: only deploy from a summary that is up to date
  // (a reopened dialog shows the cached one while it refetches)
  const canDeploy =
    !!data && !summary.isFetching && !summary.error && !empty && problems === 0 && !deploy.isPending

  const resetDeploy = deploy.reset
  useEffect(() => {
    if (open) resetDeploy()
  }, [open, resetDeploy])

  const content = useRef<HTMLDivElement>(null)
  // The review has no trigger of its own: closing it gives the focus back to what opened it (the top bar's pill, the
  // bottom bar, the service sheet), or to what had it before the command palette when the palette opened it
  // (handOnOpener). When that is gone by then (the bar after a deploy, a palette entry that navigated here), to the
  // project's heading, never to <body>, from where the next Tab would start over at the sidebar.
  const returnFocus = useReturnFocus(pageHeading)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={content}
        className="flex max-h-[min(860px,92vh)] flex-col gap-0 p-0 sm:max-w-3xl"
        // The focus starts on the dialog itself, not on its first button (an item's Discard): Enter does nothing
        // there, and Cmd+Enter deploys. Tab goes on to the items and the footer.
        onOpenAutoFocus={(e) => {
          returnFocus.onOpenAutoFocus()
          e.preventDefault()
          content.current?.focus()
        }}
        onFocusCapture={returnFocus.onFocusCapture}
        onCloseAutoFocus={returnFocus.onCloseAutoFocus}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && canDeploy) deploy.mutate({ projectId })
        }}
      >
        <DialogHeader className="border-b p-5">
          <DialogTitle>Review staged changes</DialogTitle>
          {/* the dialog's accessible description; on screen the list and the Deploy button say it */}
          <DialogDescription className="sr-only">
            Deploying applies everything below. Services that others reference deploy first; each one rolls
            back on its own if its health check fails.
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          {!data ? (
            summary.error ? (
              <Alert variant="destructive">
                <CircleAlert />
                <AlertTitle>Could not load the changes</AlertTitle>
                <AlertDescription>{errorMessage(summary.error)}</AlertDescription>
              </Alert>
            ) : (
              <Loading />
            )
          ) : summary.error ? (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertTitle>Could not load the changes</AlertTitle>
              <AlertDescription>{errorMessage(summary.error)}</AlertDescription>
            </Alert>
          ) : empty ? (
            <p className="py-10 text-center text-muted-foreground text-sm">Nothing is staged.</p>
          ) : (
            <>
              {data.errors.length > 0 && (
                <Alert variant="destructive">
                  <CircleAlert />
                  <AlertTitle>Fix these before deploying</AlertTitle>
                  <AlertDescription>
                    <ul className="list-disc pl-4">
                      {data.errors.map((e) => (
                        <li key={e}>{e}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}
              {data.warnings.length > 0 && (
                <Alert>
                  <TriangleAlert />
                  <AlertTitle>Variables that no longer resolve</AlertTitle>
                  <AlertDescription>
                    <p>These services are not redeployed now. Fix them before their next deploy.</p>
                    <ul className="list-disc pl-4">
                      {data.warnings.map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}
              {data.shared.length > 0 && (
                <ItemBlock
                  title="Shared variables"
                  badge={<TonePill tone="staged">Project</TonePill>}
                  action={
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={discardShared.isPending || deploy.isPending}
                      onClick={() => discardShared.mutate({ projectId })}
                    >
                      <Undo2 />
                      Discard
                    </Button>
                  }
                >
                  <ChangeList changes={data.shared} target={{ kind: 'shared', projectId }} />
                  <p className="mt-2 text-muted-foreground text-xs">
                    Services that reference these variables are redeployed.
                  </p>
                </ItemBlock>
              )}
              {data.items.map((item) => (
                <ReviewItem key={`${item.kind}-${item.serviceId}`} item={item} deploying={deploy.isPending} />
              ))}
            </>
          )}
          {deploy.error && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertTitle>Deploy refused</AlertTitle>
              <AlertDescription className="whitespace-pre-line">
                {errorMessage(deploy.error)}
              </AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter className="m-0 border-t p-4">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          {/* the shortcut is the button's hover text, not a line in the footer: Cmd+Enter on a Mac, Ctrl+Enter
              elsewhere (the dialog takes both) */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                className="bg-staged hover:bg-staged/85"
                disabled={!canDeploy}
                aria-keyshortcuts={IS_MAC ? 'Meta+Enter' : 'Control+Enter'}
                onClick={() => deploy.mutate({ projectId })}
              >
                {deploy.isPending ? <Spinner /> : <Rocket />}
                {problems > 0
                  ? `${plural(problems, 'problem')} to fix`
                  : `Deploy ${data ? plural(data.count, 'change') : ''}`}
              </Button>
            </TooltipTrigger>
            <TooltipContent className="flex items-center gap-1">
              <Kbd>{IS_MAC ? '⌘' : 'Ctrl'}</Kbd>
              <Kbd>Enter</Kbd>
            </TooltipContent>
          </Tooltip>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** `deploying`: the deploy was sent, so nothing listed can be taken back here (the deletes run before it answers). */
function ReviewItem({ item, deploying }: { item: Item; deploying: boolean }) {
  const discard = useMutation(trpc.services.discard.mutationOptions({ onError: (e) => toastError(e) }))
  const undelete = useMutation(trpc.services.unstageDelete.mutationOptions({ onError: (e) => toastError(e) }))
  // a new service, or one without a running deployment, has no old container to start next to or to stop (null)
  const strategy = item.strategy && item.kind !== 'create' ? STRATEGY[item.strategy] : null
  return (
    <ItemBlock
      title={item.name}
      subtitle={item.slug}
      danger={item.kind === 'delete'}
      badge={
        <>
          {item.kind === 'redeploy' ? (
            // why it redeploys with no change of its own: on demand, behind an info button a tap or the keyboard opens
            <>
              <TonePill tone="info">{KIND_LABEL.redeploy}</TonePill>
              <InfoTip label="About Redeploy" text={REDEPLOY_WHY} />
            </>
          ) : (
            <TonePill tone={item.kind === 'delete' ? 'danger' : 'staged'}>{KIND_LABEL[item.kind]}</TonePill>
          )}
          {strategy && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span>
                  <TonePill tone={strategy.tone}>
                    {item.strategy === 'live' && <Zap className="size-3" />}
                    {strategy.label}
                  </TonePill>
                </span>
              </TooltipTrigger>
              <TooltipContent className="max-w-xs">{strategy.hint}</TooltipContent>
            </Tooltip>
          )}
        </>
      }
      action={
        item.kind === 'redeploy' ? null : (
          <Button
            size="xs"
            variant="ghost"
            disabled={deploying || discard.isPending || undelete.isPending}
            onClick={() =>
              item.kind === 'delete'
                ? undelete.mutate({ id: item.serviceId })
                : discard.mutate({ id: item.serviceId })
            }
          >
            <Undo2 />
            {item.kind === 'delete' ? 'Keep service' : 'Discard'}
          </Button>
        )
      }
    >
      {item.kind === 'redeploy' && item.stopped && (
        <p className="mb-2 text-muted-foreground text-xs">
          The service is stopped and stays stopped: it gets these values when you start it.
        </p>
      )}
      {item.kind === 'update' && item.stopped && (
        <p className="mb-2 text-warning text-xs">
          The service is stopped: deploying these changes starts it.
        </p>
      )}
      {/* a new service lists what it is created with, all of it needing the new container; a deleted one goes */}
      <ChangeList
        changes={item.changes}
        impact={item.kind !== 'create' && item.kind !== 'delete'}
        target={item.kind === 'delete' ? null : { kind: 'service', serviceId: item.serviceId }}
      />
      {item.withVolumes && (
        <p className="mt-2 text-destructive text-xs">
          Its volumes and their folders are deleted too, except any that another service still mounts. Their
          data cannot be recovered.
        </p>
      )}
      {item.warnings.length > 0 && (
        <ul className="mt-3 space-y-1">
          {item.warnings.map((w) => (
            <li
              key={w.message}
              className={cn(
                'flex items-start gap-1.5 text-xs',
                w.level === 'danger' ? 'text-destructive' : 'text-warning',
              )}
            >
              <TriangleAlert className="mt-px size-3.5 shrink-0" />
              {w.message}
            </li>
          ))}
        </ul>
      )}
      {item.errors.length > 0 && (
        <ul className="mt-3 space-y-1">
          {item.errors.map((e) => (
            <li key={e} className="flex items-start gap-1.5 text-destructive text-xs">
              <CircleAlert className="mt-px size-3.5 shrink-0" />
              {e}
            </li>
          ))}
        </ul>
      )}
    </ItemBlock>
  )
}

function ItemBlock({
  title,
  subtitle,
  badge,
  action,
  danger,
  children,
}: {
  title: string
  subtitle?: string
  badge?: React.ReactNode
  action?: React.ReactNode
  danger?: boolean
  children: React.ReactNode
}) {
  return (
    <section className={cn('rounded-lg border bg-card/50', danger && 'border-destructive/30')}>
      <header className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5">
        <span className="font-medium text-sm">{title}</span>
        {subtitle && <span className="font-mono text-muted-foreground text-xs">{subtitle}</span>}
        <span className="flex items-center gap-1.5">{badge}</span>
        <span className="ml-auto">{action}</span>
      </header>
      <div className="px-4 py-3">{children}</div>
    </section>
  )
}

/** `impact`: tag each change as live or restart. */
/**
 * A list of setting changes, each as written: the text is the edit (a value that resolves the same before and after
 * would read as no change). References show as chips; with `target`, those of the new values show what they resolve
 * to on hover, as the next deploy gets them.
 */
export function ChangeList({
  changes,
  impact = true,
  target = null,
}: {
  changes: SpecChange[]
  impact?: boolean
  /** Where the new values resolve: the service, or the project's shared variables. */
  target?: ResolveTarget | null
}) {
  const resolved = useResolvedReferences(
    target,
    changes.map((c) => (c.kind === 'removed' ? null : c.after)),
  )
  if (changes.length === 0) return <p className="text-muted-foreground text-xs">No setting changes.</p>
  return (
    <ul className="divide-y divide-border/60">
      {changes.map((c, i) => (
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: a read-only list rebuilt as a whole, never reordered
          key={i}
          className={cn(
            'grid items-start gap-3 py-1.5 text-xs',
            impact ? 'grid-cols-[minmax(0,11rem)_1fr_auto]' : 'grid-cols-[minmax(0,11rem)_1fr]',
          )}
        >
          <span className="break-words text-muted-foreground">{c.label}</span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5 font-mono">
            {c.before !== null && c.kind !== 'added' && (
              <span
                className={cn(
                  'break-all',
                  c.kind === 'removed'
                    ? 'text-destructive line-through'
                    : 'text-muted-foreground line-through decoration-muted-foreground/40',
                )}
              >
                {c.before ? <WrittenText value={c.before} /> : '""'}
              </span>
            )}
            {c.kind === 'changed' && c.before !== null && (
              <ArrowRight className="size-3 shrink-0 text-muted-foreground" />
            )}
            {c.after !== null && c.kind !== 'removed' && (
              <span className="break-all text-success">
                {c.after ? <WrittenText value={c.after} resolved={resolved} /> : '""'}
              </span>
            )}
          </span>
          {impact && (
            <span
              className={cn(
                'rounded px-1.5 py-px text-[10px] uppercase tracking-wide',
                c.impact === 'live' ? 'bg-success/10 text-success' : 'bg-muted text-muted-foreground',
              )}
            >
              {c.impact === 'live' ? 'live' : 'restart'}
            </span>
          )}
        </li>
      ))}
    </ul>
  )
}
