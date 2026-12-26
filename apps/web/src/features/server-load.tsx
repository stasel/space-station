/**
 * The server's own load on the System page (`system.load`, docs/server-metrics.md): the Server section with CPU, memory
 * and temperature now and over time, a bar per disk for the Disk usage section, and the alert of a disk that is nearly
 * full. One query feeds them all, so the page never says two things of one disk.
 */
import { DISK_NAMES, formatBytes } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { CatchBoundary, type ErrorComponentProps, Link } from '@tanstack/react-router'
import { TriangleAlert } from 'lucide-react'
import { type ComponentProps, Suspense, useState } from 'react'
import { ChunkError } from '@/components/chunk-error'
import { LoadError, Loading } from '@/components/common'
import { Section } from '@/components/page'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Card } from '@/components/ui/card'
import type { ChartConfig } from '@/components/ui/chart'
import { onSectionLinkClick } from '@/hooks/use-section-link'
import { lazyPart, whenIdle } from '@/lib/code-chunks'
import { type RouterOutputs, trpc, UNBATCHED } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { ChartCard, RangeToggle, Stat } from './metric-charts'
import { bytesTick, degreesTick, percentTick, timeTickFormatter, withGaps } from './metrics-ticks'

// the charts' code is large, and the numbers, the disks and the rest of the page do not wait for it
const LazyChart = lazyPart(() => import('./value-chart').then((m) => m.ValueChart))
whenIdle(() => void LazyChart.preload())

/** A chart, or an empty space of its size while its code loads. */
const Chart = (props: ComponentProps<typeof LazyChart>) => (
  <Suspense fallback={<div className="h-48" />}>
    <LazyChart {...props} />
  </Suspense>
)
const ChartsError = ({ error }: ErrorComponentProps) => <ChunkError what="The charts" error={error} />

type Disk = RouterOutputs['system']['load']['disks'][number]

/** The Clean up section of the System page, for the alert's link to it. */
export const CLEAN_UP_SECTION_ID = 'clean-up'

const RANGES = ['1h', '6h', '24h', '7d'] as const
type Range = (typeof RANGES)[number]

const cpuConfig = { cpu: { label: 'CPU', color: 'var(--chart-1)' } } satisfies ChartConfig
const memConfig = { mem: { label: 'Memory', color: 'var(--chart-4)' } } satisfies ChartConfig
const tempConfig = { temp: { label: 'Temperature', color: 'var(--chart-5)' } } satisfies ChartConfig

const percent = (v: number) => `${v.toFixed(1)}%`
const degrees = (v: number) => `${v.toFixed(1)} °C`

/**
 * The query of the whole page, and the range its charts show. The disks are those of the newest answer to any range: one
 * that fails to load must not take a warning off the page.
 */
export function useServerLoad() {
  const [range, setRange] = useState<Range>('1h')
  const query = useQuery({
    // a request of its own: the rest of the page can wait for a Docker that does not answer
    ...trpc.system.load.queryOptions({ range }, UNBATCHED),
    // the values now and the disks are read every 10 s, whatever the range
    refetchInterval: 10_000,
    placeholderData: (prev) => prev,
    // a range chosen again starts from the newest answer, not from its own of a while ago
    gcTime: 0,
  })
  const [newest, setNewest] = useState(query.data)
  if (query.data && query.data !== newest) setNewest(query.data)
  return { range, setRange, query, disks: (query.data ?? newest)?.disks ?? [] }
}

const INFO = {
  linux:
    "The server's own numbers, read from its kernel every 10 seconds and kept for 7 days as one-minute averages. CPU is a percentage of all cores together, memory leaves out the cache the server can drop, and the temperature is that of the hottest CPU sensor.",
  computer:
    "Space station does not run on Linux here, so these are this computer's own numbers, not those of the virtual machine Docker runs in. CPU is a percentage of all cores together. There is no temperature.",
}

