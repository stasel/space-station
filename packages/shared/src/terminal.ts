/**
 * The messages of a service's terminal: the WebSocket at `terminalPath(serviceId)` (the server's http/terminal.ts),
 * which the service sheet's Terminal tab opens (the web's features/service-terminal.tsx). A binary frame carries the
 * terminal's bytes, typed input one way and output the other; a text frame is one of the JSON messages below.
 */
import { z } from 'zod'
import { SESSION_KEY_MAX_LENGTH } from './session.ts'

/**
 * The close code of a WebSocket whose session ended (signed out, revoked or expired): the browser signs in again. The
 * server's auth/socket-registry.ts closes the tRPC socket and the terminal's with it.
 */
export const SESSION_ENDED_CLOSE_CODE = 4401

/** The sizes a terminal may have, in characters: xterm.js reports what fits, the server passes it to Docker. */
export const TERMINAL_COLS = { min: 2, max: 500 } as const
export const TERMINAL_ROWS = { min: 1, max: 200 } as const

const cols = z.number().int().min(TERMINAL_COLS.min).max(TERMINAL_COLS.max)
const rows = z.number().int().min(TERMINAL_ROWS.min).max(TERMINAL_ROWS.max)

/**
 * What the browser sends besides typed input: the terminal's new size, and `auth`, the session key (session.ts) of a
 * session signed in over plain HTTP. `auth` is the first message on such a socket; the server opens nothing before it.
 */
export const terminalClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('resize'), cols, rows }),
  z.object({ type: z.literal('auth'), key: z.string().min(1).max(SESSION_KEY_MAX_LENGTH) }),
])
export type TerminalClientMessage = z.infer<typeof terminalClientMessageSchema>

/**
 * What the server sends besides output. `ready`: the shell runs, as `user`, in a container whose own user is
 * `containerUser` (both as `terminalUser` names them). `exit`: the shell ended with `code` (null when Docker no longer
 * knew), and `stopped` says the container stopped with it (stopped, or replaced by a deploy). `error`: the terminal
 * could not open, or broke; the server closes the socket after it.
 */
export const terminalServerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), user: z.string(), containerUser: z.string() }),
  z.object({ type: z.literal('exit'), code: z.number().int().nullable(), stopped: z.boolean() }),
  z.object({ type: z.literal('error'), message: z.string() }),
])
export type TerminalServerMessage = z.infer<typeof terminalServerMessageSchema>

function parseJson<T>(schema: z.ZodType<T>, text: string): T | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  const r = schema.safeParse(value)
  return r.success ? r.data : null
}

/** A text frame from the browser, or null when it is no message the server knows. */
export function parseTerminalClientMessage(text: string): TerminalClientMessage | null {
  return parseJson(terminalClientMessageSchema, text)
}

/** A text frame from the server, or null when it is no message the browser knows. */
export function parseTerminalServerMessage(text: string): TerminalServerMessage | null {
  return parseJson(terminalServerMessageSchema, text)
}

/** Whether a terminal of these columns and rows may open: both whole numbers within the limits. */
export function validTerminalSize(c: number, r: number): boolean {
  return cols.safeParse(c).success && rows.safeParse(r).success
}

/** The path of a service's terminal WebSocket. `root` opens the shell as root rather than the container's user. */
export function terminalPath(serviceId: string, size: { cols: number; rows: number }, root = false): string {
  // numbers and a flag only: nothing in the query needs encoding
  const q = `cols=${Math.trunc(size.cols)}&rows=${Math.trunc(size.rows)}${root ? '&root=1' : ''}`
  return `/api/services/${encodeURIComponent(serviceId)}/terminal?${q}`
}

/** A container's user as Docker gives it (`Config.User`: '' is root, else "name", "uid" or "uid:gid"), to show. */
export function terminalUser(configUser: string): string {
  return configUser.trim() === '' ? 'root' : configUser.trim()
}

/** Whether a user, as `terminalUser` names it or Docker gives it, is root (uid 0), whatever its group. */
export function isRootUser(user: string): boolean {
  const name = user.trim().split(':')[0] ?? ''
  return name === '' || name === 'root' || name === '0'
}
