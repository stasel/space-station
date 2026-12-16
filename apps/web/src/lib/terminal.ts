/**
 * The Terminal tab's rules (features/service-terminal.tsx): its colours, the keys it keeps from the shell, what it
 * says once the shell ended, and which user switch it offers. Pure, so the unit tests import it (no imports from the
 * web app).
 */
import { isRootUser, type TerminalServerMessage } from '@space-station/shared'

/** The font the log viewer uses, bundled with the app (styles.css). */
export const TERMINAL_FONT = '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, monospace'
export const TERMINAL_FONT_SIZE = 13

/**
 * The panel is dark only: the log viewer's background (--log, oklch(0.14 0 0)) and the page's text (--foreground),
 * with ANSI colours that read on it. xterm.js's ITheme in shape; not typed by it here, as its typings bring the DOM's
 * into whatever imports this file (the server's unit tests, whose WebSocket is Node's).
 */
export const TERMINAL_THEME = {
  background: '#090909',
  foreground: '#f2f2f2',
  cursor: '#f2f2f2',
  cursorAccent: '#090909',
  selectionBackground: 'rgba(255, 255, 255, 0.25)',
  black: '#1c1c1c',
  red: '#f2777a',
  green: '#6fcf97',
  yellow: '#f2c94c',
  blue: '#6aa9ff',
  magenta: '#d08cf2',
  cyan: '#56c8d8',
  white: '#d4d4d4',
  brightBlack: '#6b6b6b',
  brightRed: '#ff9a9c',
  brightGreen: '#8fe3b0',
  brightYellow: '#ffe08a',
  brightBlue: '#9cc6ff',
  brightMagenta: '#e2b3ff',
  brightCyan: '#8ae0ea',
  brightWhite: '#f5f5f5',
} as const

/** What these rules read of a KeyboardEvent (spelled out: the server's unit tests have no DOM types). */
interface Keys {
  key: string
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
}

/**
 * The key that takes the focus out of the terminal, where Tab and Escape belong to the shell: Ctrl+M, or Ctrl+Shift+M
 * on a Mac, as code editors on the web have it. The shell loses nothing: Ctrl+M is Enter there.
 */
export function leavesTerminal(e: Keys, mac: boolean): boolean {
  return e.ctrlKey && !e.altKey && !e.metaKey && e.shiftKey === mac && e.key.toLowerCase() === 'm'
}

/** How the hint names that key. */
export function leaveKeyName(mac: boolean): string {
  return mac ? 'Control+Shift+M' : 'Ctrl+M'
}

/**
 * What a key does beyond the shell, off a Mac (where Cmd+C and Cmd+V copy and paste and never reach it): Ctrl+Shift+C
 * copies the selection, Ctrl+V and Ctrl+Shift+V paste. Null for every other key, which goes to the shell (Ctrl+C
 * interrupts, as it should).
 */
export function clipboardKey(e: Keys, mac: boolean): 'copy' | 'paste' | null {
  if (mac || !e.ctrlKey || e.altKey || e.metaKey) return null
  const key = e.key.toLowerCase()
  if (key === 'c' && e.shiftKey) return 'copy'
  if (key === 'v') return 'paste'
  return null
}

/** The socket's address for a path of this origin: wss under https. */
export function terminalSocketUrl(location: { protocol: string; host: string }, path: string): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`
}

/** The line the tab shows once the shell ended: the container stopping says so, an exit code other than 0 too. */
export function exitText(m: Extract<TerminalServerMessage, { type: 'exit' }>): string {
  if (m.stopped) return 'The container stopped'
  return m.code === null || m.code === 0 ? 'The shell ended' : `The shell ended with code ${m.code}`
}

/**
 * The user switch the tab offers: to root while the shell runs as the container's own user (unless that is root
 * already), back to that user while it runs as root on request, none otherwise.
 */
export function userSwitch(asRoot: boolean, containerUser: string): 'root' | 'container' | null {
  if (asRoot) return isRootUser(containerUser) ? null : 'container'
  return isRootUser(containerUser) ? null : 'root'
}

/** The bytes of a string xterm.js hands over as binary (`onBinary`: one character per byte). */
export function binaryBytes(data: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff)
}
