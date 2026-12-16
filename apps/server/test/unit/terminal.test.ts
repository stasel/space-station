import { describe, expect, it } from 'vitest'
import { FirstLineReader, parsePidLine, TERMINAL_START } from '#/docker/terminal.ts'

// The start of a terminal's shell (docker/terminal.ts): the script prints the shell's PID on its first line, which the
// server reads off the TTY's output, however Docker cut it into chunks, and never passes on to the browser.

/**
 * Feeds the chunks one by one, as openTerminal does: the line, what follows it (the rest of that chunk, then the chunks
 * after it, which go straight to the output) and the chunk the line ended in.
 */
function feed(chunks: string[]) {
  const reader = new FirstLineReader()
  for (const [i, c] of chunks.entries()) {
    const r = reader.push(Buffer.from(c))
    if (r) return { line: r.line, rest: r.rest.toString() + chunks.slice(i + 1).join(''), at: i }
  }
  return { line: null, rest: null, at: -1, text: reader.text() }
}

describe('FirstLineReader', () => {
  it('reads the line and keeps what came after it, however the chunks are cut', () => {
    const whole = '1234\r\n/ # '
    for (let cut = 0; cut <= whole.length; cut++) {
      const r = feed([whole.slice(0, cut), whole.slice(cut)])
      expect(r.line, `cut at ${cut}`).toBe('1234')
      expect(r.rest, `cut at ${cut}`).toBe('/ # ')
    }
    expect(feed(['1', '2', '3', '4', '\r', '\n'])).toEqual({ line: '1234', rest: '', at: 5 })
  })

  it('takes "\\n" alone as a line end too', () => {
    expect(feed(['7\nprompt'])).toEqual({ line: '7', rest: 'prompt', at: 0 })
  })

  it('waits while no line end came, and keeps what came for a stream that ended', () => {
    const r = feed(['OCI runtime exec failed: ', 'exec: "sh": not found'])
    expect(r.line).toBeNull()
    expect(r.text).toBe('OCI runtime exec failed: exec: "sh": not found')
  })

  it('gives up waiting after 4 KiB without a line end', () => {
    const r = feed(['x'.repeat(4000), 'y'.repeat(200)])
    expect(r.line).toBe(`${'x'.repeat(4000)}${'y'.repeat(200)}`)
    expect(r.rest).toBe('')
  })

  it('keeps multi-byte characters cut between chunks whole', () => {
    const bytes = Buffer.from('42\r\n€ ok')
    const reader = new FirstLineReader()
    expect(reader.push(bytes.subarray(0, 5))).toEqual({ line: '42', rest: bytes.subarray(4, 5) })
  })
})

describe('parsePidLine', () => {
  it('takes a positive whole number only', () => {
    expect(parsePidLine('1')).toBe(1)
    expect(parsePidLine('4194304')).toBe(4194304)
    for (const line of ['', '0', '012', '-3', '12a', ' 12', '1.5', 'OCI runtime exec failed', '12345678901'])
      expect(parsePidLine(line), line).toBeNull()
  })
})

describe('TERMINAL_START', () => {
  it('prints the PID first, then becomes bash or sh in the same process', () => {
    expect(TERMINAL_START.startsWith('echo "$$";')).toBe(true)
    // `exec` keeps the PID: the one printed is the shell the terminal talks to, and the one end() signals
    expect(TERMINAL_START).toContain('exec bash')
    expect(TERMINAL_START).toMatch(/exec sh$/)
  })
})
