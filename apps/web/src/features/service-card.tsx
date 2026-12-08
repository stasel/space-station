import {
  DEPLOYMENT_STATUS_META,
  type DeploymentStatus,
  IN_PROGRESS_DEPLOYMENT,
  shortSha,
} from '@space-station/shared'
import { ExternalLink, GitCommitHorizontal, HardDrive, Plug } from 'lucide-react'
import { DriftBadge, ServiceStatusBadge } from '@/components/status'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { timeAgo } from '@/lib/format'
import { ServiceIcon } from '@/lib/icons'
import type { RouterOutputs } from '@/lib/trpc'
import { cn } from '@/lib/utils'

export type ServiceCardData = RouterOutputs['projects']['get']['services'][number]

export function ServiceCard({
  s,
  selected,
  onOpen,
}: {
  s: ServiceCardData
  selected: boolean
  onOpen: () => void
}) {
  const latest = s.latestDeployment
  const latestStatus = latest?.status as DeploymentStatus | undefined
  const inProgress = latestStatus ? IN_PROGRESS_DEPLOYMENT.has(latestStatus) : false
  const latestFailed = latestStatus === 'failed' && s.status !== 'failed'
  // no edit of its own: the next deploy of the project redeploys it for its resolved variables
  const redeployOnly = s.redeployStaged && !s.staged && !s.isNew && !s.pendingDelete
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        'group relative flex w-full flex-col gap-3 rounded-xl border bg-card p-4 text-left shadow-sm transition-all',
        'hover:border-primary/40 hover:shadow-md hover:shadow-primary/5 focus-visible:outline-2 focus-visible:outline-ring',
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
            Its resolved variables change (shared or referenced variables): the next deploy of the project
            redeploys it
          </TooltipContent>
        </Tooltip>
      )}
      <div className="flex items-center gap-3">
        <ServiceIcon icon={s.icon} seed={s.slug} />
        <div className="min-w-0 flex-1">
          <div className={cn('truncate font-medium', s.pendingDelete && 'line-through')}>{s.name}</div>
          <div className="truncate font-mono text-muted-foreground text-xs">{s.source}</div>
        </div>
      </div>

      <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <ServiceStatusBadge status={s.status} />
        {s.drift && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex">
                <DriftBadge count={s.drift.items.length} />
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
        {latestFailed && latest && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="text-destructive">
                · #{latest.seq} {DEPLOYMENT_STATUS_META.failed.label.toLowerCase()}
              </span>
            </TooltipTrigger>
            <TooltipContent>The latest deployment failed; the previous one keeps running</TooltipContent>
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
  )
}
