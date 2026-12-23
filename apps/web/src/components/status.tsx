import {
  DEPLOYMENT_STATUS_META,
  type DeploymentStatus,
  SERVICE_STATUS_META,
  type ServiceStatus,
  type Tone,
} from '@space-station/shared'
import { GitCompareArrows } from 'lucide-react'
import { cn } from '@/lib/utils'

const DOT: Record<Tone, string> = {
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-destructive',
  muted: 'bg-muted-foreground/50',
  info: 'bg-sky-400',
  staged: 'bg-staged',
}

const TEXT: Record<Tone, string> = {
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-destructive',
  muted: 'text-muted-foreground',
  info: 'text-sky-400',
  staged: 'text-staged',
}

const PILL: Record<Tone, string> = {
  success: 'bg-success/12 text-success border-success/25',
  warning: 'bg-warning/12 text-warning border-warning/25',
  danger: 'bg-destructive/12 text-destructive border-destructive/25',
  muted: 'bg-muted text-muted-foreground border-border',
  info: 'bg-sky-400/12 text-sky-400 border-sky-400/25',
  staged: 'bg-staged/15 text-staged border-staged/30',
}

export function Dot({ tone, pulse, className }: { tone: Tone; pulse?: boolean; className?: string }) {
  return (
    <span className={cn('relative inline-flex size-2 shrink-0', className)}>
      {pulse && (
        <span
          className={cn('absolute inline-flex size-full animate-ping rounded-full opacity-60', DOT[tone])}
        />
      )}
      <span className={cn('relative inline-flex size-2 rounded-full', DOT[tone])} />
    </span>
  )
}

/**
 * The mark of a project with staged changes, at the end of its line in a list of projects (the sidebar, the project
 * switcher, the command palette): a dot, and the words for screen readers.
 */
export function StagedMark() {
  return (
    <>
      <span aria-hidden className="ml-auto size-1.5 shrink-0 rounded-full bg-staged" />
      <span className="sr-only">(staged changes)</span>
    </>
  )
}

export function ServiceStatusBadge({ status, className }: { status: ServiceStatus; className?: string }) {
  const meta = SERVICE_STATUS_META[status]
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-xs', TEXT[meta.tone], className)}>
      <Dot tone={meta.tone} pulse={meta.pulse} />
      {meta.label}
    </span>
  )
}

export function DeploymentStatusPill({ status }: { status: DeploymentStatus }) {
  const meta = DEPLOYMENT_STATUS_META[status]
  return (
    <span
      className={cn(
        'inline-flex h-5 items-center gap-1.5 rounded-full border px-2 font-medium text-[11px] uppercase tracking-wide',
        PILL[meta.tone],
      )}
    >
      {meta.pulse && <Dot tone={meta.tone} pulse className="size-1.5" />}
      {meta.label}
    </span>
  )
}

export function TonePill({
  tone,
  children,
  className,
}: {
  tone: Tone
  children: React.ReactNode
  className?: string
}) {
  return (
    <span
      className={cn(
        'inline-flex h-5 items-center gap-1 rounded-full border px-2 text-[11px]',
        PILL[tone],
        className,
      )}
    >
      {children}
    </span>
  )
}

/** The running container differs from its deployment (the reconciler's drift check); `count` differences. */
export function DriftBadge({ count }: { count: number }) {
  return (
    <TonePill tone="warning">
      <GitCompareArrows aria-hidden className="size-3" />
      Drifted
      <span className="sr-only">
        : {count} {count === 1 ? 'setting differs' : 'settings differ'} from the deployment
      </span>
    </TonePill>
  )
}
