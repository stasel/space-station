/**
 * An interactive shell in a container, for the service sheet's Terminal tab (http/terminal.ts carries it over a
 * WebSocket). Docker runs it as an exec with a TTY and stdin attached: bash when the image has it, else sh.
 *
 * Docker has no call that ends an exec, and a shell whose connection drops keeps running (Docker keeps its terminal
 * open). So the shell first prints its PID, as the container sees it, and `end()` signals that PID from a second,
 * short exec, as the same user: HUP, which an interactive shell passes on to its jobs, then KILL if it still runs. It
 * signals only while Docker says the exec still runs, so the PID is still the shell's own and never a reused one.
 */
import { PassThrough } from 'node:stream'
import type Docker from 'dockerode'
import { sleep } from '#/engine/locks.ts'
import { CALL_TIMEOUT_MS, isNotFound } from './client.ts'
import { execCollect } from './exec.ts'

/** Prints the shell's PID on a line of its own, then becomes bash when the image has it, else sh (the same process). */
export const TERMINAL_START = 'echo "$$"; if command -v bash >/dev/null 2>&1; then exec bash; fi; exec sh'

/** The image has no `sh` on its PATH (distroless and scratch images): there is nothing to open. */
export class NoShellError extends Error {
  override name = 'NoShellError'
  constructor() {
    super('This image has no shell, so a terminal cannot open.')
  }
}

/** The shell did not start: Docker's own words, or that it took too long. */
export class TerminalStartError extends Error {
  override name = 'TerminalStartError'
}

/** The longest first line read as the PID line; a longer one is no PID, and the start failed. */
const FIRST_LINE_MAX = 4096
/** How long the shell may take to print its PID. */
const START_TIMEOUT_MS = 15_000
/** How long `end()` waits for each signal to end the shell, checking every POLL_MS. */
const SIGNAL_WAIT_MS = 2000
const POLL_MS = 100

/**
 * Reads the first line of a stream cut into chunks anywhere: null until its "\n" came (or FIRST_LINE_MAX bytes did),
 * then the line without its line end, and the bytes after it.
 */
export class FirstLineReader {
  #buf: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): { line: string; rest: Buffer } | null {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk
    const nl = this.#buf.indexOf(0x0a)
    if (nl === -1 && this.#buf.length < FIRST_LINE_MAX) return null
    const end = nl === -1 ? this.#buf.length : nl
    const line = this.#buf.subarray(0, end).toString('utf8').replace(/\r$/, '')
    return { line, rest: this.#buf.subarray(nl === -1 ? end : nl + 1) }
  }

  /** What came so far, for a stream that ended before its first line did. */
  text(): string {
    return this.#buf.toString('utf8')
  }
}

/** The PID the start script printed, or null when the first line is something else (Docker's error message). */
export function parsePidLine(line: string): number | null {
  return /^[1-9]\d{0,9}$/.test(line) ? Number(line) : null
}

export interface TerminalOptions {
  cols: number
  rows: number
  /** Runs the shell as root (uid 0) rather than as the container's user. */
  root: boolean
}

export interface Terminal {
  /** The shell's PID inside the container. */
  readonly pid: number
  /** What the terminal prints, as it comes. Pausing it holds the shell's output back. */
  readonly output: PassThrough
  /** Types into the terminal. */
  write(data: Buffer): void
  resize(cols: number, rows: number): Promise<void>
  /** Settles once the shell has ended, with its exit code: null when Docker no longer knew it. */
  readonly exited: Promise<number | null>
  /** Ends the shell if it still runs and lets go of the connection. Safe to call again: the same promise. */
  end(): Promise<void>
}

/** How long Docker may take to record that a container stopped after it killed the shells in it. */
const STOP_WAIT_MS = 1000

/**
 * Whether the container stopped with the shell that ended in it with `code`. One that stopped and runs again since
 * (`startedAt` was its start when the shell opened) did too, and so did one that is gone. Docker kills the shells of a
 * container that stops a moment before it records the stop: after a killed shell (137, or no code) it is asked again
 * for a while, or a stop would read as a shell that failed.
 */
export async function containerStopped(
  container: Docker.Container,
  startedAt: string,
  code: number | null,
): Promise<boolean> {
  const killed = code === 137 || code === null
  for (let waited = 0; ; waited += POLL_MS) {
    const stopped = await container.inspect({ abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) }).then(
      ({ State }) => !State.Running || State.StartedAt !== startedAt,
      () => true,
    )
    if (stopped || !killed || waited >= STOP_WAIT_MS) return stopped
    await sleep(POLL_MS)
  }
}

