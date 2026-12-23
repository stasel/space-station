/**
 * The settings the service sheet edits as text: commands as shell words (the Deploy section), and the Advanced
 * section's fields with one item per line (devices, tmpfs mounts, sysctls, labels). What is stored can hold what its
 * text cannot say (an empty command, a label of several lines, a device path with a colon), so what the user leaves
 * alone is kept as stored rather than read back from the text: opening a section is no edit, and staging another
 * field changes nothing else. Pure, so the unit tests import it (no imports from the web app).
 */
import { type Advanced, formatShellWords, parseShellWords } from '@space-station/shared'

// ── Commands ──────────────────────────────────────────────────────────────────

/** A command as shell words; '' for none. */
export function commandText(argv: readonly string[] | null): string {
  return argv ? formatShellWords(argv) : ''
}

/** What a command field's text says: the argv, null when empty, or why it cannot be read. */
export function readCommand(text: string): { value: string[] | null; error: string | null } {
  if (!text.trim()) return { value: null, error: null }
  try {
    return { value: parseShellWords(text), error: null }
  } catch (err) {
    return { value: null, error: (err as Error).message }
  }
}

/**
 * The start command or the entrypoint while it is edited. `typed` is null until the user types in the field: the
 * value is then the stored one, as the text is empty both for [] (an entrypoint of none, which switches the image's
 * off) and for null (the image's own). A field the user empties is the image's own.
 */
export function editedCommand(
  typed: string | null,
  stored: string[] | null,
): { text: string; value: string[] | null; error: string | null } {
  if (typed === null) return { text: commandText(stored), value: stored, error: null }
  return { text: typed, ...readCommand(typed) }
}

// ── One item per line ─────────────────────────────────────────────────────────

/** The lines that say something, trimmed. */
export function lines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
}

/** A text field gives its line breaks back as \n, whatever they were stored as. */
const unixBreaks = (text: string) => text.replace(/\r\n?/g, '\n')

/**
 * The items of a text with one per line. A stored item whose text is still there, on lines of its own, stays as it is
 * stored, whatever `parse` would make of it (it may span several lines); every other line is parsed. The line breaks a
 * stored item ends in don't count: the next item is typed on the empty line they leave.
 */
function readItems<T>(
  text: string,
  stored: readonly { text: string; value: T }[],
  parse: (line: string) => T,
): T[] {
  const kept = stored.map((s) => ({ text: unixBreaks(s.text).replace(/\n+$/, ''), value: s.value }))
  const out: T[] = []
  let rest = `${unixBreaks(text)}\n`
  while (rest) {
    const item = kept.find((s) => rest.startsWith(`${s.text}\n`))
    const end = item ? item.text.length : rest.indexOf('\n')
    const line = rest.slice(0, end).trim()
    if (item) out.push(item.value)
    else if (line) out.push(parse(line))
    rest = rest.slice(end + 1)
  }
  return out
}

const entryText = ([key, value]: readonly [string, string]) => `${key}=${value}`

/** Labels or sysctls as "key=value" lines. */
export function recordText(record: Readonly<Record<string, string>>): string {
  return Object.entries(record).map(entryText).join('\n')
}

/** The labels or sysctls of a text; a line without "=" is a key with an empty value. */
export function readRecord(text: string, stored: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    readItems<readonly [string, string]>(
      text,
      Object.entries(stored).map((e) => ({ text: entryText(e), value: e })),
      (line) => {
        const i = line.indexOf('=')
        return i > 0 ? [line.slice(0, i).trim(), line.slice(i + 1).trim()] : [line, '']
      },
    ),
  )
}

type Device = Advanced['devices'][number]

const deviceText = (d: Device) => `${d.hostPath}:${d.containerPath}:${d.permissions}`

/** Devices as "host path:container path:permissions" lines. */
export function devicesText(devices: readonly Device[]): string {
  return devices.map(deviceText).join('\n')
}

/** The devices of a text: the container path is the host path when left out, and the permissions are rwm. */
export function readDevices(text: string, stored: readonly Device[]): Device[] {
  return readItems<Device>(
    text,
    stored.map((d) => ({ text: deviceText(d), value: d })),
    (line) => {
      const [hostPath = '', containerPath, permissions] = line.split(':')
      return { hostPath, containerPath: containerPath || hostPath, permissions: permissions || 'rwm' }
    },
  )
}

/** tmpfs mounts as "path" or "path:size in MB" lines. */
export function tmpfsText(tmpfs: Advanced['tmpfs']): string {
  return tmpfs.map((t) => (t.sizeMb ? `${t.target}:${t.sizeMb}` : t.target)).join('\n')
}

/** tmpfs lines are "path" or "path:size in MB". Lines in any other form are returned as invalid, never guessed. */
export function readTmpfs(text: string): { value: Advanced['tmpfs']; invalid: string[] } {
  const value: Advanced['tmpfs'] = []
  const invalid: string[] = []
  for (const l of lines(text)) {
    const m = /^([^:]+?)\s*(?::\s*(\d+))?$/.exec(l)
    const sizeMb = m?.[2] === undefined ? null : Number(m[2])
    if (!m?.[1] || (sizeMb !== null && !(Number.isSafeInteger(sizeMb) && sizeMb > 0))) invalid.push(l)
    else value.push({ target: m[1], sizeMb })
  }
  return { value, invalid }
}
