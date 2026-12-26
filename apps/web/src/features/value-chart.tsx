/**
 * A chart of one value over time, for a service (metrics.tsx) and for the server (server-load.tsx), and what the charts
 * share. The labels of its axes are in metrics-ticks.ts.
 */
import type { ReactNode } from 'react'
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from 'recharts'
import { type ChartConfig, ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import { dateTime } from '@/lib/format'

/** The time a chart's tooltip is about. */
export function tooltipTime(_: unknown, payload: readonly { payload?: { t?: number } }[]): string {
  const t = payload[0]?.payload?.t
  return t ? dateTime(t) : ''
}

/** The time axis of every chart, from the first point to the last. */
export const timeAxis = (tick: (t: number) => string) => ({
  dataKey: 't',
  type: 'number' as const,
  domain: ['dataMin', 'dataMax'],
  scale: 'time' as const,
  tickFormatter: tick,
  tickLine: false,
  axisLine: false,
  minTickGap: 40,
})

/** One value over time. `config` has its key, its name and its colour; `children` are reference lines and markers. */
export function ValueChart<K extends string>({
  config,
  dataKey,
  data,
  timeTick,
  valueTick,
  format,
  max,
  children,
}: {
  config: ChartConfig & Record<K, unknown>
  dataKey: K
  data: { t: number }[]
  timeTick: (t: number) => string
  valueTick: (v: number) => string
  /** The value in the tooltip. */
  format: (v: number) => string
  /** The top of the value axis, for a value with a known most; without it, the highest point. */
  max?: number
  children?: ReactNode
}) {
  return (
    <ChartContainer config={config} className="aspect-auto h-48 w-full">
      <AreaChart data={data} margin={{ left: 0, right: 8, top: 8 }}>
        <CartesianGrid vertical={false} />
        <XAxis {...timeAxis(timeTick)} />
        <YAxis
          width={56}
          tickLine={false}
          axisLine={false}
          tickFormatter={valueTick}
          // quarters: Recharts' own ticks of a fixed axis leave the top one closer than the rest
          domain={max === undefined ? undefined : [0, max]}
          ticks={max === undefined ? undefined : [0, 0.25, 0.5, 0.75, 1].map((q) => q * max)}
        />
        <ChartTooltip
          content={<ChartTooltipContent labelFormatter={tooltipTime} formatter={(v) => format(Number(v))} />}
        />
        <Area
          dataKey={dataKey}
          type="monotone"
          stroke={`var(--color-${dataKey})`}
          fill={`var(--color-${dataKey})`}
          fillOpacity={0.15}
          strokeWidth={1.5}
          isAnimationActive={false}
        />
        {children}
      </AreaChart>
    </ChartContainer>
  )
}
