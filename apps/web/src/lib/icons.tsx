import { ICON_COLORS, type IconColor, parseIconColor } from '@space-station/shared'
import { Box } from 'lucide-react'
import { resolveIcon } from '@/lib/icon-catalog'
import { cn } from '@/lib/utils'

/**
 * GitHub's mark (the octocat silhouette), for a GitHub source or account. lucide-react's brand icons are deprecated, so
 * it is drawn here: filled with the text colour, 24 by 24 unless a class sizes it, as a lucide icon is. The view box
 * leaves a margin, so the filled mark looks as big as the line icons next to it.
 */
export function GithubIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="-1.5 -1.5 19 19"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
    </svg>
  )
}

/**
 * Picks an icon id from an image reference or a repository name; the guesses live with the icons, in the catalogue.
 */
export { guessIcon } from '@/lib/icon-catalog'

/**
 * The class of each icon colour (styles.css's --icon-<id>): the icon in the colour on a 12% tint of it. Written out
 * whole, as Tailwind only generates class names it finds in the source.
 */
export const ICON_COLOR_CLASSES: Record<IconColor, string> = {
  red: 'text-icon-red bg-icon-red/12',
  orange: 'text-icon-orange bg-icon-orange/12',
  amber: 'text-icon-amber bg-icon-amber/12',
  yellow: 'text-icon-yellow bg-icon-yellow/12',
  lime: 'text-icon-lime bg-icon-lime/12',
  green: 'text-icon-green bg-icon-green/12',
  teal: 'text-icon-teal bg-icon-teal/12',
  cyan: 'text-icon-cyan bg-icon-cyan/12',
  blue: 'text-icon-blue bg-icon-blue/12',
  indigo: 'text-icon-indigo bg-icon-indigo/12',
  purple: 'text-icon-purple bg-icon-purple/12',
  pink: 'text-icon-pink bg-icon-pink/12',
}

/**
 * The colour Auto gives a seed (the service's slug): a hash onto the icon colours, so a service keeps its colour from
 * page to page. Never the chart colours: --chart-1 follows the accent colour, so an icon on it would change colour
 * with the accent. The icon colours stay put whatever the accent, and one of them may be close to it.
 */
export function autoIconColor(seed: string): IconColor {
  let h = 0
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return ICON_COLORS[h % ICON_COLORS.length] as IconColor
}

/** The colour an icon shows: the one chosen, or Auto's for the seed when none is (or one this build does not know). */
export function iconColorClass(color: string | undefined, seed: string): string {
  return ICON_COLOR_CLASSES[parseIconColor(color) || autoIconColor(seed)]
}

/**
 * A service's icon on its tile: a line icon or a logo from the catalogue (lib/icon-catalog.ts), or Box for an id it
 * does not know (one a later build dropped, or any text a spec holds). color is the service's icon colour ('' or one this build does not know: Auto, picked
 * from seed, the service's slug, or else the icon id).
 */
export function ServiceIcon({
  icon,
  seed,
  color,
  className,
  size = 'md',
}: {
  icon: string
  seed?: string
  color?: string
  className?: string
  size?: 'sm' | 'md' | 'lg'
}) {
  const Icon = resolveIcon(icon) ?? Box
  return (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center rounded-lg',
        iconColorClass(color, seed ?? icon),
        size === 'sm' && 'size-6 rounded-md [&>svg]:size-3.5',
        size === 'md' && 'size-8 [&>svg]:size-4',
        size === 'lg' && 'size-10 [&>svg]:size-5',
        className,
      )}
    >
      <Icon />
    </span>
  )
}
