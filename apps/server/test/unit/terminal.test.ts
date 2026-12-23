import { Duplex } from 'node:stream'
import type Docker from 'dockerode'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  containerStopped,
  FirstLineReader,
  openTerminal,
  parsePidLine,
  TERMINAL_START,
} from '#/docker/terminal.ts'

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

describe('openTerminal', () => {
  /** An exec whose connection the test writes to, ends or breaks. */
  async function opened() {
    const stream = new Duplex({ read() {}, write: (_chunk, _enc, cb) => cb() })
    const container = {
      exec: async () => ({
        start: async () => stream,
        inspect: async () => ({ Running: false, ExitCode: 0 }),
      }),
    } as unknown as Docker.Container
    const opening = openTerminal({} as Docker, container, { cols: 80, rows: 24, root: false })
    stream.push('42\r\n/ # ')
    const t = await opening
    let text = ''
    t.output.on('data', (c: Buffer) => {
      text += c.toString()
    })
    const ended = new Promise<void>((r) => t.output.once('end', r))
    return { stream, t, ended, text: () => text }
  }

  it('ends its output with the shell', async () => {
    const { stream, t, ended, text } = await opened()
    expect(t.pid).toBe(42)
    stream.push('exit\r\n')
    stream.push(null)
    await ended
    expect(text()).toBe('/ # exit\r\n')
    expect(await t.exited).toBe(0)
  })

  it('ends its output when the connection to Docker breaks, so the browser is told', async () => {
    const { stream, t, ended, text } = await opened()
    stream.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
    await ended
    expect(text()).toBe('/ # ')
    expect(await t.exited).toBe(0)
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

describe('containerStopped', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  const STARTED = '2026-01-01T10:00:00Z'
  type State = { Running: boolean; StartedAt: string }
  const up: State = { Running: true, StartedAt: STARTED }
  const down: State = { Running: false, StartedAt: STARTED }

  /** What it says of a container whose inspects answer `states` in turn (the last one from then on), and the asks. */
  async function ask(states: (State | Error)[], code: number | null) {
    let asked = 0
    const container = {
      inspect: async () => {
        const state = states[Math.min(asked++, states.length - 1)]
        if (state instanceof Error) throw state
        return { State: state }
      },
    } as unknown as Docker.Container
    const answer = containerStopped(container, STARTED, code)
    await vi.runAllTimersAsync()
    return { stopped: await answer, asked }
  }

  it('asks again after a killed shell, as Docker records the stop a moment later', async () => {
    expect(await ask([up, up, down], 137)).toEqual({ stopped: true, asked: 3 })
    expect(await ask([up, down], null)).toEqual({ stopped: true, asked: 2 })
  })

  it('says a container that goes on running did not stop, at once unless the shell was killed', async () => {
    expect(await ask([up], 0)).toEqual({ stopped: false, asked: 1 })
    const killed = await ask([up], 137)
    expect(killed.stopped).toBe(false)
    expect(killed.asked).toBeGreaterThan(1)
  })

  it('takes one that is gone, or started again since, as stopped', async () => {
    expect((await ask([new Error('no such container')], 137)).stopped).toBe(true)
    expect((await ask([{ Running: true, StartedAt: '2026-01-01T11:00:00Z' }], 137)).stopped).toBe(true)
  })
})
