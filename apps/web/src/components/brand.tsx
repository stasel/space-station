/**
 * Space station's mark: a container with a planet's ring around it, in the text colour. The shapes are
 * `STATION_MARK` in packages/shared/src/theme.ts, which the favicon draws too. Its box is 24×24 like a lucide icon's,
 * so it takes the same size classes and sits next to them.
 */
import { STATION_MARK } from '@space-station/shared'
import { cn } from '@/lib/utils'

export function StationMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={cn('size-4 shrink-0', className)}>
      <path d={STATION_MARK.container} fill="currentColor" />
      <path d={STATION_MARK.ring} stroke="currentColor" strokeWidth={STATION_MARK.ringWidth} />
    </svg>
  )
}

/**
 * The mark on the primary-coloured tile used in the sidebar header and on the sign-in page, as large on its tile as
 * in the favicon.
 */
export function BrandTile({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        'flex aspect-square size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground',
        className,
      )}
    >
      {/* important: the sidebar's button sizes every svg inside it */}
      <StationMark className="size-7!" />
    </span>
  )
}
