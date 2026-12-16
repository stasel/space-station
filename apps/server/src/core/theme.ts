/**
 * The accent colour: a server-wide setting, so every browser and the sign-in page show the same one. http/server.ts
 * writes it on `<html data-theme>` when it serves index.html (no flash, no inline script under the CSP), and
 * auth.state returns it for the sign-in page and for other tabs after a change.
 */
import { faviconHref, parseThemeColor, type ThemeColor } from '@space-station/shared'
import type { App } from '#/app.ts'

export function themeColor(app: App): ThemeColor {
  return parseThemeColor(app.settings.get('themeColor'))
}

/**
 * index.html with the accent colour on its root element, and its favicon link pointing at the favicon in that colour
 * (/api/favicon.svg, http/server.ts). The value is one of the presets (a zod enum), never user text, so it is safe
 * inside the attributes. HTML without that link keeps everything else as it is.
 */
export function renderIndexHtml(html: string, color: ThemeColor): string {
  return html
    .replace(/<html\b/, `<html data-theme="${color}"`)
    .replace(/(<link rel="icon"[^>]*\shref=")\/favicon\.svg"/, `$1${faviconHref(color)}"`)
}
