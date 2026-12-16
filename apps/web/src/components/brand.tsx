/**
 * Space station's mark: two solar wings on a truss around a module, with a mast. Drawn like a lucide icon (24×24,
 * stroke 2, round caps) so it sits well next to them. The favicon draws the same shapes on a tile of the accent
 * colour (`faviconSvg` in packages/shared/src/theme.ts, and apps/web/public/favicon.svg, its copy for the default
 * colour); keep them in step.
 */
import { cn } from '@/lib/utils'

export function StationMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-4 shrink-0', className)}
    >
      <rect x="2" y="5" width="5" height="14" rx="1" />
      <rect x="17" y="5" width="5" height="14" rx="1" />
      <rect x="10" y="8" width="4" height="8" rx="1" />
      <path d="M7 12h3M14 12h3M12 4v4M12 16v4" />
    </svg>
  )
}

/** The mark on the primary-coloured tile used in the sidebar header and on the sign-in page. */
export function BrandTile({ className, markClassName }: { className?: string; markClassName?: string }) {
  return (
    <span
      className={cn(
        'flex aspect-square size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground',
        className,
      )}
    >
      <StationMark className={markClassName} />
    </span>
  )
}
