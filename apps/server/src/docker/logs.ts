import { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type Docker from 'dockerode'

export interface RuntimeLine {
  t: number
  s: 'out' | 'err'
  m: string
}

/** Docker's log timestamp (RFC3339Nano) and the space after it, at the start of every log message. */
const STAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)) /
/** The start of a timestamp that a read cut short: the rest of it comes with the next read. */
const STAMP_START = /^\d[\d:.TZ+-]*$/
/** Docker's timestamp as Docker writes it (RFC3339NanoFixed, UTC) and the space after it, anywhere in a text. */
const NEXT_STAMP = /(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z) /g
/** How far Docker's clock may run ahead of this process's (a VM on Docker Desktop). */
const CLOCK_SLACK_MS = 60_000
/**
 * Docker's log copier cuts a longer line into partial messages of this many bytes, each with its own timestamp. The
 * only other message without a line end is a shorter one: the output a container left unterminated when it stopped
 * (the copier hit EOF), so the line ends with it and the next run's output starts a new one.
 */
const PARTIAL_BYTES = 16 * 1024
/** Longer lines are passed on in pieces, so output that never ends a line cannot grow without bound. */
const MAX_LINE = 64 * 1024
/** A line ends at '\n', '\r\n' or a lone '\r' (progress output); a trailing '\r' waits for a '\n' that may follow. */
const LINE_END = /\r?\n|\r(?!$)/
/**
 * While following, how long a batch waits for more lines after its first. Docker sends each message on its own then,
 * and the browser gets a message, and updates its view, per batch.
 */
const BATCH_MS = 50

/** A Docker log message's timestamp and text; one without a timestamp is timed on arrival. */
function splitStamp(msg: Buffer): { t: number; body: Buffer } {
  const m = STAMP.exec(msg.subarray(0, 40).toString('latin1'))
  const t = m ? Date.parse(m[1] ?? '') : Number.NaN
  return m && !Number.isNaN(t) ? { t, body: msg.subarray(m[0].length) } : { t: Date.now(), body: msg }
}

/** `since` or `until` as Docker's "<seconds>.<nanoseconds>", so a log re-opened after a stop starts at the millisecond. */
function timeParam(ms: number): string {
  const whole = Math.floor(ms)
  return `${Math.floor(whole / 1000)}.${String(whole % 1000).padStart(3, '0')}000000`
}

/**
 * Turns the text of log messages into lines, per stream: decoded with one decoder per stream (Docker's 16 KB cut can
 * split a character), each line timed by the message it starts in.
 */
class LineSplitter {
  readonly #push: (l: RuntimeLine) => void
  readonly #decoders = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') }
  readonly #pending = { out: { t: 0, text: '' }, err: { t: 0, text: '' } }

  constructor(push: (l: RuntimeLine) => void) {
    this.#push = push
  }

  add(s: 'out' | 'err', t: number, bytes: Buffer): void {
    this.#text(s, t, this.#decoders[s].write(bytes))
  }

  #text(s: 'out' | 'err', t: number, text: string): void {
    if (!text) return
    const p = this.#pending[s]
    let lineT = p.text ? p.t : t
    const parts = (p.text + text).split(LINE_END)
    let rest = parts.pop() ?? ''
    for (const m of parts) {
      this.#push({ t: lineT, s, m })
      lineT = t
    }
    while (rest.length > MAX_LINE) {
      // never between the halves of a surrogate pair
      const code = rest.charCodeAt(MAX_LINE - 1)
      const cut = code >= 0xd800 && code <= 0xdbff ? MAX_LINE - 1 : MAX_LINE
      this.#push({ t: lineT, s, m: rest.slice(0, cut) })
      rest = rest.slice(cut)
      lineT = t
    }
    this.#pending[s] = { t: lineT, text: rest }
  }

  /** What is pending on stream `s` is a whole line, though without a line end (output that ended there). */
  endLine(s: 'out' | 'err', t: number): void {
    this.#text(s, t, this.#decoders[s].end())
    const p = this.#pending[s]
    if (p.text) this.#push({ t: p.t, s, m: p.text.replace(/\r$/, '') })
    this.#pending[s] = { t: 0, text: '' }
  }

  /** The stream ended: what is left is a last line without a line end. */
  end(): void {
    for (const s of ['out', 'err'] as const) this.endLine(s, Date.now())
  }
}

