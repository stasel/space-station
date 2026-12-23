/**
 * Split a command line into argv the way a POSIX shell would, without expanding anything.
 * Used for the Command / Entrypoint fields; the result goes into Docker's Cmd array, never through a shell.
 */
export function parseShellWords(input: string): string[] {
  const words: string[] = []
  let current = ''
  let inWord = false
  let i = 0
  while (i < input.length) {
    const ch = input[i] as string
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (inWord) {
        words.push(current)
        current = ''
        inWord = false
      }
      i++
      continue
    }
    // a line continued on the next one: a shell drops the backslash and the line break, so they start no word. One at
    // the end of the text continues nothing.
    if (ch === '\\' && (input[i + 1] ?? '\n') === '\n') {
      i += 2
      continue
    }
    inWord = true
    if (ch === "'") {
      const end = input.indexOf("'", i + 1)
      if (end === -1) throw new Error('Unterminated single quote')
      current += input.slice(i + 1, end)
      i = end + 1
      continue
    }
    if (ch === '"') {
      i++
      let closed = false
      while (i < input.length) {
        const c = input[i] as string
        if (c === '"') {
          closed = true
          i++
          break
        }
        if (c === '\\' && i + 1 < input.length && '"\\$`\n'.includes(input[i + 1] as string)) {
          if (input[i + 1] !== '\n') current += input[i + 1]
          i += 2
          continue
        }
        current += c
        i++
      }
      if (!closed) throw new Error('Unterminated double quote')
      continue
    }
    if (ch === '\\') {
      current += input[i + 1]
      i += 2
      continue
    }
    current += ch
    i++
  }
  if (inWord) words.push(current)
  return words
}

const SAFE_WORD = /^[A-Za-z0-9_./:=@%+,-]+$/

export function formatShellWords(words: readonly string[]): string {
  return words.map((w) => (SAFE_WORD.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(' ')
}
