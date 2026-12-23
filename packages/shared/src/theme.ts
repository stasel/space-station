/**
 * The accent colour presets. One server-wide setting (the colour dots at the top of Settings): the server writes it
 * on `<html data-theme>` when it serves index.html, and auth.state carries it for the sign-in page and other tabs.
 * The colours themselves are CSS (apps/web/src/styles.css, one `[data-theme]` block per preset); this list names
 * them and keeps their hex values for the favicon, which cannot read CSS.
 */
import { z } from 'zod'

/** Vivid colours first, then the gentle ones of the first palette (violet was the original default). */
export const THEME_COLORS = [
  'blue',
  'cyan',
  'green',
  'lime',
  'amber',
  'orange',
  'coral',
  'pink',
  'violet',
  'periwinkle',
  'sky',
  'teal',
  'sage',
  'sand',
  'rose',
  'slate',
] as const
export type ThemeColor = (typeof THEME_COLORS)[number]
export const themeColorSchema = z.enum(THEME_COLORS)
/**
 * For an install that never picked a colour (no stored setting). A stored choice is kept, violet included: the
 * default changed from violet to blue, but a colour someone picked stays theirs.
 */
export const DEFAULT_THEME_COLOR: ThemeColor = 'blue'

export const THEME_LABELS: Record<ThemeColor, string> = {
  blue: 'Blue',
  cyan: 'Cyan',
  green: 'Green',
  lime: 'Lime',
  amber: 'Amber',
  orange: 'Orange',
  coral: 'Coral',
  pink: 'Pink',
  violet: 'Violet',
  periwinkle: 'Periwinkle',
  sky: 'Sky',
  teal: 'Teal',
  sage: 'Sage',
  sand: 'Sand',
  rose: 'Rose',
  slate: 'Slate',
}

/** A stored value that is not a preset (one removed since) reads as the default. */
export function parseThemeColor(value: unknown): ThemeColor {
  return themeColorSchema.catch(DEFAULT_THEME_COLOR).parse(value)
}

/**
 * Each preset's --primary and --primary-foreground as sRGB hex: the favicon's tile and mark. test/unit/theme.test.ts
 * checks them against styles.css, so a colour changed there must change here too.
 */
export const THEME_HEX: Record<ThemeColor, readonly [tile: string, mark: string]> = {
  blue: ['#65a7fa', '#08121f'],
  cyan: ['#37d2f2', '#01151a'],
  green: ['#49de78', '#07150a'],
  lime: ['#ade74e', '#0e1406'],
  amber: ['#fbbb2d', '#181003'],
  orange: ['#ff9044', '#1c0e05'],
  coral: ['#fe7b90', '#1d0c0e'],
  pink: ['#f47ac3', '#1b0c15'],
  violet: ['#9253da', '#fafafa'],
  periwinkle: ['#98a6ea', '#13162b'],
  sky: ['#79bee6', '#061b26'],
  teal: ['#6fc6c0', '#051d1b'],
  sage: ['#9bc8a3', '#101f13'],
  sand: ['#e1b98c', '#261a0d'],
  rose: ['#e49ea8', '#281317'],
  slate: ['#b3bfce', '#11161d'],
}

/**
 * Space station's mark, in a 24×24 box: a container (a rounded square, filled) with a planet's tilted ring around it
 * (a stroke). The gap between the two is cut out of the container, so the mark needs no mask and works in one colour
 * on any background. components/brand.tsx and the favicon below both draw these paths.
 */
export const STATION_MARK = {
  container:
    'M18.62 7.8C16.18 10.52 9.44 14.29 5.25 15.07V8.75A3.5 3.5 0 0 1 8.75 5.25H15.25A3.5 3.5 0 0 1 18.62 7.8ZM18.75 14.61C16.2 16.39 13.79 17.66 11.15 18.75H15.25A3.5 3.5 0 0 0 18.75 15.25Z',
  ring: 'M2.29 17.16A11 3.1 -28 1 0 21.71 6.84A11 3.1 -28 1 0 2.29 17.16Z',
  ringWidth: 2.1,
} as const

/**
 * The favicon in a preset's colours: the mark on a tile of the accent colour, a little larger than its box so the
 * ring stays clear of the container at 16 pixels. apps/web/public/favicon.svg is this for the default colour, byte
 * for byte (the Vite dev server serves that file; the unit test checks it).
 */
export function faviconSvg(color: ThemeColor): string {
  const [tile, mark] = THEME_HEX[color]
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" role="img" aria-label="Space station">
  <title>Space station</title>
  <rect width="32" height="32" rx="8" fill="${tile}"/>
  <g transform="translate(1.6 1.6) scale(1.2)">
    <path d="${STATION_MARK.container}" fill="${mark}"/>
    <path d="${STATION_MARK.ring}" fill="none" stroke="${mark}" stroke-width="${STATION_MARK.ringWidth}"/>
  </g>
</svg>
`
}

/**
 * The favicon's address for a preset. One address per colour, so a browser's favicon cache never shows the colour
 * before a change: a new colour is a new address.
 */
export function faviconHref(color: ThemeColor): string {
  return `/api/favicon.svg?theme=${color}`
}
