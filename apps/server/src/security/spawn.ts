import { spawn } from 'node:child_process'

export interface RunOptions {
  cwd?: string
  /** Added to a minimal environment (PATH, HOME, LANG). The parent's env is never inherited. */
  env?: Record<string, string>
  /** Called for every complete output line (stdout and stderr). */
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void
  signal?: AbortSignal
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
}

/** How much of the end of stderr is kept. */
export const STDERR_TAIL = 64_000
/** A child that ignores SIGTERM after a cancel is killed this long after. */
const KILL_AFTER_MS = 10_000
/** After a cancelled child exits, how long a grandchild that still holds its pipes may keep them. */
const DRAIN_AFTER_EXIT_MS = 2_000

/**
 * Runs a program with an argv array: no shell, stdin closed, minimal explicit env.
 * Untrusted strings (repo names, refs, tags) can never be interpreted as shell syntax.
 *
 * A cancel (signal) sends SIGTERM and rejects once the child has exited and its output is drained, so every line it
 * prints while shutting down reaches onLine before the caller moves on (and e.g. closes its log); no onLine call
 * happens after the promise settles.
 */
export function run(cmd: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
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
      signal: opts.signal,
      timeout: opts.timeoutMs,
      killSignal: 'SIGTERM',
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let cancelled: Error | null = null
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
      fn()
    }
    child.stdout.on('data', (c: string) => feed('stdout', c))
    child.stderr.on('data', (c: string) => feed('stderr', c))
    // a cancelled child that exited while a grandchild (e.g. a CLI plugin) still holds its pipes: stop waiting
    const drainAfterExit = () =>
      timers.push(
        setTimeout(() => {
          child.stdout.destroy()
          child.stderr.destroy()
        }, DRAIN_AFTER_EXIT_MS),
      )
    child.on('error', (err) => {
      if (err.name !== 'AbortError' || child.pid === undefined) {
        settle(() => reject(err))
        return
      }
      // Node has sent SIGTERM: settle on 'close', once the child is gone; one that ignores SIGTERM is killed
      if (cancelled) return
      cancelled = err
      timers.push(setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS))
      if (child.exitCode !== null || child.signalCode !== null) drainAfterExit()
    })
    child.on('exit', () => {
      if (cancelled) drainAfterExit()
    })
    child.on('close', (code, signal) => {
      if (opts.onLine && !settled) {
        if (pending.stdout) opts.onLine(pending.stdout, 'stdout')
        if (pending.stderr) opts.onLine(pending.stderr, 'stderr')
      }
      const out = { code: code ?? (signal ? 128 : 1), stdout, stderr: keepTail(stderr) }
      settle(() => (cancelled ? reject(cancelled) : resolve(out)))
    })
  })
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
