/**
 * What stands around the charts of a service (metrics.tsx) and of the server (server-load.tsx): the value on top, the
 * range buttons and the card. The chart itself is value-chart.tsx, apart, as the System page loads it on its own.
 */
import type { ReactNode } from 'react'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import type { MetricsRange } from './metrics-ticks'

export function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div>
      <div className="text-muted-foreground text-xs">{label}</div>
      <div className="font-semibold text-xl tabular-nums tracking-tight">{value}</div>
      {hint && <div className="text-muted-foreground text-xs">{hint}</div>}
    </div>
  )
}

export function ChartCard({
  title,
  subtitle,
  className,
  children,
}: {
  title: string
  subtitle?: string
  className?: string
  children: ReactNode
}) {
  return (
    <div className={`rounded-xl border bg-card/40 p-4 ${className ?? ''}`}>
      <div className="mb-2 flex items-baseline gap-2">
        <span className="font-medium text-sm">{title}</span>
        {subtitle && <span className="text-muted-foreground text-xs">{subtitle}</span>}
      </div>
      {children}
    </div>
  )
}

export function RangeToggle<R extends MetricsRange>({
  ranges,
  value,
  onChange,
}: {
  ranges: readonly R[]
  value: R
  onChange: (range: R) => void
}) {
  return (
    <ToggleGroup
      aria-label="Time range"
      type="single"
      variant="outline"
      size="sm"
      value={value}
      // a click on the chosen one gives '': it stays chosen
      onValueChange={(v) => v && onChange(v as R)}
    >
      {ranges.map((r) => (
        <ToggleGroupItem key={r} value={r} className="px-3 text-xs">
          {r}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}
