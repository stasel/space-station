/**
 * Puts the accent colour on `<html data-theme>`. In production the server already wrote it into index.html, so the
 * first paint is right; on the Vite dev server (which serves index.html itself) the last colour this browser saw
 * comes from localStorage until auth.state answers. ThemeSync (router.tsx) keeps it in step with the server.
 */
import { DEFAULT_THEME_COLOR, parseThemeColor, type ThemeColor } from '@space-station/shared'

const KEY = 'space-station.theme'

export function applyTheme(color: ThemeColor): void {
  document.documentElement.dataset.theme = color
  try {
    localStorage.setItem(KEY, color)
  } catch {
    // storage can be unavailable (private mode, quota): the server's value still applies on the next load
  }
}

/** Before the first render: keeps the server's value, else the cached one, else the default. */
export function applyCachedTheme(): void {
  if (document.documentElement.dataset.theme) return
  let cached: string | null = null
  try {
    cached = localStorage.getItem(KEY)
  } catch {}
  document.documentElement.dataset.theme = cached ? parseThemeColor(cached) : DEFAULT_THEME_COLOR
}
