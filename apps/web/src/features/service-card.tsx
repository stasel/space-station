import {
  DEPLOYMENT_STATUS_META,
  type DeploymentStatus,
  IN_PROGRESS_DEPLOYMENT,
  shortSha,
} from '@space-station/shared'
import { ExternalLink, GitCommitHorizontal, HardDrive, Plug } from 'lucide-react'
import { useLayoutEffect, useRef } from 'react'
import { pageHeading } from '@/components/page'
import { DriftBadge, ServiceStatusBadge } from '@/components/status'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { ShownSource } from '@/features/reference-text'
import { type OnDuplicated, useRunningControl, useServiceActions } from '@/features/service-actions'
import { ServiceCardMenu } from '@/features/service-card-menu'
import { UpdateArrows } from '@/features/update-arrows'
import { openMenuFromKeyboard } from '@/hooks/use-menu-actions'
import { previousRuns, shownDrift } from '@/lib/down'
import { timeAgo } from '@/lib/format'
import { ServiceIcon } from '@/lib/icons'
import { CONTROL_RUNNING } from '@/lib/service-actions'
import type { ServiceTab } from '@/lib/service-tabs'
import type { RouterOutputs } from '@/lib/trpc'
import { cn } from '@/lib/utils'

export type ServiceCardData = RouterOutputs['projects']['get']['services'][number]

/**
 * A service on the project canvas: a button that opens its sheet, with its context menu
 * (features/service-card-menu.tsx). A control running on the service shows on the card while it runs, whether its
 * menu or the sheet started it (useRunningControl), and the menu's controls wait for it.
 */
