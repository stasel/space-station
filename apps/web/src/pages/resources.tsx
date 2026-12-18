/**
 * The Resources page: one table of every service on the server, with its CPU and memory now, the limits it runs with
 * and its highest minute of the last 7 days (`metrics.overview`), so what is heavy, near its limit or limited far
 * above its use shows at a glance. A row opens the service's Metrics tab; a hint's mark opens the Resources section of
 * its Advanced tab. The hints, the sort and the totals are lib/resources.ts.
 */
import { formatBytes } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router'
import { ArrowDown, ArrowUp, ChevronsDown, ChevronsUpDown, InfinityIcon, TriangleAlert } from 'lucide-react'
import { type MouseEvent, type ReactNode, useId } from 'react'
import { EmptyHint, LoadError, Loading, openOnTabOnly } from '@/components/common'
import { PageBody, PageHeader, PageTitle } from '@/components/page'
import { ServiceStatusBadge } from '@/components/status'
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { ServiceIcon } from '@/lib/icons'
import { formatCpus, formatMemory } from '@/lib/limits'
import {
  cpuText,
  DEFAULT_SORT,
  fraction,
  type HintKind,
  type HostSize,
  type MemoryHint,
  memoryHint,
  memoryShare,
  NEAR_LIMIT,
  nextSort,
  RESOURCES_SECTION_ID,
  resourceTotals,
  type Sort,
  type SortKey,
  sortRows,
} from '@/lib/resources'
import { type RouterOutputs, trpc, UNBATCHED } from '@/lib/trpc'
import { cn } from '@/lib/utils'

type Row = RouterOutputs['metrics']['overview']['services'][number]

const route = getRouteApi('/app/resources')

const HINT_MARK: Record<HintKind, { icon: typeof TriangleAlert; className: string }> = {
  'near-limit': { icon: TriangleAlert, className: 'text-warning' },
  'far-above': { icon: ChevronsDown, className: 'text-muted-foreground' },
  'no-limit': { icon: InfinityIcon, className: 'text-muted-foreground' },
}

/** How often the page asks again: the sampler reads every service every 10 s, as the Metrics tab's last hour does. */
const REFETCH_MS = 10_000

export function ResourcesPage() {
  const search = route.useSearch()
  const navigate = route.useNavigate()
  const sort: Sort = { key: search.sort ?? DEFAULT_SORT.key, dir: search.dir ?? DEFAULT_SORT.dir }
  const q = useQuery({
    // a request of its own: `docker info` (the server's size) can wait out its deadline while Docker does not answer
    ...trpc.metrics.overview.queryOptions(undefined, UNBATCHED),
    refetchInterval: REFETCH_MS,
    placeholderData: (prev) => prev,
  })
  const onSort = (key: SortKey) => {
    const next = nextSort(sort, key)
    const isDefault = next.key === DEFAULT_SORT.key && next.dir === DEFAULT_SORT.dir
    // in the URL, so Back from a service finds the table as it was left; replaced, so Back does not undo sorts
    void navigate({
      search: isDefault ? {} : { sort: next.key, dir: next.dir },
      replace: true,
      resetScroll: false,
    })
  }
  return (
    <>
      <PageHeader crumbs={[{ label: 'Resources' }]} />
      <PageBody wide>
        <PageTitle
          title="Resources"
          info="What every service uses now, the limits it runs with and its highest minute: the highest one-minute average of the last 7 days, deploys left out. CPU is a percentage of one core, as `docker stats` gives it. Once a service has 24 hours of samples, a mark says when its memory limit is near what it uses, far above it, or missing."
        />
        {q.isPending ? (
          <Loading />
        ) : q.error && !q.data ? (
          <LoadError error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
        ) : q.data.services.length === 0 ? (
          <EmptyHint>No services yet. Add one to a project.</EmptyHint>
        ) : (
          <ResourcesTable rows={q.data.services} host={q.data.host} sort={sort} onSort={onSort} />
        )}
      </PageBody>
    </>
  )
}

