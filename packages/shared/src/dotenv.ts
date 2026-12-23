/**
 * A small .env parser and serializer with no interpolation: values never pass through a shell or compose,
 * so `$`, `#`, quotes and newlines are kept exactly as written.
 *
 * - `KEY=value`, optional `export ` prefix, `#` comment lines and blank lines
 * - unquoted values end at ` #` (an inline comment, also right after the `=`) and are trimmed
 * - 'single quotes' are literal and may span lines
 * - "double quotes" may span lines and understand \n \r \t \\ \" \$ escapes
 * - names and values longer than the panel stores are errors, on the line where the variable starts
 */

import { ENV_KEY_MAX, LOOSE_ENV_KEY_RE, RESERVED_ENV_KEY, VARIABLE_VALUE_MAX } from './ids.ts'

export interface DotenvEntry {
  key: string
  value: string
}

/** One assignment of the text, for a reader that fills in the `${…}` in it. */
export interface DotenvAssignment extends DotenvEntry {
  /** The value with `$$` for each $ that is only a $: in 'single quotes', or written as \$ in "double". */
  template: string
}

export interface DotenvError {
  line: number
  message: string
}

export interface DotenvResult {
  /** Each name once, with its last value. */
  entries: DotenvEntry[]
  /** Every assignment in the order of the text, also those of a name set again further down. */
  assignments: DotenvAssignment[]
  errors: DotenvError[]
}

export function parseDotenv(source: string): DotenvResult {
  const text = source.replace(/\r\n?/g, '\n')
  const entries = new Map<string, string>()
  const errors: DotenvError[] = []
  const assignments: DotenvAssignment[] = []
  let i = 0
  let line = 1

  const add = (key: string, value: string, at: number, template = value) => {
    if (key.length > ENV_KEY_MAX)
      errors.push({
        line: at,
        message: `Variable name ${key.slice(0, 24)}… is longer than ${ENV_KEY_MAX} characters`,
      })
    else if (key === RESERVED_ENV_KEY) errors.push({ line: at, message: `${key} is a reserved name` })
    else if (value.length > VARIABLE_VALUE_MAX)
      errors.push({
        line: at,
        message: `Value of ${key} is longer than ${VARIABLE_VALUE_MAX.toLocaleString('en-US')} characters`,
      })
    else {
      entries.delete(key)
      entries.set(key, value)
      assignments.push({ key, value, template })
    }
  }

  const atEnd = () => i >= text.length
  const skipToLineEnd = () => {
    while (!atEnd() && text[i] !== '\n') i++
  }

  while (!atEnd()) {
    const startLine = line
    // leading whitespace
    while (!atEnd() && (text[i] === ' ' || text[i] === '\t')) i++
    if (atEnd()) break
    if (text[i] === '\n') {
      i++
      line++
      continue
    }
    if (text[i] === '#') {
      skipToLineEnd()
      continue
    }
    if (text.startsWith('export ', i)) {
      i += 7
      while (!atEnd() && (text[i] === ' ' || text[i] === '\t')) i++
    }
    const keyStart = i
    while (!atEnd() && text[i] !== '=' && text[i] !== '\n') i++
    if (atEnd() || text[i] === '\n') {
      errors.push({ line: startLine, message: 'Expected KEY=value' })
      continue
    }
    const key = text.slice(keyStart, i).trim()
    i++ // '='
    if (!LOOSE_ENV_KEY_RE.test(key)) {
      errors.push({ line: startLine, message: `Invalid variable name "${key}"` })
      skipToLineEnd()
      continue
    }
    const valueStart = i
    while (!atEnd() && (text[i] === ' ' || text[i] === '\t')) i++

    const quote = text[i]
    if (quote === '"' || quote === "'") {
      i++
      let value = ''
      let template = ''
      let closed = false
      while (!atEnd()) {
        const ch = text[i] as string
        if (ch === quote) {
          closed = true
          i++
          break
        }
        if (ch === '\n') line++
        if (quote === '"' && ch === '\\' && i + 1 < text.length) {
          const next = text[i + 1] as string
          const mapped = (
            { n: '\n', r: '\r', t: '\t', '\\': '\\', '"': '"', $: '$' } as Record<string, string>
          )[next]
          if (mapped !== undefined) {
            value += mapped
            template += next === '$' ? '$$' : mapped
            i += 2
            continue
          }
        }
        value += ch
        template += quote === "'" && ch === '$' ? '$$' : ch
        i++
      }
      if (!closed) {
        errors.push({ line: startLine, message: `Missing closing ${quote}` })
        break
      }
      // only whitespace or a comment may follow the closing quote
      let rest = ''
      while (!atEnd() && text[i] !== '\n') rest += text[i++]
      const trimmed = rest.trim()
      if (trimmed !== '' && !trimmed.startsWith('#')) {
        errors.push({ line, message: `Unexpected text after the closing quote of ${key}` })
        continue
      }
      add(key, value, startLine, template)
      continue
    }

    // from right after the '=': the blank before a # may be the only thing there (`KEY= # note` is an empty value)
    i = valueStart
    let raw = ''
    while (!atEnd() && text[i] !== '\n') raw += text[i++]
    const comment = raw.search(/[ \t]#/)
    if (comment !== -1) raw = raw.slice(0, comment)
    add(key, raw.trim(), startLine)
  }

  return { entries: [...entries].map(([key, value]) => ({ key, value })), assignments, errors }
}

const SAFE_UNQUOTED = /^[A-Za-z0-9_./:@%+,=~^-]*$/

export function serializeValue(value: string): string {
  if (SAFE_UNQUOTED.test(value)) return value
  if (!value.includes("'") && !value.includes('\n') && !value.includes('\r')) return `'${value}'`
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
  return `"${escaped}"`
}

export function serializeDotenv(entries: readonly DotenvEntry[]): string {
  return entries.map((e) => `${e.key}=${serializeValue(e.value)}`).join('\n') + (entries.length ? '\n' : '')
}
