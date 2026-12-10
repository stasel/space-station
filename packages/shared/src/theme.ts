/**
 * The accent colour presets. One server-wide setting (Settings → Appearance): the server writes it on
 * `<html data-theme>` when it serves index.html, and auth.state carries it for the sign-in page and other tabs. The
 * colours themselves are CSS (apps/web/src/styles.css, one `[data-theme]` block per preset); this list only names
 * them.
 */
import { z } from 'zod'

export const THEME_COLORS = ['violet', 'periwinkle', 'sky', 'teal', 'sage', 'sand', 'rose', 'slate'] as const
export type ThemeColor = (typeof THEME_COLORS)[number]
export const themeColorSchema = z.enum(THEME_COLORS)
/** Today's violet, so an install that never picks a colour looks as it always did. */
export const DEFAULT_THEME_COLOR: ThemeColor = 'violet'

export const THEME_LABELS: Record<ThemeColor, string> = {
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