function ResourcesTable({
  rows,
  host,
  sort,
  onSort,
}: {
  rows: readonly Row[]
  host: HostSize | null
  sort: Sort
  onSort: (key: SortKey) => void
}) {
  const navigate = useNavigate()
  const totals = resourceTotals(rows, host)
  const sortable = (key: SortKey, label: string, name: string, className?: string, rowSpan?: number) => (
    <SortHead
      sortKey={key}
      label={label}
      name={name}
      sort={sort}
      onSort={onSort}
      className={className}
      rowSpan={rowSpan}
    />
  )
  // a click anywhere on a row opens its Metrics tab, as its name's link does for the keyboard; not a click on a link
  // or a button of its own, a modified click (the browser's: a new tab) or the end of a text selection
  const openRow = (r: Row) => (e: MouseEvent<HTMLTableRowElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    if (e.target instanceof Element && e.target.closest('a, button')) return
    if (window.getSelection()?.toString()) return
    void navigate({
      to: '/projects/$projectSlug',
      params: { projectSlug: r.projectSlug },
      search: { service: r.serviceSlug, tab: 'metrics' },
    })
  }
  return (
    <div className="overflow-hidden rounded-lg border">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            {sortable('service', 'Service', 'Service', 'align-bottom', 2)}
            <TableHead colSpan={3} className="h-8 border-l text-center">
              CPU
            </TableHead>
            <TableHead colSpan={3} className="h-8 border-l text-center">
              Memory
            </TableHead>
            <TableHead rowSpan={2} className="w-10">
              <span className="sr-only">Hint</span>
            </TableHead>
          </TableRow>
          <TableRow className="hover:bg-transparent">
            {sortable('cpu', 'Now', 'CPU now', 'border-l')}
            {sortable('cpuLimit', 'Limit', 'CPU limit')}
            {sortable('cpuHighest', 'Highest minute', 'CPU highest minute')}
            {sortable('memory', 'Now', 'Memory now', 'border-l')}
            {sortable('memoryLimit', 'Limit', 'Memory limit')}
            {sortable('memoryHighest', 'Highest minute', 'Memory highest minute')}
          </TableRow>
        </TableHeader>
        <TableBody>
          {sortRows(rows, sort).map((r) => (
            <ResourceRow key={r.serviceId} r={r} hint={memoryHint(r, host)} onClick={openRow(r)} />
          ))}
        </TableBody>
        <TableFooter>
          <TableRow className="hover:bg-transparent">
            <TableCell className="font-medium">Total</TableCell>
            <Numbers className="border-l">
              <Usage
                value={cpuText(totals.cpu)}
                of={host ? formatCpus(host.cpus) : null}
                share={fraction(totals.cpu, host ? host.cpus * 100 : null)}
              />
            </Numbers>
            <TableCell />
            <TableCell />
            <Numbers className="border-l">
              <Usage
                value={formatBytes(totals.memBytes)}
                of={host ? formatBytes(host.memoryBytes) : null}
                share={fraction(totals.memBytes, host?.memoryBytes)}
              />
            </Numbers>
            <Numbers>
              <LimitsTotal
                limitMb={totals.limitMb}
                without={totals.withoutLimit}
                over={totals.over}
                host={host}
              />
            </Numbers>
            <TableCell />
            <TableCell />
          </TableRow>
        </TableFooter>
      </Table>
    </div>
  )
}

/**
 * A column heading that sorts the table: its button is named with the group ("Memory now"), the heading says the
 * order it is in (`aria-sort`) and an arrow shows it.
 */
function SortHead({
  sortKey,
  label,
  name,
  sort,
  onSort,
  className,
  rowSpan,
}: {
  sortKey: SortKey
  label: string
  name: string
  sort: Sort
  onSort: (key: SortKey) => void
  className?: string
  rowSpan?: number
}) {
  const active = sort.key === sortKey
  const Arrow = !active ? ChevronsUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown
  return (
    <TableHead
      rowSpan={rowSpan}
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
      className={cn('h-8', sortKey !== 'service' && 'text-right', className)}
    >
      <button
        type="button"
        aria-label={name}
        onClick={() => onSort(sortKey)}
        className={cn(
          'inline-flex items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring',
          active ? 'text-foreground' : 'text-muted-foreground',
        )}
      >
        {label}
        <Arrow className={cn('size-3.5', !active && 'opacity-40')} aria-hidden />
      </button>
    </TableHead>
  )
}

