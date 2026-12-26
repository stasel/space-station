import { DEPLOYMENT_STATUS_META, formatBytes } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { useSubscription } from '@trpc/tanstack-react-query'
import { useRef, useState } from 'react'
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  usePlotArea,
  useXAxisScale,
  XAxis,
  YAxis,
} from 'recharts'
import { LoadError, Loading } from '@/components/common'
import { Dot } from '@/components/status'
import { type ChartConfig, ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import { triggerLabel } from '@/lib/deployments'
import { dateTime } from '@/lib/format'
import { type RouterOutputs, trpc } from '@/lib/trpc'
import { ChartCard, RangeToggle, Stat } from './metric-charts'
import {
  bytesTick,
  LIVE_SECONDS,
  liveWindow,
  type MetricsRange,
  percentTick,
  timeTickFormatter,
  withGaps,
  withLive,
} from './metrics-ticks'
import { timeAxis, tooltipTime, ValueChart } from './value-chart'

type Deployment = RouterOutputs['metrics']['service']['deployments'][number]
type Point = RouterOutputs['metrics']['service']['points'][number]

/** How often the server samples; for the last hour, metrics.service reports it as intervalSeconds. */
const SAMPLE_SECONDS = 10
const RANGES = ['10m', '1h', '6h', '24h', '7d'] as const satisfies readonly MetricsRange[]
/**
 * The live range counts as live while its last point came less than this long ago, by the browser's clock (the
 * points are timed by the server's, which may differ).
 */
const LIVE_STALE_MS = 3 * LIVE_SECONDS * 1000

const cpuConfig = { cpu: { label: 'CPU', color: 'var(--chart-1)' } } satisfies ChartConfig
const memConfig = { mem: { label: 'Memory', color: 'var(--chart-4)' } } satisfies ChartConfig
const netConfig = {
  rx: { label: 'In', color: 'var(--chart-2)' },
  tx: { label: 'Out', color: 'var(--chart-3)' },
} satisfies ChartConfig

const rate = (bps: number) => `${formatBytes(bps)}/s`
const markerText = (d: Deployment) =>
  `Deployment #${d.seq}: ${DEPLOYMENT_STATUS_META[d.status].label}, ${triggerLabel(d.trigger)}, ${dateTime(d.at)}`

/**
 * The charts of a service's CPU, memory and network over a range. The last 10 minutes are live: the points every
 * 2 seconds of `metrics.live` after metrics.service's 10-second samples, and the values on top are the newest point.
 */
export function MetricsTab({ serviceId }: { serviceId: string }) {
  const [range, setRange] = useState<MetricsRange>('1h')
  const liveRange = range === '10m'
  const [live, setLive] = useState<Point[]>([])
  /** When the last live point came, by the browser's clock. */
  const liveAt = useRef(0)
  const sub = useSubscription(
    trpc.metrics.live.subscriptionOptions(
      { serviceId },
      {
        enabled: liveRange,
        onData: (d) => {
          if (d.points.length) liveAt.current = Date.now()
          setLive((prev) => liveWindow(d.reset ? d.points : [...prev, ...d.points]))
        },
      },
    ),
  )
  const q = useQuery({
    ...trpc.metrics.service.queryOptions({ serviceId, range }),
    // the last 10 minutes and the last hour gain a sample every interval (the live points come on their own); longer
    // ranges only keep the current values fresh
    refetchInterval: (query) =>
      range === '10m' || range === '1h'
        ? (query.state.data?.intervalSeconds ?? SAMPLE_SECONDS) * 1000
        : 60_000,
    placeholderData: (prev) => prev,
  })
  const rangeToggle = (
    <RangeToggle
      ranges={RANGES}
      value={range}
      onChange={(r) => {
        // a later return to the live range starts from the points the server still has
        if (r !== '10m') setLive([])
        setRange(r)
      }}
    />
  )
  const data = q.data
  // the first load, or a range that failed to load: the others stay a click away
  if (!data)
    return (
      <div className="space-y-5">
        <div className="flex justify-end">{rangeToggle}</div>
        {q.isPending ? (
          <Loading />
        ) : (
          <LoadError error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />
        )}
      </div>
    )
  const streaming =
    liveRange && sub.status === 'pending' && live.length > 0 && Date.now() - liveAt.current < LIVE_STALE_MS
  const points = liveRange ? withLive(data.points, live) : data.points
  const tick = timeTickFormatter(range, points)
  const series = withGaps(points, data.intervalSeconds)
  const sampleSeconds =
    liveRange && sub.status !== 'error'
      ? LIVE_SECONDS
      : (range === '10m' || range === '1h') && !q.isPlaceholderData
        ? data.intervalSeconds
        : SAMPLE_SECONDS
  const markers = <DeployMarkers deployments={data.deployments} />
  const cur = streaming ? (live.at(-1) ?? data.current) : data.current
  const memLimit = data.limits.memoryMb ? data.limits.memoryMb * 1024 * 1024 : null
  const empty = points.length === 0
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-6">
        <Stat
          label="CPU"
          value={cur ? `${cur.cpu.toFixed(1)}%` : '–'}
          hint={data.limits.cpus ? `limit ${data.limits.cpus} cores` : 'no limit'}
        />
        <Stat
          label="Memory"
          value={cur ? formatBytes(cur.mem) : '–'}
          hint={memLimit ? `of ${formatBytes(memLimit)}` : 'no limit'}
        />
        <Stat label="Network in" value={cur ? rate(cur.rx) : '–'} />
        <Stat label="Network out" value={cur ? rate(cur.tx) : '–'} />
        <div className="ml-auto flex items-center gap-3">
          {streaming && (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground text-xs">
              <Dot tone="success" pulse />
              Live
            </span>
          )}
          {rangeToggle}
        </div>
      </div>
      {empty ? (
        <p className="rounded-lg border border-dashed p-10 text-center text-muted-foreground text-sm">
          No samples yet. They are taken every {sampleSeconds} seconds while the container runs.
        </p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          <ChartCard title="CPU" subtitle="% of one core">
            <ValueChart
              config={cpuConfig}
              dataKey="cpu"
              data={series}
              timeTick={tick}
              valueTick={percentTick}
              format={(v) => `${v.toFixed(1)}%`}
            >
              {data.limits.cpus && (
                <ReferenceLine y={data.limits.cpus * 100} stroke="var(--destructive)" strokeDasharray="4 4" />
              )}
              {markers}
            </ValueChart>
          </ChartCard>
          <ChartCard title="Memory" subtitle={memLimit ? `limit ${formatBytes(memLimit)}` : undefined}>
            <ValueChart
              config={memConfig}
              dataKey="mem"
              data={series}
              timeTick={tick}
              valueTick={bytesTick}
              format={formatBytes}
            >
              {memLimit && <ReferenceLine y={memLimit} stroke="var(--destructive)" strokeDasharray="4 4" />}
              {markers}
            </ValueChart>
          </ChartCard>
          <ChartCard title="Network" subtitle="bytes per second" className="lg:col-span-2">
            <ChartContainer config={netConfig} className="aspect-auto h-48 w-full">
              <LineChart data={series} margin={{ left: 0, right: 8, top: 8 }}>
                <CartesianGrid vertical={false} />
                <XAxis {...timeAxis(tick)} />
                <YAxis
                  width={64}
                  tickLine={false}
                  axisLine={false}
                  tickFormatter={(v: number) => `${bytesTick(v)}/s`}
                />
                <ChartTooltip
                  content={
                    <ChartTooltipContent
                      labelFormatter={tooltipTime}
                      formatter={(v, name) => `${name === 'rx' ? 'In' : 'Out'} ${rate(Number(v))}`}
                    />
                  }
                />
                <Line
                  dataKey="rx"
                  type="monotone"
                  stroke="var(--color-rx)"
                  dot={false}
                  strokeWidth={1.5}
                  isAnimationActive={false}
                />
                <Line
                  dataKey="tx"
                  type="monotone"
                  stroke="var(--color-tx)"
                  dot={false}
                  strokeWidth={1.5}
                  isAnimationActive={false}
                />
                {markers}
              </LineChart>
            </ChartContainer>
          </ChartCard>
          {data.deployments.length > 0 && (
            <ul className="sr-only" aria-label="Deployments in this range">
              {data.deployments.map((d) => (
                <li key={d.id}>{markerText(d)}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

/** Room for one "#seq" label in pixels, and the rows that labels of nearby deployments spread over. */
const LABEL_GAP = 28
const LABEL_ROWS = 3

/**
 * The row of each "#seq" label from its line's x in pixels, or null where every row is taken. A label starts right
 * of its line, or left of it past `flipAfter` (the right edge). The newest deployments (last) get their rows first.
 */
function labelRows(xs: readonly (number | undefined)[], flipAfter: number): (number | null)[] {
  const placed: number[][] = Array.from({ length: LABEL_ROWS }, () => [])
  const rows = xs.map((): number | null => null)
  for (let i = xs.length - 1; i >= 0; i--) {
    const x = xs[i]
    if (x === undefined) continue
    const start = x > flipAfter ? x - LABEL_GAP : x
    const row = placed.findIndex((starts) => starts.every((s) => Math.abs(s - start) >= LABEL_GAP))
    if (row < 0) continue
    placed[row]?.push(start)
    rows[i] = row
  }
  return rows
}

/**
 * A vertical line at each deployment that started in the range, labelled "#seq", with status and trigger in its
 * title. Failed ones are red, the rest muted. A deployment before the first sample widens the time axis to show it.
 * No hooks here: a ReferenceLine re-registers on every render, which changes the scale (a loop if this read it).
 */
function DeployMarkers({ deployments }: { deployments: readonly Deployment[] }) {
  return deployments.map((d, i) => {
    const color = d.status === 'failed' ? 'var(--destructive)' : 'var(--muted-foreground)'
    return (
      <ReferenceLine
        key={d.id}
        x={d.at}
        ifOverflow="extendDomain"
        stroke={color}
        strokeOpacity={d.status === 'failed' ? 0.9 : 0.6}
        strokeDasharray="3 3"
        label={<MarkerLabel deployments={deployments} index={i} color={color} />}
      />
    )
  })
}

/** Recharts passes the line's box as viewBox. The whole line is the hover target of the title. */
function MarkerLabel({
  viewBox,
  deployments,
  index,
  color,
}: {
  viewBox?: { x?: number; y?: number; height?: number }
  deployments: readonly Deployment[]
  index: number
  color: string
}) {
  const scale = useXAxisScale()
  const plot = usePlotArea()
  const deployment = deployments[index]
  if (!deployment) return null
  // near the right edge a label goes left of its line
  const flipAfter = plot ? plot.x + plot.width - LABEL_GAP : Number.POSITIVE_INFINITY
  const xs = deployments.map((d) => scale?.(d.at))
  const row = labelRows(xs, flipAfter)[index]
  const { x = 0, y = 0, height = 0 } = viewBox ?? {}
  const flip = x > flipAfter
  return (
    <g>
      <title>{markerText(deployment)}</title>
      <rect x={x - 4} y={y} width={8} height={height} fill="transparent" />
      {row != null && (
        <text
          x={flip ? x - 3 : x + 3}
          y={y + 11 + row * 12}
          textAnchor={flip ? 'end' : 'start'}
          fill={color}
          fontSize={11}
          // a halo in the card's color keeps the label legible over the data
          stroke="var(--card)"
          strokeWidth={3}
          paintOrder="stroke"
          className="tabular-nums"
        >
          #{deployment.seq}
        </text>
      )}
    </g>
  )
}
