/**
 * A syntax check of a file's text as it is edited (the Files page says what it finds in the status line under the
 * editor): YAML and JSON, told by the file's name. What it finds is a warning, never a refusal: some apps read a
 * dialect of their own (comments in JSON, templates in YAML), and the file is the user's.
 */
import { fileBaseName } from '@space-station/shared'
import { parseAllDocuments } from 'yaml'

export type SyntaxKind = 'yaml' | 'json'

export interface SyntaxProblem {
  kind: SyntaxKind
  /** Where it is, from 1; null when the parser does not say. */
  line: number | null
  column: number | null
  /** What is wrong, in the parser's words, without the place. */
  message: string
}

/** The syntax a file's name promises; null for one that is not checked. */
export function syntaxKindOf(path: string): SyntaxKind | null {
  const name = fileBaseName(path).toLowerCase()
  if (name.endsWith('.yml') || name.endsWith('.yaml')) return 'yaml'
  return name.endsWith('.json') ? 'json' : null
}

/** The line and column, from 1, of a position in a text. */
function placeOf(text: string, position: number): { line: number; column: number } {
  const before = text.slice(0, position)
  const line = before.split('\n').length
  return { line, column: position - (before.lastIndexOf('\n') + 1) + 1 }
}

function yamlProblem(text: string): SyntaxProblem | null {
  for (const doc of parseAllDocuments(text)) {
    const err = doc.errors[0]
    if (!err) continue
    const at = err.linePos?.[0]
    return {
      kind: 'yaml',
      line: at?.line ?? null,
      column: at?.col ?? null,
      // the first line, without the place it repeats and the excerpt that follows it
      message: (err.message.split('\n')[0] ?? '').replace(/ at line \d+, column \d+:?$/, ''),
    }
  }
  return null
}

function jsonProblem(text: string): SyntaxProblem | null {
  try {
    JSON.parse(text)
    return null
  } catch (err) {
    const said = err instanceof Error ? err.message : String(err)
    const place = /\(line (\d+) column (\d+)\)/.exec(said)
    const position = /at position (\d+)/.exec(said)
    const at = place
      ? { line: Number(place[1]), column: Number(place[2]) }
      : position
        ? placeOf(text, Number(position[1]))
        : null
    return {
      kind: 'json',
      line: at?.line ?? null,
      column: at?.column ?? null,
      message:
        text.trim() === ''
          ? 'The file is empty, which is not JSON'
          : said
              .replace(/ in JSON at position \d+( \(line \d+ column \d+\))?/, '')
              // the excerpt of the text some messages quote: the editor shows the line
              .replace(/, ".*" is not valid JSON$/s, ''),
    }
  }
}

/** What a parser of the file's kind would trip over first; null when it reads, or when the kind is not checked. */
export function fileSyntaxProblem(path: string, text: string): SyntaxProblem | null {
  const kind = syntaxKindOf(path)
  if (kind === 'yaml') return yamlProblem(text)
  return kind === 'json' ? jsonProblem(text) : null
}
