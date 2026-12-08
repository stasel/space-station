import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type { App } from '#/app.ts'
import type { LogKind, LogLine } from '#/bus.ts'

/** The lines each log of a deployment keeps from its start: a huge build cannot crowd out the deploy steps. */
const MAX_LINES = 50_000
/** Past MAX_LINES, the last output lines of a log are kept too (the end of a failed build says why). */
const TAIL_LINES = 500
/**
 * Past MAX_LINES, the panel's messages and error lines still go through as they come, each after the output held
 * back before it, until a log has this many more lines; the rest only reach the tail.
 */
const EXTRA_LINES = 2_000

/** A line held back past MAX_LINES, with the time it came. */
interface Held {
  s: LogLine['s']
  m: string
  t: number
}

/** The last TAIL_LINES lines held back, and how many older ones were dropped. */
class Tail {
  readonly #lines: Held[] = []
  #start = 0
  omitted = 0

  push(line: Held): void {
    if (this.#lines.length < TAIL_LINES) {
      this.#lines.push(line)
      return
    }
    this.#lines[this.#start] = line
    this.#start = (this.#start + 1) % TAIL_LINES
    this.omitted++
  }

  /** The held lines, oldest first, and how many were dropped before them; empties the tail. */
  take(): { lines: Held[]; omitted: number } {
    const out = {
      lines: [...this.#lines.slice(this.#start), ...this.#lines.slice(0, this.#start)],
      omitted: this.omitted,
    }
    this.#lines.length = 0
    this.#start = 0
    this.omitted = 0
    return out
  }
}

/** Where messages of one log go: the panel's step messages (sys) and a process's output (out, err). */
export interface LogSink {
  sys(message: string): void
  out(message: string): void
  err(message: string): void
}

export function deploymentLogDir(app: App): string {
  return join(app.cfg.dataDir, 'deployments')
}

export function deploymentLogFile(app: App, deploymentId: string): string {
  return join(deploymentLogDir(app), `${deploymentId}.jsonl`)
}

/**
 * The stored lines of a deployment, oldest first: those of one log, or of both. Lines written before build output
 * had a log of its own carry no kind: they are deploy lines.
 */
export function readDeploymentLog(app: App, deploymentId: string, kind?: LogKind): LogLine[] {
  const file = deploymentLogFile(app, deploymentId)
  if (!existsSync(file)) return []
  const out: LogLine[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue
    try {
      const stored = JSON.parse(line) as Omit<LogLine, 'k'> & { k?: LogKind }
      const entry: LogLine = { ...stored, k: stored.k === 'build' ? 'build' : 'deploy' }
      if (!kind || entry.k === kind) out.push(entry)
    } catch {
      // a torn last line after a crash
    }
  }
  return out
}

/** The last output of a deployment's container, saved when retention removed the container. */
export function runtimeLogFile(app: App, deploymentId: string): string {
  return join(deploymentLogDir(app), `${deploymentId}.runtime.jsonl`)
}

/** A deployment's log and the saved output of its container. */
export function removeDeploymentLogs(app: App, deploymentId: string): void {
  rmSync(deploymentLogFile(app, deploymentId), { force: true })
  rmSync(runtimeLogFile(app, deploymentId), { force: true })
}

/**
 * Deploy-step and build output of one deployment: appended to a JSONL file (durable, survives restarts)
 * and pushed live to subscribed browsers. Every line passes through the redactor first. The logger itself writes
 * the deploy log; `build` writes the image build's output, kept apart as the build log in the same file.
 */
export class DeploymentLogger implements LogSink {
  readonly #app: App
  readonly #id: string
  readonly #fd: number
  #n: number
  /** Lines written to each log. */
  readonly #count: Record<LogKind, number> = { deploy: 0, build: 0 }
  /** Per log, the lines past its first MAX_LINES that are held back: written before its next line, or at close. */
  readonly #tail: Record<LogKind, Tail> = { deploy: new Tail(), build: new Tail() }
  #redact: (s: string) => string
  /** Closed: its fd number may already belong to another file or socket, so nothing is written any more. */
  #closed = false
  /** The build log: the output of a GitHub source's image build. */
  readonly build: LogSink = {
    sys: (m) => this.line('sys', m, 'build'),
    out: (m) => this.line('out', m, 'build'),
    err: (m) => this.line('err', m, 'build'),
  }

  constructor(app: App, deploymentId: string, redact: (s: string) => string = (s) => s) {
    this.#app = app
    this.#id = deploymentId
    this.#redact = redact
    mkdirSync(deploymentLogDir(app), { recursive: true })
    const existing = readDeploymentLog(app, deploymentId)
    this.#n = existing.at(-1)?.n ?? 0
    for (const l of existing) this.#count[l.k]++
    this.#fd = openSync(deploymentLogFile(app, deploymentId), 'a', 0o600)
  }

  setRedactor(redact: (s: string) => string): void {
    this.#redact = redact
  }

  /**
   * Lines after close() (e.g. a cancelled child process still printing) are dropped. A log keeps its first MAX_LINES
   * lines; past them, output is held back and only its last TAIL_LINES are written (after a note of how many were
   * left out), before the log's next panel message or error line and at close.
   */
  line(s: LogLine['s'], message: string, kind: LogKind = 'deploy'): void {
    if (this.#closed) return
    const count = this.#count[kind]
    if (count >= MAX_LINES && (s === 'out' || count >= MAX_LINES + EXTRA_LINES)) {
      this.#tail[kind].push({ s, m: message, t: Date.now() })
      return
    }
    // past the start, after the output held back before it
    if (count >= MAX_LINES) this.#flush(kind)
    this.#write(kind, s, message)
  }

  /** Writes the lines held back in a log, after a note of how many were left out before them. */
  #flush(kind: LogKind): void {
    const { lines, omitted } = this.#tail[kind].take()
    if (omitted) this.#write(kind, 'sys', `… ${omitted} ${omitted === 1 ? 'line' : 'lines'} omitted`)
    for (const l of lines) this.#write(kind, l.s, l.m, l.t)
  }

  #write(k: LogKind, s: LogLine['s'], message: string, t = Date.now()): void {
    this.#count[k]++
    const entry: LogLine = { n: ++this.#n, t, s, m: this.#redact(message.replace(/\s+$/, '')), k }
    try {
      writeSync(this.#fd, `${JSON.stringify(entry)}\n`)
    } catch (err) {
      this.#app.log.warn({ err }, 'cannot write deployment log')
    }
    this.#app.bus.deploymentLog(this.#id, entry)
  }

  sys(message: string): void {
    this.line('sys', message)
  }

  out(message: string): void {
    this.line('out', message)
  }

  err(message: string): void {
    this.line('err', message)
  }

  close(): void {
    if (this.#closed) return
    // the end of a log that went past MAX_LINES
    this.#flush('deploy')
    this.#flush('build')
    this.#closed = true
    try {
      closeSync(this.#fd)
    } catch {
      // already closed
    }
  }
}
