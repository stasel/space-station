import { spawn } from 'node:child_process'

export interface RunOptions {
  cwd?: string
  /** Added to a minimal environment (PATH, HOME, LANG). The parent's env is never inherited. */
  env?: Record<string, string>
  /** Called for every complete output line (stdout and stderr). */
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void
  signal?: AbortSignal
  /** The longest the program may run: it is then stopped as a cancel stops it, and the result says `timedOut`. */
  timeoutMs?: number
  /** Keep stdout in the result (for small outputs such as git rev-parse). */
  capture?: boolean
}

export interface RunResult {
  code: number
  stdout: string
  /**
   * Always kept, for error messages: the last STDERR_TAIL characters, from a line start (a failure's reason comes
   * last, e.g. BuildKit's "ERROR: failed to solve").
   */
  stderr: string
  /** The program was still running after `timeoutMs` and was stopped; `code` is then never 0. */
  timedOut?: true
}

/** How much of the end of stderr is kept. */
export const STDERR_TAIL = 64_000
/** A child that ignores the SIGTERM of a cancel or a timeout is killed this long after. */
const KILL_AFTER_MS = 10_000
/** After a stopped child exits, how long a grandchild that still holds its pipes may keep them. */
const DRAIN_AFTER_EXIT_MS = 2_000

/**
 * Runs a program with an argv array: no shell, stdin closed, minimal explicit env.
 * Untrusted strings (repo names, refs, tags) can never be interpreted as shell syntax.
 *
 * A cancel (signal) sends SIGTERM and rejects once the child has exited and its output is drained, so every line it
 * prints while shutting down reaches onLine before the caller moves on (and e.g. closes its log); no onLine call
 * happens after the promise settles. A timeout stops the child the same way, and resolves with `timedOut`.
 *
 * Both are done here, not with spawn's own `signal` and `timeout`: Node sends one SIGTERM and no more, and says nothing
 * when the child has already exited, while a grandchild (e.g. a CLI plugin) may hold its pipes open for hours.
 */
export function run(cmd: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const { signal } = opts
    if (signal?.aborted) return reject(abortError(signal))
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      LANG: 'C.UTF-8',
      ...opts.env,
    }
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let cancelled: Error | null = null
    let timedOut = false
    /** SIGTERM was sent, by a cancel or the timeout. */
    let stopping = false
    const timers: NodeJS.Timeout[] = []
    // decoded per stream: a multi-byte character split across two reads stays whole (and redactable)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    const pending = { stdout: '', stderr: '' }
    const feed = (stream: 'stdout' | 'stderr', text: string) => {
      if (settled) return
      if (stream === 'stdout') {
        if (opts.capture) stdout += text
      } else {
        stderr += text
        // keep the end, where a failure's reason is (cut back now and then, not on every chunk)
        if (stderr.length > 2 * STDERR_TAIL) stderr = keepTail(stderr)
      }
      if (!opts.onLine) return
      const parts = (pending[stream] + text).split(/\r?\n|\r/)
      pending[stream] = parts.pop() ?? ''
      for (const line of parts) opts.onLine(line, stream)
    }
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      for (const t of timers) clearTimeout(t)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    child.stdout.on('data', (c: string) => feed('stdout', c))
    child.stderr.on('data', (c: string) => feed('stderr', c))
    // a stopped child that exited while a grandchild still holds its pipes: stop waiting
    const drainAfterExit = () =>
      timers.push(
        setTimeout(() => {
          child.stdout.destroy()
          child.stderr.destroy()
        }, DRAIN_AFTER_EXIT_MS),
      )
    const exited = () => child.exitCode !== null || child.signalCode !== null
    /** Ends the child; the promise settles on 'close', once it is gone. One that ignores SIGTERM is killed. */
    const stop = () => {
      if (stopping) return
      stopping = true
      if (exited()) return drainAfterExit()
      child.kill('SIGTERM')
      timers.push(setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS))
    }
    const onAbort = () => {
      if (signal) cancelled = abortError(signal)
      stop()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (opts.timeoutMs !== undefined)
      timers.push(
        setTimeout(() => {
          // one that has exited did its work in time: only its pipes are still open
          if (!stopping && !exited()) timedOut = true
          stop()
        }, opts.timeoutMs),
      )
    // it could not be started (no such program), or not be stopped
    child.on('error', (err) => settle(() => reject(err)))
    child.on('exit', () => {
      if (stopping) drainAfterExit()
    })
    child.on('close', (code, killedBy) => {
      if (opts.onLine && !settled) {
        if (pending.stdout) opts.onLine(pending.stdout, 'stdout')
        if (pending.stderr) opts.onLine(pending.stderr, 'stderr')
      }
      const out: RunResult = { code: code ?? (killedBy ? 128 : 1), stdout, stderr: keepTail(stderr) }
      if (timedOut) {
        out.timedOut = true
        // a child may end with 0 when it is asked to stop
        out.code ||= 128
      }
      settle(() => (cancelled ? reject(cancelled) : resolve(out)))
    })
  })
}

/** What a cancelled run rejects with, as Node's own calls do. */
function abortError(signal: AbortSignal): Error {
  const err = new Error('The operation was aborted', { cause: signal.reason })
  err.name = 'AbortError'
  return err
}

/**
 * The last STDERR_TAIL characters of a text, without the partial line the cut leaves at the front (unless that line
 * is all there is: a last line longer than the tail is kept cut rather than dropped).
 */
function keepTail(text: string): string {
  if (text.length <= STDERR_TAIL) return text
  const tail = text.slice(-STDERR_TAIL)
  const nl = tail.indexOf('\n')
  return nl >= 0 && nl < tail.length - 1 ? tail.slice(nl + 1) : tail
}