/** Opens a shell in a running container. NoShellError or TerminalStartError when it cannot start. */
export async function openTerminal(
  docker: Docker,
  container: Docker.Container,
  opts: TerminalOptions,
): Promise<Terminal> {
  // the user of the shell, and of the exec that ends it: a signal needs no privilege between processes of one user
  const user = opts.root ? '0' : undefined
  const exec = await container.exec({
    Cmd: ['sh', '-c', TERMINAL_START],
    Env: ['TERM=xterm-256color'],
    User: user,
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: true,
    ConsoleSize: [opts.rows, opts.cols],
    abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  })
  const stream = await exec.start({ hijack: true, stdin: true, Tty: true })
  const inspect = () => exec.inspect({ abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) })

  // The first line is the PID, or Docker's message when the shell could not start. The stream is paused once the line
  // is in, so nothing after it is lost before it is piped on.
  const reader = new FirstLineReader()
  let first: { line: string; rest: Buffer; ended: boolean }
  try {
    first = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off()
        reject(new TerminalStartError('The shell did not start within 15 seconds'))
      }, START_TIMEOUT_MS)
      const onData = (chunk: Buffer) => {
        const r = reader.push(chunk)
        if (!r) return
        stream.pause()
        off()
        resolve({ ...r, ended: false })
      }
      const onEnd = () => {
        off()
        resolve({ line: reader.text().trim(), rest: Buffer.alloc(0), ended: true })
      }
      const onError = (err: Error) => {
        off()
        reject(err)
      }
      const off = () => {
        clearTimeout(timer)
        stream.off('data', onData)
        stream.off('end', onEnd)
        stream.off('close', onEnd)
        stream.off('error', onError)
      }
      stream.on('data', onData)
      stream.on('end', onEnd)
      stream.on('close', onEnd)
      stream.on('error', onError)
    })
  } catch (err) {
    stream.destroy()
    throw err
  }

  const pid = first.ended ? null : parsePidLine(first.line)
  if (pid === null) {
    stream.destroy()
    // Docker says "exec: "sh": executable file not found in $PATH", and the exec ends with 127
    const code = await inspect().then(
      (i) => i.ExitCode,
      () => null,
    )
    if (code === 127 || /executable file not found|no such file or directory/i.test(first.line))
      throw new NoShellError()
    throw new TerminalStartError(first.line || 'The shell did not start')
  }

  const output = new PassThrough()
  if (first.rest.length) output.write(first.rest)
  stream.pipe(output)
  // pipe() ends the output when the stream ends, but not when its connection fails: the terminal would stay open,
  // showing nothing, on a shell that nothing reaches any more
  stream.once('close', () => output.end())

  // Docker may close the stream a moment before it records that the exec ended: wait for that, briefly
  const exited = new Promise<number | null>((resolve) => {
    let done = false
    const finish = async () => {
      if (done) return
      done = true
      for (let waited = 0; ; waited += POLL_MS) {
        const info = await inspect().catch(() => null)
        if (!info) return resolve(null)
        if (!info.Running) return resolve(info.ExitCode)
        if (waited >= SIGNAL_WAIT_MS) return resolve(null)
        await sleep(POLL_MS)
      }
    }
    const onDone = () => void finish()
    stream.once('end', onDone)
    stream.once('close', onDone)
    stream.once('error', onDone)
  })

  /** Whether Docker says the shell still runs; false once the exec or its container is gone. */
  const running = async () => {
    try {
      return (await inspect()).Running
    } catch (err) {
      if (isNotFound(err)) return false
      throw err
    }
  }
  let ending: Promise<void> | null = null
  const end = () => {
    ending ??= (async () => {
      try {
        for (const signal of ['HUP', 'KILL']) {
          if (!(await running())) return
          await execCollect(docker, container, ['sh', '-c', `kill -${signal} "$1"`, 'sh', String(pid)], {
            user,
            timeoutMs: CALL_TIMEOUT_MS,
          })
          for (let waited = 0; waited < SIGNAL_WAIT_MS; waited += POLL_MS) {
            await sleep(POLL_MS)
            if (!(await running())) return
          }
        }
      } catch (err) {
        // the container went away meanwhile: its shells went with it
        if (!isNotFound(err)) throw err
      } finally {
        stream.destroy()
      }
    })()
    return ending
  }

  return {
    pid,
    output,
    write: (data) => {
      if (!stream.destroyed) stream.write(data)
    },
    resize: async (cols, rows) => {
      await exec.resize({ h: rows, w: cols })
    },
    exited,
    end,
  }
}