interface LogReader {
  read(chunk: Buffer): void
  /** Hands on bytes still held back at the end of the stream. */
  flush(): void
}

/**
 * Where the next message starts in `text`, the current message's text before any line end (-1 for nowhere). The output
 * a container left unterminated when it stopped is a message of its own, shorter than PARTIAL_BYTES and without a
 * '\n', and in a raw stream the next run's timestamp follows it directly. Only a timestamp in Docker's own format,
 * later than the current message's and not ahead of the clock, counts: one that the output itself prints hardly ever
 * is all three.
 */
function nextMessageAt(text: Buffer, from: number, t: number): number {
  const s = text.toString('latin1')
  NEXT_STAMP.lastIndex = from
  for (let m = NEXT_STAMP.exec(s); m; m = NEXT_STAMP.exec(s)) {
    const at = Date.parse(m[1] ?? '')
    if (at > t && at <= Date.now() + CLOCK_SLACK_MS) return m.index
  }
  return -1
}

/**
 * A TTY container's log is one raw stream: "<timestamp> <text>" messages back to back, each ending at '\n' or, for a
 * longer line, cut after PARTIAL_BYTES bytes of text (the next piece then starts with its own timestamp). A shorter
 * message without a '\n' is a run's last output, found by the timestamp that follows it (nextMessageAt).
 */
function rawReader(lines: LineSplitter): LogReader {
  let carry: Buffer = Buffer.alloc(0)
  let t = 0
  /** Text bytes the current message can still have; 0 = a timestamp comes next. */
  let left = 0
  return {
    read(chunk) {
      let buf = carry.length ? Buffer.concat([carry, chunk]) : chunk
      carry = Buffer.alloc(0)
      // While following, Docker sends every message on its own, so a run's last output ends a read and the next run's
      // timestamp starts one, possibly cut short: wait for the rest of it before reading on
      if (left > 0 && left < PARTIAL_BYTES && buf.length < 40 && STAMP_START.test(buf.toString('latin1'))) {
        carry = buf
        return
      }
      while (buf.length) {
        if (left === 0) {
          // a timestamp split across reads: wait for the rest of it
          if (buf.length < 40 && !buf.includes(0x20)) {
            carry = buf
            return
          }
          const m = splitStamp(buf)
          t = m.t
          buf = m.body
          left = PARTIAL_BYTES
          continue
        }
        const nl = buf.subarray(0, left).indexOf(0x0a)
        const end = nl >= 0 ? nl : Math.min(left, buf.length)
        // a message's text never starts with the next message
        const next = nextMessageAt(buf.subarray(0, end), left === PARTIAL_BYTES ? 1 : 0, t)
        if (next >= 0) {
          lines.add('out', t, buf.subarray(0, next))
          lines.endLine('out', t)
          buf = buf.subarray(next)
          left = 0
          continue
        }
        const n = nl >= 0 ? nl + 1 : end
        lines.add('out', t, buf.subarray(0, n))
        buf = buf.subarray(n)
        left = nl >= 0 ? 0 : left - n
      }
    },
    flush() {
      if (carry.length) lines.add('out', Date.now(), carry)
      carry = Buffer.alloc(0)
    },
  }
}

/**
 * Docker's multiplexed stream: frames of an 8-byte header (stream type, three zero bytes, big-endian length) and a
 * payload, each one log message with its own timestamp. A stream that turns out not to be framed is read raw.
 */
function frameReader(lines: LineSplitter): LogReader {
  let buf: Buffer = Buffer.alloc(0)
  let raw: LogReader | null = null
  return {
    read(chunk) {
      if (raw) return raw.read(chunk)
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      while (buf.length >= 8) {
        const type = buf[0] ?? 0
        if (type > 3) {
          raw = rawReader(lines)
          raw.read(buf)
          return
        }
        const size = buf.readUInt32BE(4)
        if (buf.length < 8 + size) break
        const { t, body } = splitStamp(buf.subarray(8, 8 + size))
        // 0 stdin and 1 stdout, 2 stderr, 3 an error of the daemon itself
        const s = type >= 2 ? 'err' : 'out'
        lines.add(s, t, body)
        if (body.length < PARTIAL_BYTES && body.at(-1) !== 0x0a) lines.endLine(s, t)
        buf = buf.subarray(8 + size)
      }
    },
    flush() {
      raw?.flush()
    },
  }
}