export function ServerSection({ load }: { load: ReturnType<typeof useServerLoad> }) {
  const { range, setRange, query: q } = load
  const data = q.data
  const toggle = <RangeToggle ranges={RANGES} value={range} onChange={setRange} />
  const cur = data?.current
  const points = data?.points ?? []
  const chart = {
    data: withGaps(points, data?.intervalSeconds ?? 0),
    timeTick: timeTickFormatter(range, points),
  }
  const memTotal = cur?.memTotal ?? points.at(-1)?.memTotal
  const hasTemperature = points.some((p) => p.temp !== null)
  return (
    <Section title="Server" info={data ? INFO[data.linux ? 'linux' : 'computer'] : undefined}>
      {!data ? (
        <div className="space-y-5">
          {/* a range that failed to load: the others stay a click away */}
          <div className="flex justify-end">{toggle}</div>
          {q.isPending ? (
            <Loading />
          ) : (
            <LoadError error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />
          )}
        </div>
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-start gap-6">
            <Stat
              label="CPU"
              value={cur ? percent(cur.cpu) : '–'}
              hint={cur ? `load ${cur.load.toFixed(2)}` : undefined}
            />
            <Stat
              label="Memory"
              value={cur ? formatBytes(cur.mem) : '–'}
              hint={
                cur
                  ? `of ${formatBytes(cur.memTotal)}${cur.swap > 0 ? ` · ${formatBytes(cur.swap)} swap` : ''}`
                  : undefined
              }
            />
            {cur?.temp != null && <Stat label="Temperature" value={degrees(cur.temp)} />}
            <div className="ml-auto self-center">{toggle}</div>
          </div>
          {points.length === 0 ? (
            <p className="rounded-lg border border-dashed p-10 text-center text-muted-foreground text-sm">
              No samples yet. They are taken every 10 seconds.
            </p>
          ) : (
            <CatchBoundary getResetKey={() => 'charts'} errorComponent={ChartsError}>
              <div className="grid gap-4 md:grid-cols-2">
                <ChartCard title="CPU" subtitle="% of all cores">
                  <Chart
                    {...chart}
                    config={cpuConfig}
                    dataKey="cpu"
                    valueTick={percentTick}
                    format={percent}
                    max={100}
                  />
                </ChartCard>
                <ChartCard title="Memory">
                  <Chart
                    {...chart}
                    config={memConfig}
                    dataKey="mem"
                    valueTick={bytesTick}
                    format={formatBytes}
                    max={memTotal}
                  />
                </ChartCard>
                {hasTemperature && (
                  <ChartCard title="Temperature" subtitle="hottest CPU sensor" className="md:col-span-2">
                    <Chart
                      {...chart}
                      config={tempConfig}
                      dataKey="temp"
                      valueTick={degreesTick}
                      format={degrees}
                      max={100}
                    />
                  </ChartCard>
                )}
              </div>
            </CatchBoundary>
          )}
        </div>
      )}
    </Section>
  )
}

const freeOf = (d: Disk) => `${formatBytes(d.free)} free of ${formatBytes(d.size)}`

/**
 * What helps against a full disk: Clean up for Docker's, the Volumes page for the data folder's. Without how much is
 * free, which the bars say: an alert whose text changes is read out again every 10 s.
 */
export function DiskAlerts({ disks }: { disks: readonly Disk[] }) {
  const full = disks.filter((d) => d.nearlyFull)
  if (full.length === 0) return null
  return (
    <div className="mb-8 space-y-3">
      {full.map((d) => (
        <Alert key={d.holds} variant="warning">
          <TriangleAlert />
          <AlertTitle>{DISK_NAMES[d.holds]} nearly full</AlertTitle>
          <AlertDescription>
            <p>
              {d.holds !== 'data' && (
                <>
                  <Link
                    to="/system"
                    hash={CLEAN_UP_SECTION_ID}
                    className="underline underline-offset-4"
                    onClick={onSectionLinkClick('/system', CLEAN_UP_SECTION_ID)}
                  >
                    Clean up
                  </Link>{' '}
                  removes the images Space station no longer uses.{' '}
                </>
              )}
              {d.holds !== 'docker' && (
                <>
                  <Link to="/volumes" className="underline underline-offset-4">
                    Volumes
                  </Link>{' '}
                  shows what takes the most.
                </>
              )}
            </p>
          </AlertDescription>
        </Alert>
      ))}
    </div>
  )
}

/** A bar per disk, of what is used, in the warning colour when it is nearly full. The text says the same. */
export function DiskBars({ disks }: { disks: readonly Disk[] }) {
  if (disks.length === 0) return null
  return (
    <Card className="mb-4 gap-4 p-4">
      {disks.map((d) => (
        <div key={d.holds} className="space-y-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 text-sm">
            <span>{DISK_NAMES[d.holds]}</span>
            <span
              className={cn('text-xs tabular-nums', d.nearlyFull ? 'text-warning' : 'text-muted-foreground')}
            >
              {d.nearlyFull && 'Nearly full: '}
              {freeOf(d)}
            </span>
          </div>
          <div aria-hidden className="h-2 overflow-hidden rounded-full bg-muted">
            <div
              className={cn('h-full rounded-full', d.nearlyFull ? 'bg-warning' : 'bg-primary/70')}
              style={{ width: `${(1 - d.free / d.size) * 100}%` }}
            />
          </div>
        </div>
      ))}
    </Card>
  )
}
