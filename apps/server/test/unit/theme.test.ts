import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib'
import {
  DEFAULT_THEME_COLOR,
  faviconHref,
  faviconSvg,
  parseThemeColor,
  STATION_MARK,
  THEME_COLORS,
  THEME_HEX,
  type ThemeColor,
} from '@space-station/shared'
import Fastify from 'fastify'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { renderIndexHtml } from '#/core/theme.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { registerHttp } from '#/http/server.ts'
import { appRouter } from '#/trpc/router.ts'

// The accent colour: the setting and its fallback, settings.setTheme (audited, live), the public auth.state, the
// colour written into index.html by the HTTP server and how it sends the files next to it, the favicon in that
// colour, and the presets as apps/web/src/styles.css defines them (contrast, hues, a neutral page). A throwaway
// database and web folder; no Docker.

const quiet = {
  info() {},
  warn() {},
  debug() {},
  trace() {},
  fatal() {},
  error() {},
  child() {
    return quiet
  },
}
const dir = mkdtempSync(join(tmpdir(), 'panel-theme-'))
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
const db = new Db(join(dir, 'space-station.db'))
const webDist = join(dir, 'web')
mkdirSync(join(webDist, 'assets'), { recursive: true })
writeFileSync(
  join(webDist, 'index.html'),
  '<!doctype html>\n<html lang="en" class="dark"><head><link rel="icon" type="image/svg+xml" href="/favicon.svg" /></head></html>\n',
)
writeFileSync(join(webDist, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
writeFileSync(join(webDist, 'assets', 'app.js'), 'export {}')
// as the web build writes them next to a script (apps/web/vite.config.ts)
writeFileSync(join(webDist, 'assets', 'app.js.br'), brotliCompressSync('export {}'))
writeFileSync(join(webDist, 'assets', 'app.js.gz'), gzipSync('export {}'))
const change = vi.fn()
const app = {
  cfg: { webDist, port: 3000 },
  log: quiet,
  db,
  bus: { change },
  settings: new Settings(db),
  docker: { conn: null },
  allowedHosts: new Set<string>(),
  instanceId: 'theme-test',
} as unknown as App
const caller = (user: boolean) =>
  appRouter.createCaller({
    app,
    user: user ? { userId: 'u1', username: 'admin', tokenHash: 'x' } : null,
    token: user ? 't' : null,
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  } as never)

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('the setting', () => {
  it('reads as blue until one is picked, and a removed preset reads as the default', async () => {
    expect(DEFAULT_THEME_COLOR).toBe('blue')
    expect((await caller(false).auth.state()).theme).toBe('blue')
    expect(parseThemeColor('teal')).toBe('teal')
    // a colour picked before the default changed stays picked
    expect(parseThemeColor('violet')).toBe('violet')
    for (const bad of ['mauve', '', null, 3, '"><script>']) expect(parseThemeColor(bad)).toBe('blue')
  })

  it('is set by a signed-in admin only, audited and announced, and auth.state (public) returns it', async () => {
    await expect(caller(false).settings.setTheme({ color: 'sage' })).rejects.toThrow()
    await expect(caller(true).settings.setTheme({ color: 'mauve' as ThemeColor })).rejects.toThrow()
    expect(await caller(true).settings.setTheme({ color: 'sage' })).toEqual({ color: 'sage' })
    expect((await caller(false).auth.state()).theme).toBe('sage')
    expect(change).toHaveBeenCalledWith({ kind: 'settings' })
    expect(
      db.get<{ action: string; detail: string }>(
        "SELECT action, detail FROM audit_log WHERE action = 'settings.theme' ORDER BY id DESC LIMIT 1",
      ),
    ).toEqual({ action: 'settings.theme', detail: 'sage' })
    app.settings.set('themeColor', DEFAULT_THEME_COLOR)
  })
})

describe('index.html', () => {
  it('gets the colour on its root element, and its favicon link points at the favicon in that colour', () => {
    expect(renderIndexHtml('<!doctype html><html lang="en">', 'rose')).toBe(
      '<!doctype html><html data-theme="rose" lang="en">',
    )
    expect(
      renderIndexHtml(
        '<html lang="en"><head><link rel="icon" type="image/svg+xml" href="/favicon.svg" /></head>',
        'lime',
      ),
    ).toBe(
      '<html data-theme="lime" lang="en"><head><link rel="icon" type="image/svg+xml" href="/api/favicon.svg?theme=lime" /></head>',
    )
  })

  it('is served with the current colour for every page, /index.html included, never cached', async () => {
    const fastify = Fastify()
    await registerHttp(fastify, app, appRouter)
    try {
      app.settings.set('themeColor', 'sky')
      for (const url of ['/', '/projects/shop', '/index.html']) {
        const res = await fastify.inject({ url })
        expect(res.statusCode, url).toBe(200)
        expect(res.headers['content-type'], url).toBe('text/html; charset=utf-8')
        expect(res.headers['cache-control'], url).toBe('no-cache')
        expect(res.body, url).toContain('<html data-theme="sky" lang="en"')
        expect(res.body, url).toContain(`href="${faviconHref('sky')}"`)
        // the CSP still forbids inline scripts: the colour needs none
        expect(res.headers['content-security-policy'], url).toContain("script-src 'self'")
      }
      // a stored value that is no preset never reaches the page
      app.settings.set('themeColor', '"><script>alert(1)</script>' as ThemeColor)
      expect((await fastify.inject({ url: '/' })).body).toContain('<html data-theme="blue"')
      // the other files are served as they are
      const icon = await fastify.inject({ url: '/favicon.svg' })
      expect([icon.statusCode, icon.headers['content-type']]).toEqual([200, 'image/svg+xml'])
      const asset = await fastify.inject({ url: '/assets/app.js' })
      expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable')
      // an asset that is gone (a tab left open across an upgrade asks for the old version's) is not the page
      const gone = await fastify.inject({ url: '/assets/app-OLD.js', headers: { 'accept-encoding': 'gzip' } })
      expect([gone.statusCode, gone.json()]).toEqual([404, { error: 'Not found' }])
      expect((await fastify.inject({ url: '/api/nothing' })).statusCode).toBe(404)

      // the favicon in a preset's colours, public, by name or else the stored colour; a value that is no preset reads
      // as the default and never reaches the SVG
      app.settings.set('themeColor', 'amber')
      for (const [url, color] of [
        ['/api/favicon.svg?theme=cyan', 'cyan'],
        ['/api/favicon.svg', 'amber'],
        ['/api/favicon.svg?theme=%22%3E%3Cscript%3E', 'blue'],
      ] as const) {
        const res = await fastify.inject({ url })
        expect([res.statusCode, res.headers['content-type'], res.headers['cache-control']], url).toEqual([
          200,
          'image/svg+xml',
          'no-cache',
        ])
        expect(res.body, url).toBe(faviconSvg(color))
        expect(res.body, url).not.toContain('script')
      }
    } finally {
      app.settings.set('themeColor', DEFAULT_THEME_COLOR)
      await fastify.close()
    }
  })
})

describe('the assets', () => {
  it('are sent compressed to a browser that takes it, as the same script, cached for good', async () => {
    const fastify = Fastify()
    await registerHttp(fastify, app, appRouter)
    try {
      for (const [accept, encoding, read] of [
        // over HTTPS, and over plain HTTP, where browsers leave Brotli out
        ['gzip, deflate, br, zstd', 'br', brotliDecompressSync],
        ['gzip, deflate', 'gzip', gunzipSync],
        ['deflate', undefined, (b: Buffer) => b],
        [undefined, undefined, (b: Buffer) => b],
      ] as const) {
        const res = await fastify.inject({
          url: '/assets/app.js',
          headers: accept ? { 'accept-encoding': accept } : {},
        })
        const label = String(accept)
        expect([res.statusCode, res.headers['content-encoding']], label).toEqual([200, encoding])
        expect(res.headers['content-type'], label).toMatch(/javascript; charset=utf-8$/)
        expect(res.headers['cache-control'], label).toBe('public, max-age=31536000, immutable')
        expect(res.headers.vary, label).toMatch(/accept-encoding/i)
        expect(read(res.rawPayload).toString(), label).toBe('export {}')
      }
      // the page itself is written per request, never from a file
      const page = await fastify.inject({ url: '/index.html', headers: { 'accept-encoding': 'br' } })
      expect([page.statusCode, page.headers['content-encoding']]).toEqual([200, undefined])
      expect(page.body).toContain('<html data-theme=')
    } finally {
      await fastify.close()
    }
  })
})

// ---- contrast of the presets, as styles.css defines them ----

type Oklch = [number, number, number]

/** OKLCH → sRGB (clipped), then WCAG relative luminance. */
function luminance([l, c, h]: Oklch): number {
  const a = c * Math.cos((h * Math.PI) / 180)
  const b = c * Math.sin((h * Math.PI) / 180)
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  const linear = [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ].map((x) => Math.min(1, Math.max(0, x)))
  return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0)
}
const contrast = (x: Oklch, y: Oklch) => {
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../web/src/styles.css'), 'utf8')
/** A preset's own block: [data-theme="x"] { … }. */
function preset(color: ThemeColor): Record<string, string> {
  const block = new RegExp(`\\[data-theme="${color}"\\]\\s*\\{([^}]*)\\}`).exec(css)?.[1]
  if (!block) throw new Error(`styles.css has no block for ${color}`)
  return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]?.trim()]))
}
const BASE = /:root,\s*\.dark\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
/** An oklch(L C H) value. */
function oklch(value: string | undefined): Oklch {
  const m = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(value ?? '')
  if (!m) throw new Error(`not an oklch value this test reads: ${value}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/** OKLCH → sRGB hex, as a browser draws it (clipped, gamma-encoded, rounded). */
function hex([l, c, h]: Oklch): number[] {
  const a = c * Math.cos((h * Math.PI) / 180)
  const b = c * Math.sin((h * Math.PI) / 180)
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ].map((x) => {
    const v = Math.min(1, Math.max(0, x))
    return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055))
  })
}
const channels = (h: string) => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16))
/** A neutral's value in the base block. */
const neutral = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(BASE)?.[1]

describe('contrast of the presets (styles.css)', () => {
  it('has a block for every preset and nothing else', () => {
    const named = [...css.matchAll(/\[data-theme="([\w-]+)"\]/g)].map((m) => m[1])
    expect(new Set(named)).toEqual(new Set(THEME_COLORS))
  })

  it.each(THEME_COLORS)('%s: buttons and primary text read well on the page and on cards', (color) => {
    const vars = preset(color)
    const primary = oklch(vars['--primary'])
    const button = contrast(primary, oklch(vars['--primary-foreground']))
    const onPage = contrast(primary, oklch(neutral('--background')))
    const onCard = contrast(primary, oklch(neutral('--card')))
    if (color === 'violet') {
      // the first default, kept as it was so an install that chose it looks the same after the upgrade: AA for its
      // buttons
      expect(button).toBeGreaterThanOrEqual(4.5)
      return
    }
    // the other presets: AAA for buttons, AA with room for links and highlighted text
    expect(button).toBeGreaterThanOrEqual(7)
    expect(onPage).toBeGreaterThanOrEqual(5)
    expect(onCard).toBeGreaterThanOrEqual(5)
  })

  it('keeps staged changes apart from the accent colour', () => {
    for (const color of THEME_COLORS) {
      const vars = preset(color)
      if (color === 'violet') continue
      const [, , primaryHue] = oklch(vars['--primary'])
      const [, , stagedHue] = oklch(vars['--staged'])
      const apart = Math.abs(((primaryHue - stagedHue + 540) % 360) - 180)
      expect(apart, color).toBeGreaterThanOrEqual(40)
    }
  })

  it("keeps the arrow of a version beyond a service's tag apart from an update's (the accent colour)", () => {
    for (const color of THEME_COLORS) {
      const vars = preset(color)
      const [, , primaryHue] = oklch(vars['--primary'])
      const newer = oklch(vars['--newer'])
      const apart = Math.abs(((primaryHue - newer[2] + 540) % 360) - 180)
      expect(apart, color).toBeGreaterThanOrEqual(40)
      // drawn as text on the page and on cards, like the accent colour's
      expect(contrast(newer, oklch(neutral('--background'))), color).toBeGreaterThanOrEqual(5)
      expect(contrast(newer, oklch(neutral('--card'))), color).toBeGreaterThanOrEqual(5)
      // a card can show both: a newer arrow of the staged colour's hue is clearly lighter than its staged marks
      const staged = oklch(vars['--staged'])
      if (Math.abs(((staged[2] - newer[2] + 540) % 360) - 180) < 40)
        expect(newer[0] - staged[0], color).toBeGreaterThanOrEqual(0.1)
    }
  })

  it('keeps the page neutral: no neutral takes a hue from the accent colour', () => {
    expect(css).not.toContain('--tint')
    for (const name of ['--background', '--card', '--popover', '--muted', '--accent', '--sidebar', '--log'])
      expect(oklch(neutral(name))[1], name).toBe(0)
  })

  it.each(THEME_COLORS)('%s: the favicon draws in the colours styles.css gives the preset', (color) => {
    const vars = preset(color)
    const [tile, mark] = THEME_HEX[color]
    for (const [value, drawn] of [
      [vars['--primary'], tile],
      [vars['--primary-foreground'], mark],
    ] as const) {
      const want = hex(oklch(value))
      channels(drawn).forEach((c, i) => {
        expect(Math.abs(c - (want[i] ?? 0)), `${color} ${drawn}`).toBeLessThanOrEqual(1)
      })
    }
    expect(faviconSvg(color)).toContain(`fill="${tile}"`)
    // the mark's container is filled and its ring is a stroke, both in the mark's colour
    expect(faviconSvg(color)).toContain(`d="${STATION_MARK.container}" fill="${mark}"`)
    expect(faviconSvg(color)).toContain(`d="${STATION_MARK.ring}" fill="none" stroke="${mark}"`)
  })

  it("serves the default colour's favicon as the static file the Vite dev server uses", () => {
    const file = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../../web/public/favicon.svg'),
      'utf8',
    )
    expect(file).toBe(faviconSvg(DEFAULT_THEME_COLOR))
  })
})