function ResourceRow({
  r,
  hint,
  onClick,
}: {
  r: Row
  hint: MemoryHint | null
  onClick: (e: MouseEvent<HTMLTableRowElement>) => void
}) {
  const memLimit = r.limits?.memoryMb ?? null
  const share = r.now && memLimit !== null ? memoryShare(r.now.memBytes, memLimit) : null
  // a limit dash for a service never deployed (nothing runs with any); "No limit" for one that runs without
  const limit = (value: number | null | undefined, format: (v: number) => string) =>
    !r.limits ? '–' : value == null ? <span className="text-muted-foreground">No limit</span> : format(value)
  return (
    <TableRow className="cursor-pointer" onClick={onClick}>
      <TableCell>
        <div className="flex items-center gap-2.5">
          <ServiceIcon icon={r.icon} seed={r.serviceSlug} color={r.iconColor} size="sm" />
          <div className="min-w-0">
            <Link
              to="/projects/$projectSlug"
              params={{ projectSlug: r.projectSlug }}
              search={{ service: r.serviceSlug, tab: 'metrics' }}
              className="font-medium hover:underline"
            >
              {r.serviceName}
            </Link>
            <div className="flex items-center gap-2 text-muted-foreground text-xs">
              <span className="truncate">{r.projectName}</span>
              <ServiceStatusBadge status={r.status} />
            </div>
          </div>
        </div>
      </TableCell>
      <Numbers className="border-l">{r.now ? cpuText(r.now.cpu) : '–'}</Numbers>
      <Numbers>{limit(r.limits?.cpus, formatCpus)}</Numbers>
      <Numbers>{r.highest ? cpuText(r.highest.cpu) : '–'}</Numbers>
      <Numbers className="border-l">
        {r.now ? <Usage value={formatBytes(r.now.memBytes)} share={share} /> : '–'}
      </Numbers>
      <Numbers>{limit(memLimit, formatMemory)}</Numbers>
      <Numbers>{r.highest ? formatBytes(r.highest.memBytes) : '–'}</Numbers>
      <TableCell className="py-1">{hint && <HintMark r={r} hint={hint} />}</TableCell>
    </TableRow>
  )
}

/** A cell of numbers: right-aligned, with digits of one width so a column reads down. */
function Numbers({ className, children }: { className?: string; children?: ReactNode }) {
  return <TableCell className={cn('text-right align-top tabular-nums', className)}>{children}</TableCell>
}

/** A value with, when there is something to measure against, a bar of its share and what that is. */
function Usage({ value, of, share }: { value: string; of?: string | null; share: number | null }) {
  return (
    <div className="flex flex-col items-end gap-1">
      <span>{value}</span>
      {share !== null && <Bar share={share} />}
      {of && <span className="text-muted-foreground text-xs">of {of}</span>}
    </div>
  )
}

/** A thin bar, in the warning colour from NEAR_LIMIT up. The numbers beside it say the same for screen readers. */
function Bar({ share }: { share: number }) {
  return (
    <div aria-hidden className="h-1 w-20 overflow-hidden rounded-full bg-muted">
      <div
        className={cn('h-full rounded-full', share >= NEAR_LIMIT ? 'bg-warning' : 'bg-primary/70')}
        style={{ width: `${share * 100}%` }}
      />
    </div>
  )
}

/**
 * The memory limits of the services meant to run, against the server's memory: what they may take together. Said in
 * the warning colour while it is more than the server has; with how many have no limit, which the sum leaves out.
 */
function LimitsTotal({
  limitMb,
  without,
  over,
  host,
}: {
  limitMb: number
  without: number
  over: boolean
  host: HostSize | null
}) {
  return (
    <div className="flex flex-col items-end gap-1">
      {limitMb > 0 && (
        <>
          <span className={cn(over && 'text-warning')}>{formatMemory(limitMb)}</span>
          {host && (
            <span className={cn('text-xs', over ? 'text-warning' : 'text-muted-foreground')}>
              {over
                ? `more than the server's ${formatBytes(host.memoryBytes)}`
                : `of ${formatBytes(host.memoryBytes)}`}
            </span>
          )}
        </>
      )}
      {without > 0 && <span className="text-muted-foreground text-xs">{without} without a limit</span>}
    </div>
  )
}

/**
 * A hint's mark: a link to the Resources section of the service's Advanced tab, named after the hint, with its
 * numbers in a tooltip (hover, or a Tab to it) and as its description. A click follows the link, not the row's.
 */
function HintMark({ r, hint }: { r: Row; hint: MemoryHint }) {
  const id = useId()
  const mark = HINT_MARK[hint.kind]
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Link
            to="/projects/$projectSlug"
            params={{ projectSlug: r.projectSlug }}
            search={{ service: r.serviceSlug, tab: 'advanced' }}
            hash={RESOURCES_SECTION_ID}
            aria-label={hint.label}
            aria-describedby={id}
            onFocus={openOnTabOnly}
            className={cn(
              'inline-flex size-7 items-center justify-center rounded-md hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring [&>svg]:size-4',
              mark.className,
            )}
          >
            <mark.icon aria-hidden />
          </Link>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">{hint.text}</TooltipContent>
      </Tooltip>
      <span id={id} className="sr-only">
        {hint.text}
      </span>
    </>
  )
}
