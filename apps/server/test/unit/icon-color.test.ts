import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ICON_COLOR_LABELS, ICON_COLORS, iconColorSchema, parseIconColor } from '@space-station/shared'
import { describe, expect, it } from 'vitest'

// A service's icon colour: the ids and their labels (packages/shared/src/icon-color.ts), a stored value this build
// does not know reading as Auto, and the colours as apps/web/src/styles.css defines them (an icon must read on its
// own 12% tint on the page and on cards, and the twelve must stay apart). Also that lib/icons.tsx writes out a class
// for each one, as Tailwind only generates class names it finds whole in the source. Files only; no database.

const web = join(dirname(fileURLToPath(import.meta.url)), '../../../web/src')
const css = readFileSync(join(web, 'styles.css'), 'utf8')
const icons = readFileSync(join(web, 'lib/icons.tsx'), 'utf8')
const BASE = /:root,\s*\.dark\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
const THEME = /@theme inline\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''

type Oklch = [number, number, number]
function oklch(name: string): Oklch {
  const m = new RegExp(`${name}:\\s*oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)\\);`).exec(BASE)
  if (!m) throw new Error(`styles.css's base block has no oklch value for ${name}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/** OKLCH → linear sRGB, unclipped. */
function linear([l, c, h]: Oklch): number[] {
  const a = c * Math.cos((h * Math.PI) / 180)
  const b = c * Math.sin((h * Math.PI) / 180)
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ]
}
const clip = (v: number) => Math.min(1, Math.max(0, v))
const encode = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)
const decode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
const luminance = ([r, g, b]: number[]) =>
  0.2126 * (r as number) + 0.7152 * (g as number) + 0.0722 * (b as number)

/** The icon's contrast with its tile: the colour at 12% over the background, blended as a browser does (sRGB). */
function onTint(color: Oklch, background: Oklch): number {
  const fg = linear(color).map(clip)
  const bg = linear(background).map((v) => encode(clip(v)))
  const tint = fg.map((v, i) => decode(0.12 * encode(v) + 0.88 * (bg[i] as number)))
  const [hi, lo] = [luminance(fg), luminance(tint)].sort((p, q) => q - p) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

describe('icon colours', () => {
  it('names twelve colours, each with a label', () => {
    expect(ICON_COLORS).toHaveLength(12)
    expect(new Set(ICON_COLORS).size).toBe(12)
    expect(Object.keys(ICON_COLOR_LABELS)).toEqual([...ICON_COLORS])
    expect(ICON_COLOR_LABELS.indigo).toBe('Indigo')
  })

  it("takes a colour or '' for Auto, and reads anything else as Auto", () => {
    expect(iconColorSchema.parse('teal')).toBe('teal')
    expect(iconColorSchema.parse('')).toBe('')
    expect(iconColorSchema.safeParse('mauve').success).toBe(false)
    for (const color of ICON_COLORS) expect(parseIconColor(color)).toBe(color)
    for (const value of ['mauve', 'Red', null, undefined, 3, {}]) expect(parseIconColor(value)).toBe('')
  })

  it.each(ICON_COLORS)('%s: defined in styles.css and written out whole in lib/icons.tsx', (color) => {
    expect(BASE).toContain(`--icon-${color}: oklch(`)
    expect(THEME).toContain(`--color-icon-${color}: var(--icon-${color});`)
    expect(icons).toContain(`${color}: 'text-icon-${color} bg-icon-${color}/12'`)
  })

  it.each(ICON_COLORS)('%s: reads on its tint on the page and on cards, within sRGB', (color) => {
    const value = oklch(`--icon-${color}`)
    expect(onTint(value, oklch('--background'))).toBeGreaterThanOrEqual(5)
    expect(onTint(value, oklch('--card'))).toBeGreaterThanOrEqual(5)
    for (const v of linear(value)) expect(v).toBeGreaterThanOrEqual(-0.001)
    for (const v of linear(value)) expect(v).toBeLessThanOrEqual(1.001)
  })

  it('keeps the colours apart, round the colour wheel in their order', () => {
    const hues = ICON_COLORS.map((color) => oklch(`--icon-${color}`)[2])
    for (const [i, hue] of hues.entries()) {
      const next = hues[(i + 1) % hues.length] as number
      const gap = (next - hue + 360) % 360
      expect(gap, `${ICON_COLORS[i]} to the next`).toBeGreaterThanOrEqual(20)
      expect(gap, `${ICON_COLORS[i]} to the next`).toBeLessThanOrEqual(45)
    }
  })

  it('never hashes onto the chart colours, one of which is the accent colour', () => {
    expect(icons).not.toMatch(/text-chart-\d/)
  })
})