export function ServiceCard({
  s,
  selected,
  onOpen,
  onDuplicated,
}: {
  s: ServiceCardData
  selected: boolean
  /** Opens the service's sheet, on General or on this tab. */
  onOpen: (tab?: ServiceTab) => void
  /** Its menu staged a copy of the service: the copy's slug. */
  onDuplicated: OnDuplicated
}) {
  const ref = useRef<HTMLButtonElement>(null)
  const actions = useServiceActions(s.id)
  const pending = useRunningControl(s.id)
  // A card that goes while it has the focus (a new service removed from its menu, a deletion deployed in another tab)
  // hands it to the project's heading, rather than leave it on <body>, from where the next Tab would start over at the
  // sidebar. The cleanup of a layout effect runs before React takes the card out of the page, so it still knows.
  useLayoutEffect(() => {
    const card = ref.current
    return () => {
      if (!card || document.activeElement !== card) return
      queueMicrotask(() => {
        const now = document.activeElement
        if (!now || now === document.body) pageHeading()?.focus({ preventScroll: true })
      })
    }
  }, [])
  const latest = s.latestDeployment
  const latestStatus = latest?.status as DeploymentStatus | undefined
  const inProgress = latestStatus ? IN_PROGRESS_DEPLOYMENT.has(latestStatus) : false
  const latestFailed = latestStatus === 'failed' && s.status !== 'failed'
  const drifted = shownDrift(s).length
  // no edit of its own: the next deploy of the project redeploys it for its resolved variables
  const redeployOnly = s.redeployStaged && !s.staged && !s.isNew && !s.pendingDelete
  return (
    <ServiceCardMenu
      service={s}
      actions={actions}
      pending={pending}
      card={() => ref.current}
      onOpen={onOpen}
      onDuplicated={onDuplicated}
    >
      <button
        ref={ref}
        type="button"
        onClick={() => onOpen()}
        onKeyDown={openMenuFromKeyboard}
        className={cn(
          // the canvas lets the pointer through to its menu around the cards (pages/project.tsx)
          'pointer-events-auto-unless-modal group relative flex w-64 flex-col gap-3 rounded-xl border bg-card p-4 text-left shadow-sm transition-all',
          'hover:border-primary/40 hover:shadow-md hover:shadow-primary/5 focus-visible:outline-2 focus-visible:outline-ring',
          // its menu is open
          'data-[state=open]:border-primary/40 data-[state=open]:shadow-md',
          selected && 'border-primary/60 ring-1 ring-primary/40',
          (s.staged || s.isNew || redeployOnly) && !s.pendingDelete && 'border-staged/60 border-dashed',
          s.pendingDelete && 'border-destructive/50 border-dashed opacity-70',
        )}
      >
        {(s.staged || s.pendingDelete || s.isNew) && (
          <span
            className={cn(
              'absolute -top-2.5 right-3 rounded-full border px-2 py-px font-medium text-[10px] uppercase tracking-wide',
              s.pendingDelete
                ? 'border-destructive/40 bg-background text-destructive'
                : 'border-staged/40 bg-background text-staged',
            )}
          >
            {s.pendingDelete ? 'Delete staged' : s.isNew ? 'New · staged' : 'Changes staged'}
          </span>
        )}
        {redeployOnly && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="absolute -top-2.5 right-3 rounded-full border border-sky-400/40 bg-background px-2 py-px font-medium text-[10px] text-sky-400 uppercase tracking-wide">
                Redeploy staged
              </span>
            </TooltipTrigger>
            <TooltipContent>
              What its variables, image name or mounts resolve to changes (a shared or referenced variable):
              the next deploy of the project redeploys it
            </TooltipContent>
          </Tooltip>
        )}
        <div className="flex items-center gap-3">
          <ServiceIcon icon={s.icon} seed={s.slug} color={s.iconColor} />
          <div className="min-w-0 flex-1">
            <div className={cn('truncate font-medium', s.pendingDelete && 'line-through')}>{s.name}</div>
            <ShownSource
              source={s.source}
              template={s.sourceTemplate}
              className="block truncate font-mono text-muted-foreground text-xs"
            />
          </div>
        </div>

        <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <ServiceStatusBadge status={s.status} />
          <UpdateArrows update={s.update} />
          {drifted > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex">
                  <DriftBadge count={drifted} />
                </span>
              </TooltipTrigger>
              <TooltipContent>
                The running container differs from its deployment. Open the service to see how.
              </TooltipContent>
            </Tooltip>
          )}
          {s.deployedAt && !inProgress && (
            <span className="text-muted-foreground">· {timeAgo(s.deployedAt)}</span>
          )}
          {inProgress && latest && <span className="text-muted-foreground">#{latest.seq}</span>}
          {pending && (
            <span className="inline-flex items-center gap-1 text-muted-foreground">
              <Spinner className="size-3" />
              {CONTROL_RUNNING[pending]}
            </span>
          )}
          {latestFailed && latest && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="text-destructive">
                  · #{latest.seq} {DEPLOYMENT_STATUS_META.failed.label.toLowerCase()}
                </span>
              </TooltipTrigger>
              <TooltipContent>
                {previousRuns(s.status)
                  ? 'The latest deployment failed; the previous one keeps running'
                  : `Deployment #${latest.seq} failed`}
              </TooltipContent>
            </Tooltip>
          )}
        </div>

        {(s.urls.length > 0 || s.hostPorts.length > 0 || s.volumes > 0 || s.gitSha) && (
          <div className="flex flex-wrap items-center gap-1.5 border-t pt-3 text-muted-foreground text-xs">
            {s.urls.slice(0, 1).map((u) => (
              <a
                key={u}
                href={u}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => e.stopPropagation()}
                // The browser's own menu (open in a new tab, copy the address), not the card's. A right click is a
                // contextmenu event; a long press on a touch screen is a pointerdown first, which starts the card
                // menu's timer (iOS fires no contextmenu event for one at all), and its callout is the link's own,
                // which the card's menu turns off for everything in the card
                onContextMenu={(e) => e.stopPropagation()}
                onPointerDown={(e) => {
                  if (e.pointerType !== 'mouse') e.stopPropagation()
                }}
                style={{ WebkitTouchCallout: 'default' }}
                className="inline-flex max-w-full items-center gap-1 truncate rounded-md px-1 py-0.5 text-foreground/85 hover:bg-muted hover:text-foreground"
              >
                <ExternalLink className="size-3 shrink-0" />
                <span className="truncate">{u.replace(/^https?:\/\//, '')}</span>
              </a>
            ))}
            {s.urls.length > 1 && <span>+{s.urls.length - 1}</span>}
            {s.hostPorts.map((p) => (
              <Tooltip key={`${p.port}/${p.protocol}`}>
                <TooltipTrigger asChild>
                  <span className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-mono">
                    <Plug className="size-3" />:{p.port}
                    {p.protocol === 'udp' && '/udp'}
                  </span>
                </TooltipTrigger>
                <TooltipContent>Published on the host</TooltipContent>
              </Tooltip>
            ))}
            {s.volumes > 0 && (
              <span className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5">
                <HardDrive className="size-3" />
                {s.volumes}
              </span>
            )}
            {s.gitSha && (
              <span className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-mono">
                <GitCommitHorizontal className="size-3" />
                {shortSha(s.gitSha)}
              </span>
            )}
          </div>
        )}
      </button>
    </ServiceCardMenu>
  )
}
