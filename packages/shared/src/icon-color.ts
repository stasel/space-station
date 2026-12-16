/**
 * The colours a service's icon can take. Stored per service (`services.icon_color`); '' is Auto, which picks one of
 * these from the service's slug, so a service on Auto has the same colour on every page. The colours
 * themselves are CSS (`--icon-<id>` in apps/web/src/styles.css); this list names them, in the order the picker shows
 * them (round the colour wheel).
 */
import { z } from 'zod'

export const ICON_COLORS = [
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'teal',
  'cyan',
  'blue',
  'indigo',
  'purple',
  'pink',
] as const
export type IconColor = (typeof ICON_COLORS)[number]

export const ICON_COLOR_LABELS: Record<IconColor, string> = {
  red: 'Red',
  orange: 'Orange',
  amber: 'Amber',
  yellow: 'Yellow',
  lime: 'Lime',
  green: 'Green',
  teal: 'Teal',
  cyan: 'Cyan',
  blue: 'Blue',
  indigo: 'Indigo',
  purple: 'Purple',
  pink: 'Pink',
}

/** A colour id, or '' for Auto. */
export const iconColorSchema = z.union([z.enum(ICON_COLORS), z.literal('')])

/**
 * A stored or sent value that is not a colour (one a later build dropped, or none at all) reads as Auto, so the
 * service still loads and keeps a colour.
 */
export function parseIconColor(value: unknown): IconColor | '' {
  return iconColorSchema.catch('').parse(value)
}