/**
 * Streams a container's logs (with Docker timestamps) as batches of lines; while following, what arrives within
 * BATCH_MS goes together.
 * TTY containers have a single raw stream; others are multiplexed and are read frame by frame.
 * `since` (ms) includes lines of that very millisecond: a caller re-opening a log drops the ones it already has.
 * `until` (ms) leaves out what is later. Docker applies `tail` first, so the two together give the lines until then
 * among the log's last ones: none, once more have come since.
 */
export async function* containerLogStream(
  docker: Docker,
  containerId: string,
  opts: { tail?: number; since?: number; until?: number; follow: boolean; signal?: AbortSignal },
): AsyncGenerator<RuntimeLine[]> {
  const container = docker.getContainer(containerId)
  const info = await container.inspect()
  const query: Docker.ContainerLogsOptions = {
    follow: opts.follow,
    stdout: true,
    stderr: true,
    timestamps: true,
  }
  if (opts.tail !== undefined) query.tail = opts.tail
  if (opts.since) query.since = timeParam(opts.since)
  if (opts.until) query.until = timeParam(opts.until)
  // follow: true answers with a stream; follow: false with one Buffer of the same (multiplexed) bytes
  const result = (await container.logs(query as Docker.ContainerLogsOptions & { follow: true })) as unknown as
    | Readable
    | Buffer
  const raw: Readable = Buffer.isBuffer(result) ? Readable.from([result]) : result

  const queue: RuntimeLine[] = []
  let done = false
  let wake: (() => void) | null = null
  const notify = () => {
    const w = wake
    wake = null
    w?.()
  }
  /** Ends the wait for more lines of a batch: none come any more. */
  let endBatch = () => {}
  const lines = new LineSplitter((l) => queue.push(l))
  const reader = info.Config.Tty ? rawReader(lines) : frameReader(lines)
  raw.on('data', (chunk: Buffer) => {
    if (done) return
    reader.read(chunk)
    notify()
  })
  const finish = () => {
    if (!done) {
      reader.flush()
      lines.end()
    }
    done = true
    notify()
    endBatch()
  }
  raw.on('end', finish)
  raw.on('close', finish)
  raw.on('error', finish)
  const abort = () => {
    raw.destroy()
    finish()
  }
  opts.signal?.addEventListener('abort', abort, { once: true })

  try {
    while (true) {
      if (queue.length) {
        yield queue.splice(0, 1000)
        continue
      }
      if (done || opts.signal?.aborted) break
      // the next chunk, the end, or an abort
      await new Promise<void>((r) => {
        wake = r
      })
      if (!opts.follow || done) continue
      await new Promise<void>((r) => {
        const timer = setTimeout(r, BATCH_MS)
        endBatch = () => {
          clearTimeout(timer)
          r()
        }
      })
    }
  } finally {
    opts.signal?.removeEventListener('abort', abort)
    raw.destroy()
  }
}

/** The last lines of a (possibly stopped) container, e.g. to keep them before the container is removed. */
export const tailContainerLogs = (
  docker: Docker,
  containerId: string,
  tail: number,
): Promise<RuntimeLine[]> => readContainerLogs(docker, containerId, { tail })

/** Part of a container's log, as it is now: at most its last `tail` lines, and of those the ones between two moments. */
export async function readContainerLogs(
  docker: Docker,
  containerId: string,
  part: { tail?: number; since?: number; until?: number },
): Promise<RuntimeLine[]> {
  const ac = new AbortController()
  const out: RuntimeLine[] = []
  const timer = setTimeout(() => ac.abort(), 10_000)
  try {
    for await (const batch of containerLogStream(docker, containerId, {
      ...part,
      follow: false,
      signal: ac.signal,
    }))
      out.push(...batch)
  } finally {
    clearTimeout(timer)
  }
  return out
}
