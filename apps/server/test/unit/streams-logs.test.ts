import { randomBytes } from 'node:crypto'
import { mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { defaultSpec, type ServiceSpec } from '@space-station/shared'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { createSession, validateSession } from '#/auth/sessions.ts'
import { Bus } from '#/bus.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { containerLogStream, type RuntimeLine, readContainerLogs } from '#/docker/logs.ts'
import { DeploymentLogger, readDeploymentLog } from '#/engine/logger.ts'
import { buildFailureSummary } from '#/github/build.ts'
import { createRedactor } from '#/security/redact.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { run, STDERR_TAIL } from '#/security/spawn.ts'
import { appRouter } from '#/trpc/router.ts'

const node = process.execPath
const dir = mkdtempSync(join(tmpdir(), 'panel-streams-logs-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

// ── run(): output decoding, stderr tail, cancel ────────────────────────────────────────────────────────────────

describe('run()', () => {
  it('keeps a multi-byte character split across two reads whole, so a secret containing it is redacted', async () => {
    // "p\xc3" then, a moment later, "\xa4sswort-geheim-123\n": the ä is split between the two writes
    const script = `process.stdout.write(Buffer.from([0x53,0x3d,0x70,0xc3]));
      setTimeout(() => process.stdout.write(Buffer.concat([Buffer.from([0xa4]), Buffer.from('sswort-geheim-123\\n')])), 150)`
    const lines: string[] = []
    const r = await run(node, ['-e', script], { onLine: (l) => lines.push(l), capture: true })
    expect(r.code).toBe(0)
    expect(lines).toEqual(['S=pässwort-geheim-123'])
    expect(r.stdout).toBe('S=pässwort-geheim-123\n')
    const redact = createRedactor(['pässwort-geheim-123'])
    expect(redact(lines[0] ?? '')).not.toContain('geheim')
  })

  it('keeps the end of a long stderr, so the reason for a failure is in it', async () => {
    // ~150 KB of progress, then BuildKit's last lines
    const script = `for (let i = 0; i < 3000; i++) process.stderr.write('#12 12.3 [build 4/9] RUN npm ci line ' + i + ' ' + 'x'.repeat(20) + '\\n');
      process.stderr.write('ERROR: failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1\\n');
      process.stderr.write('View build details: x\\n');
      // not process.exit(): a pipe is written asynchronously on macOS, and exit() would drop what is still queued
      process.exitCode = 1`
    const r = await run(node, ['-e', script])
    expect(r.code).toBe(1)
    expect(r.stderr.length).toBeLessThanOrEqual(STDERR_TAIL)
    expect(r.stderr.endsWith('View build details: x\n')).toBe(true)
    // cut at a line start
    expect(r.stderr).toMatch(/^#12 12\.3 \[build 4\/9\] RUN npm ci line \d+ x{20}\n/)
    expect(buildFailureSummary(r.stderr)).toBe(
      'ERROR: failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
    )
    expect(buildFailureSummary('one\ntwo\nthree\nfour\nfive\n')).toBe('two\nthree\nfour\nfive')
  })

  it('keeps the cut end of a last stderr line longer than the tail, rather than nothing', async () => {
    const r = await run(node, [
      '-e',
      `process.stderr.write('a'.repeat(200000) + 'ERROR: z\\n'); process.exitCode = 1`,
    ])
    expect(r.code).toBe(1)
    expect(r.stderr).toHaveLength(STDERR_TAIL)
    expect(r.stderr.endsWith('aERROR: z\n')).toBe(true)
  })

  it('settles a cancel only after the child has exited and its last lines are delivered', async () => {
    const ac = new AbortController()
    const events: string[] = []
    const p = run(
      '/bin/sh',
      [
        '-c',
        `trap 'kill $!; sleep 0.2; echo late; exit 1' TERM; echo ready; sleep 30 >/dev/null 2>&1 & wait`,
      ],
      {
        signal: ac.signal,
        onLine: (l) => {
          events.push(l)
          if (l === 'ready') setTimeout(() => ac.abort(), 100)
        },
      },
    )
    await expect(
      p.catch((err: Error) => {
        events.push(`rejected:${err.name}`)
        throw err
      }),
    ).rejects.toThrow()
    expect(events).toEqual(['ready', 'late', 'rejected:AbortError'])
  })

  /** Runs a shell script that prints the PID of a child it leaves behind, which holds its pipes; that one is killed. */
  async function withOrphan(
    script: string,
    opts: { onReady?: () => void; timeoutMs?: number; signal?: AbortSignal },
  ) {
    let orphan = 0
    const t0 = Date.now()
    try {
      const r = await run('/bin/sh', ['-c', script], {
        signal: opts.signal,
        timeoutMs: opts.timeoutMs,
        onLine: (l) => {
          orphan = Number(l)
          opts.onReady?.()
        },
      }).catch((err: Error) => err)
      return { r, ms: Date.now() - t0 }
    } finally {
      try {
        if (orphan) process.kill(orphan, 'SIGKILL')
      } catch {
        // already gone
      }
    }
  }

  it('ends a child at its timeout and says so, also when a grandchild holds the pipes', async () => {
    const plain = await run('/bin/sh', ['-c', 'echo why >&2; exec sleep 30'], { timeoutMs: 300 })
    expect(plain).toMatchObject({ code: 128, stderr: 'why\n', timedOut: true })

    const { r, ms } = await withOrphan('sleep 30 & echo $!; wait', { timeoutMs: 300 })
    expect(r).toMatchObject({ code: 128, timedOut: true })
    expect(ms).toBeLessThan(6000)
  })

  it('never reads a child stopped at its timeout as a success, even when it ends with 0', async () => {
    const r = await run('/bin/sh', ['-c', `trap 'exit 0' TERM; sleep 30 >/dev/null 2>&1 & wait`], {
      timeoutMs: 300,
    })
    expect(r).toMatchObject({ code: 128, timedOut: true })
  })

  it('kills a child that ignores SIGTERM at its timeout', async () => {
    // the timeout and the 10 seconds after it pass by the faked clock, each once the child has got that far
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const script = `process.on('SIGTERM', () => console.log('ignored')); setInterval(() => {}, 1000); console.log('up')`
      const r = await run(node, ['-e', script], {
        timeoutMs: 1000,
        capture: true,
        onLine: (line) => void vi.advanceTimersByTime(line === 'up' ? 1000 : 10_000),
      })
      expect(r).toMatchObject({ code: 128, timedOut: true, stdout: 'up\nignored\n' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the result of a child that exited in time, whose grandchild holds the pipes past the timeout', async () => {
    const { r, ms } = await withOrphan('sleep 30 & echo $!; exit 0', { timeoutMs: 500 })
    expect(r).toEqual({ code: 0, stdout: '', stderr: '' })
    expect(ms).toBeLessThan(6000)
  })

  it('takes a cancel after the child has exited, while a grandchild holds the pipes', async () => {
    const ac = new AbortController()
    const { r, ms } = await withOrphan('sleep 30 & echo $!; exit 0', {
      signal: ac.signal,
      onReady: () => setTimeout(() => ac.abort(), 500),
    })
    expect(r).toMatchObject({ name: 'AbortError' })
    expect(ms).toBeLessThan(6000)
  })

  it('starts nothing for a signal that is aborted already', async () => {
    const lines: string[] = []
    await expect(
      run('/bin/sh', ['-c', 'echo started'], { signal: AbortSignal.abort(), onLine: (l) => lines.push(l) }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(lines).toEqual([])
  })

  it('stops waiting for the pipes a grandchild still holds once a cancelled child has exited', async () => {
    const ac = new AbortController()
    let orphan = 0
    const t0 = Date.now()
    try {
      await expect(
        run('/bin/sh', ['-c', `sleep 30 & echo $!; trap 'exit 1' TERM; wait`], {
          signal: ac.signal,
          onLine: (l) => {
            orphan = Number(l)
            setTimeout(() => ac.abort(), 50)
          },
        }),
      ).rejects.toThrow(/abort/i)
      expect(Date.now() - t0).toBeLessThan(6000)
    } finally {
      try {
        if (orphan) process.kill(orphan, 'SIGKILL')
      } catch {
        // already gone
      }
    }
  })
})

// ── DeploymentLogger after close() ─────────────────────────────────────────────────────────────────────────────

describe('DeploymentLogger', () => {
  it('drops lines written after close(), even when its fd number belongs to another file by then', () => {
    const warned: unknown[] = []
    const published: string[] = []
    const bus = new Bus()
    const app = {
      cfg: { dataDir: dir },
      bus,
      log: { warn: (o: unknown) => warned.push(o) },
    } as unknown as App
    bus.onDeploymentLog('dep_closed01', (l) => published.push(l.m))
    const log = new DeploymentLogger(app, 'dep_closed01')
    log.sys('before close')
    log.close()
    // the lowest free fd is handed out next: very likely the logger's old number
    const other = join(dir, 'other.txt')
    const fd = openSync(other, 'w')
    try {
      log.out('ERROR: failed to solve: Canceled: context canceled')
      log.err('late')
      log.close()
      writeSync(fd, 'mine\n')
      expect(readFileSync(other, 'utf8')).toBe('mine\n')
    } finally {
      rmSync(other, { force: true })
    }
    expect(readDeploymentLog(app, 'dep_closed01').map((l) => l.m)).toEqual(['before close'])
    expect(published).toEqual(['before close'])
    expect(warned).toEqual([])
  })
})

// ── containerLogStream(): Docker's log framing ─────────────────────────────────────────────────────────────────

const STAMP = '2026-12-05T10:00:00.123456789Z'
const STAMP2 = '2026-12-05T10:00:01.5Z'
/** As Docker writes them: nine digits of the second, in UTC. */
const STAMP3 = '2026-12-05T10:00:02.250000000Z'
const T = Date.parse('2026-12-05T10:00:00.123Z')
const T2 = Date.parse('2026-12-05T10:00:01.5Z')
const T3 = Date.parse('2026-12-05T10:00:02.25Z')

/** One stdcopy frame: stream type, three zero bytes, the payload length (big-endian), the payload. */
function frame(type: 1 | 2, payload: Buffer | string): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const head = Buffer.alloc(8)
  head[0] = type
  head.writeUInt32BE(body.length, 4)
  return Buffer.concat([head, body])
}
const msg = (stamp: string, text: Buffer | string) =>
  Buffer.concat([Buffer.from(`${stamp} `), Buffer.isBuffer(text) ? text : Buffer.from(text)])

function fakeDocker(tty: boolean, streams: PassThrough[], calls: Record<string, unknown>[] = []) {
  return {
    getContainer: () => ({
      inspect: async () => ({ Config: { Tty: tty } }),
      logs: async (opts: Record<string, unknown>) => {
        calls.push(opts)
        const s = streams.shift()
        if (!s) throw new Error('no more streams')
        return s
      },
    }),
  } as never
}

async function collect(gen: AsyncGenerator<RuntimeLine[]>): Promise<RuntimeLine[]> {
  const out: RuntimeLine[] = []
  for await (const batch of gen) out.push(...batch)
  return out
}

describe('containerLogStream()', () => {
  it("joins a long line's partial messages without their timestamps, and decodes a character split between them", async () => {
    const s = new PassThrough()
    // 16384 bytes per partial message, as Docker's copier cuts them; a 3-byte € straddles the first cut
    const first = Buffer.concat([Buffer.from('a'.repeat(16_383)), Buffer.from('€').subarray(0, 1)])
    const second = Buffer.concat([Buffer.from('€').subarray(1), Buffer.from('b'.repeat(16_382))])
    const calls: Record<string, unknown>[] = []
    const lines = collect(
      containerLogStream(fakeDocker(false, [s], calls), 'c1', { tail: 100, since: T, follow: false }),
    )
    s.write(frame(1, msg(STAMP, first)))
    s.write(frame(1, msg(STAMP2, second)))
    s.write(frame(1, msg(STAMP2, 'tail end\n')))
    s.write(frame(2, msg(STAMP2, 'on stderr\n')))
    s.end()
    const got = await lines
    expect(got).toEqual([
      { t: T, s: 'out', m: `${'a'.repeat(16_383)}€${'b'.repeat(16_382)}tail end` },
      { t: T2, s: 'err', m: 'on stderr' },
    ])
    // since with its milliseconds, as Docker's "<seconds>.<nanoseconds>"
    expect(calls[0]).toMatchObject({
      tail: 100,
      since: `${Math.floor(T / 1000)}.123000000`,
      timestamps: true,
    })
  })

  it('reads the lines between two moments, or the last ones, for a caller that follows nothing', async () => {
    const calls: Record<string, unknown>[] = []
    const docker = fakeDocker(
      false,
      [new PassThrough(), new PassThrough()].map((s) => s.end()),
      calls,
    )
    // never `tail` with `until`: Docker takes the last lines of the whole log first, and those can all be later
    await readContainerLogs(docker, 'c1', { since: T, until: T2 })
    expect(calls[0]).toEqual({
      follow: false,
      stdout: true,
      stderr: true,
      timestamps: true,
      since: `${Math.floor(T / 1000)}.123000000`,
      until: `${Math.floor(T2 / 1000)}.500000000`,
    })
    await readContainerLogs(docker, 'c1', { tail: 60 })
    expect(calls[1]).toEqual({ follow: false, stdout: true, stderr: true, timestamps: true, tail: 60 })
  })

  it("passes on '\\r' progress while the stream is still open, and caps a line that never ends", async () => {
    const s = new PassThrough()
    const ac = new AbortController()
    const gen = containerLogStream(fakeDocker(false, [s]), 'c1', {
      tail: 10,
      follow: true,
      signal: ac.signal,
    })
    // Docker passes progress on without a '\n' in 16 KB partial messages; this one ends between a '\r' and its '\n'
    s.write(frame(2, msg(STAMP, `${'.'.repeat(16_384 - 12)}10%\r20%\r30%\r`)))
    const first = await gen.next()
    expect(first.value).toEqual([
      { t: T, s: 'err', m: `${'.'.repeat(16_384 - 12)}10%` },
      { t: T, s: 'err', m: '20%' },
    ])
    // '\r\n' stays one line end across messages; a lone '\r' ends a line
    s.write(frame(2, msg(STAMP2, '\n')))
    expect((await gen.next()).value).toEqual([{ t: T, s: 'err', m: '30%' }])
    // 100 KB without any line end: passed on in 64 KB pieces, not held back
    for (let i = 0; i < 7; i++) s.write(frame(1, msg(STAMP2, 'x'.repeat(16_384))))
    const piece = await gen.next()
    expect(piece.value).toEqual([{ t: T2, s: 'out', m: 'x'.repeat(65_536) }])
    ac.abort()
    expect(await collect(gen)).toEqual([{ t: T2, s: 'out', m: 'x'.repeat(7 * 16_384 - 65_536) }])
  })

  it("ends a line with a run's last output that has no line end, apart from the next run's output", async () => {
    // `echo first line; printf 'no newline at exit'; exit 3`, restarted: Docker sends the unterminated output as a
    // message short of 16 KB without a '\n' when the container's stdout closes
    const s = new PassThrough()
    const lines = collect(containerLogStream(fakeDocker(false, [s]), 'c1', { tail: 10, follow: false }))
    s.write(frame(1, msg(STAMP, 'first line\n')))
    s.write(frame(1, msg(STAMP, 'no newline at exit')))
    // cut off inside a character
    s.write(
      frame(2, msg(STAMP, Buffer.concat([Buffer.from('half a char '), Buffer.from('€').subarray(0, 2)]))),
    )
    s.write(frame(1, msg(STAMP2, 'first line\n')))
    s.write(frame(2, msg(STAMP2, 'on stderr\n')))
    s.end()
    expect(await lines).toEqual([
      { t: T, s: 'out', m: 'first line' },
      { t: T, s: 'out', m: 'no newline at exit' },
      { t: T, s: 'err', m: 'half a char \ufffd' },
      { t: T2, s: 'out', m: 'first line' },
      { t: T2, s: 'err', m: 'on stderr' },
    ])
  })

  it("ends a TTY container's line with a run's last output that has no line end, without the next timestamp", async () => {
    const s = new PassThrough()
    const ac = new AbortController()
    const gen = containerLogStream(fakeDocker(true, [s]), 'c1', { tail: 10, follow: true, signal: ac.signal })
    s.write(msg(STAMP, 'first line\r\n'))
    s.write(msg(STAMP, 'no newline at exit'))
    expect((await gen.next()).value).toEqual([{ t: T, s: 'out', m: 'first line' }])
    // the next run, its timestamp cut across two reads
    s.write(Buffer.from(STAMP3.slice(0, 12)))
    s.write(Buffer.from(`${STAMP3.slice(12)} first line\r\n`))
    expect((await gen.next()).value).toEqual([
      { t: T, s: 'out', m: 'no newline at exit' },
      { t: T3, s: 'out', m: 'first line' },
    ])
    ac.abort()
    expect(await collect(gen)).toEqual([])
  })

  it("finds a TTY run's last output without a line end in a log read all at once, and only there", async () => {
    const s = new PassThrough()
    const lines = collect(containerLogStream(fakeDocker(true, [s]), 'c1', { tail: 10, follow: false }))
    s.end(
      Buffer.concat([
        msg(STAMP, 'first line\r\n'),
        msg(STAMP, 'no newline at exit'),
        msg(STAMP3, 'first line\r\n'),
        // timestamps the output prints itself: one from before the line was written, one still to come
        msg(
          STAMP3,
          'last backup 2026-12-05T09:00:00.000000000Z ok, next 2099-01-01T00:00:00.000000000Z ok\r\n',
        ),
        // a timestamp at the very start of a message's text is that text: a message is never empty
        msg(STAMP3, '2026-12-05T10:00:03.000000000Z job done'),
      ]),
    )
    expect(await lines).toEqual([
      { t: T, s: 'out', m: 'first line' },
      { t: T, s: 'out', m: 'no newline at exit' },
      { t: T3, s: 'out', m: 'first line' },
      {
        t: T3,
        s: 'out',
        m: 'last backup 2026-12-05T09:00:00.000000000Z ok, next 2099-01-01T00:00:00.000000000Z ok',
      },
      { t: T3, s: 'out', m: '2026-12-05T10:00:03.000000000Z job done' },
    ])
  })

  it("splits a TTY container's raw stream into messages and strips each one's timestamp", async () => {
    const s = new PassThrough()
    const lines = collect(containerLogStream(fakeDocker(true, [s]), 'c1', { tail: 10, follow: false }))
    const long = 'y'.repeat(16_384)
    const raw = Buffer.concat([
      msg(STAMP, 'hello\r\n'),
      msg(STAMP, long),
      msg(STAMP2, 'z\r\n'),
      msg(STAMP2, 'bye\r\n'),
    ])
    // in odd pieces, one of them inside a timestamp
    s.write(raw.subarray(0, 10))
    s.write(raw.subarray(10, 20_000))
    s.write(raw.subarray(20_000))
    s.end()
    expect(await lines).toEqual([
      { t: T, s: 'out', m: 'hello' },
      { t: T, s: 'out', m: `${long}z` },
      { t: T2, s: 'out', m: 'bye' },
    ])
  })
})

describe('containerLogStream() while following', () => {
  it('passes lines that arrive close together on in a few batches, complete and in order', async () => {
    const s = new PassThrough()
    const batches: RuntimeLine[][] = []
    const done = (async () => {
      for await (const b of containerLogStream(fakeDocker(false, [s]), 'c1', { tail: 10, follow: true }))
        batches.push(b)
    })()
    for (let i = 0; i < 100; i++) {
      s.write(frame(1, msg(STAMP, `line ${i}\n`)))
      await new Promise((r) => setTimeout(r, 1))
    }
    s.end()
    await done
    expect(batches.flat().map((l) => l.m)).toEqual(Array.from({ length: 100 }, (_, i) => `line ${i}`))
    expect(batches.length).toBeLessThan(30)
  })
})

// ── the deployments router: deploy log, runtime log, rollback preview ──────────────────────────────────────────

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => quiet }
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
const db = new Db(join(dir, 'space-station.db'))
afterAll(() => db.close())
const box = new SecretBox(randomBytes(32))
const bus = new Bus()
/** Per deployment id: resolves when "the engine" is done with it. */
const running = new Map<string, Promise<void>>()
let docker: unknown = null
const app = {
  cfg: { dataDir: dir },
  log: quiet,
  db,
  box,
  bus,
  settings: { get: () => null },
  docker: { get: () => ({ docker }) },
  instanceId: 'streams-logs',
  engine: {
    whenDone: (id: string) => running.get(id) ?? Promise.resolve(),
    // no container state known: a rollback preview predicts 'recreate'
    states: { get: () => null },
    status: () => ({ status: 'new', active: null, container: null, drift: null }),
  },
} as unknown as App
// a WebSocket checks its session on every call: a real one, in the throwaway database
db.run(
  `INSERT INTO users (id, username, password_hash, created_at, updated_at) VALUES ('u1', 'admin', 'x', 0, 0)`,
)
const { token } = createSession(db, 'u1', '127.0.0.1', 'test', { bound: false })
const credentials = { token, plain: false, key: undefined }
const ctx = {
  app,
  user: validateSession(db, credentials),
  token,
  credentials,
  ip: '127.0.0.1',
  userAgent: 'test',
  secure: false,
  reply: {} as never,
}
/** Queries go over HTTP. */
const api = appRouter.createCaller(ctx)
/** Subscriptions go over the WebSocket (no reply); they end when the signal aborts, as when the browser leaves. */
const ws = (signal?: AbortSignal) => appRouter.createCaller({ ...ctx, reply: null }, { signal })

let n = 0
function service(spec: ServiceSpec, shared: Record<string, { value: string; secret?: boolean }> = {}) {
  n++
  const projectId = `prj_sl_${String(n).padStart(6, '0')}`
  const serviceId = `svc_sl_${String(n).padStart(6, '0')}`
  const t = Date.now()
  db.run(
    'INSERT INTO projects (id, slug, name, shared_vars, created_at, updated_at) VALUES (:id, :slug, :slug, :sv, :t, :t)',
    {
      id: projectId,
      slug: `sl${n}`,
      sv: storeVars(
        box,
        Object.fromEntries(
          Object.entries(shared).map(([k, v]) => [
            k,
            { value: v.value, secret: !!v.secret, buildArg: false },
          ]),
        ),
      ),
      t,
    },
  )
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, created_at, updated_at)
     VALUES (:id, :p, 'api', 'api', :spec, :t, :t)`,
    { id: serviceId, p: projectId, spec: storeSpec(box, spec), t },
  )
  return serviceId
}
function deployment(
  serviceId: string,
  seq: number,
  fields: {
    status: string
    spec?: ServiceSpec
    env?: Record<string, string>
    container_id?: string | null
  } & Record<string, unknown>,
) {
  const id = `dep_sl_${String(n).padStart(4, '0')}_${seq}`
  const { spec, env, ...rest } = fields
  const row: Record<string, unknown> = {
    id,
    service_id: serviceId,
    seq,
    trigger: 'apply',
    spec: storeSpec(box, spec ?? defaultSpec({ type: 'image', image: 'nginx:1' })),
    env: box.seal(JSON.stringify(env ?? {})),
    created_at: Date.now(),
    ...rest,
  }
  const keys = Object.keys(row)
  db.run(
    `INSERT INTO deployments (${keys.join(', ')}) VALUES (${keys.map((k) => `:${k}`).join(', ')})`,
    row as never,
  )
  return id
}
const setDeployment = (id: string, fields: Record<string, string | number | null>) =>
  db.run(
    `UPDATE deployments SET ${Object.keys(fields)
      .map((k) => `${k} = :${k}`)
      .join(', ')} WHERE id = :id`,
    {
      ...fields,
      id,
    },
  )
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Reads a subscription in the background; `until` waits for the n-th item. */
function reader<T>(iterable: AsyncIterable<T>) {
  const items: T[] = []
  let ended = false
  const done = (async () => {
    for await (const x of iterable) items.push(x)
    ended = true
  })()
  return {
    items,
    get ended() {
      return ended
    },
    done,
    async until(count: number, timeoutMs = 8000) {
      await waitFor(
        () => items.length >= count || ended,
        timeoutMs,
        () => JSON.stringify(items),
      )
      return items
    },
  }
}

async function waitFor(ok: () => boolean, timeoutMs = 8000, what = () => '') {
  const t0 = Date.now()
  while (!ok()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out ${what()}`)
    await sleep(20)
  }
}

describe('deployments.log', () => {
  it('keeps listening after the switch-over until the engine is done with the deployment', async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    const id = deployment(svc, 1, { status: 'deploying', started_at: Date.now() })
    let finish = () => {}
    running.set(
      id,
      new Promise<void>((r) => {
        finish = r
      }),
    )
    const log = new DeploymentLogger(app, id)
    log.sys('Container started')
    // the activate step: the row is final, the engine is not done yet (drain, stop of the previous container)
    setDeployment(id, { status: 'active', finished_at: Date.now() })
    const ac = new AbortController()
    const sub = reader(await ws(ac.signal).deployments.log({ id }))
    await sub.until(1)
    log.sys('Stopping the previous container api-1')
    log.sys('Deployed in 35s')
    log.close()
    await sleep(50)
    expect(sub.ended).toBe(false)
    // no deploymentDone event: the engine letting go is enough
    running.delete(id)
    finish()
    await sub.done
    expect(sub.items.flatMap((i) => i.lines.map((l) => l.m))).toEqual([
      'Container started',
      'Stopping the previous container api-1',
      'Deployed in 35s',
    ])
    expect(sub.items.at(-1)?.done).toBe(true)
    ac.abort()
  })

  it('sends a burst of lines in a few messages, complete and in order, with the end last', async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    const id = deployment(svc, 1, { status: 'building', started_at: Date.now() })
    const log = new DeploymentLogger(app, id)
    const sub = reader(await ws().deployments.log({ id }))
    await sub.until(1)
    const lines = Array.from({ length: 900 }, (_, i) => `line ${i}`)
    for (let i = 0; i < 3; i++) {
      for (const l of lines.slice(i * 300, (i + 1) * 300)) log.sys(l)
      await sleep(5)
    }
    log.sys('last')
    bus.deploymentDone(id)
    log.close()
    await sub.done
    expect(sub.items.flatMap((i) => i.lines.map((l) => l.m))).toEqual([...lines, 'last'])
    expect(sub.items.length).toBeLessThan(15)
    expect(sub.items.map((i) => i.done)).toEqual([...sub.items.slice(1).map(() => false), true])
  })

  it('ends at once for a finished deployment and for one that never ran', async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    const old = deployment(svc, 1, { status: 'superseded', started_at: 1, finished_at: 2 })
    const cancelled = deployment(svc, 2, { status: 'cancelled', finished_at: 2 })
    for (const id of [old, cancelled]) {
      const sub = reader(await ws().deployments.log({ id }))
      await sub.done
      expect(sub.items.at(-1)?.done).toBe(true)
    }
  })
})

/** A fake Docker container whose log streams and states the test hands out in turn. */
function fakeContainer() {
  const streams: PassThrough[] = []
  const states: { Status: string; Running: boolean; Restarting: boolean }[] = []
  const calls: Record<string, unknown>[] = []
  const c = {
    streams,
    states,
    calls,
    removed: false,
    docker: {
      getContainer: () => ({
        inspect: async () => {
          if (c.removed) throw Object.assign(new Error('No such container'), { statusCode: 404 })
          return {
            Config: { Tty: false },
            State: states.length > 1 ? states.shift() : (states[0] ?? { Status: 'running', Running: true }),
          }
        },
        logs: async (opts: Record<string, unknown>) => {
          calls.push(opts)
          const s = new PassThrough()
          streams.push(s)
          return s
        },
      }),
    },
  }
  return c
}

describe('deployments.runtimeLog', () => {
  it('follows the container across a stop and start, without repeating lines', async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    const id = deployment(svc, 1, { status: 'active', container_id: 'ctr1', container_name: 'api-1' })
    db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: id, s: svc })
    const c = fakeContainer()
    docker = c.docker
    const ac = new AbortController()
    const sub = reader(await ws(ac.signal).deployments.runtimeLog({ serviceId: svc }))
    const messages = () => sub.items.flatMap((i) => i.lines.map((l) => l.m))
    await waitFor(() => c.streams.length === 1)
    expect(c.calls[0]).toMatchObject({ tail: 500, follow: true })
    c.streams[0]?.write(frame(1, msg(STAMP, 'first run\n')))
    c.streams[0]?.write(frame(1, msg(STAMP2, 'same millisecond\n')))
    await waitFor(() => messages().length === 2)
    // the container stops: Docker ends the follow stream
    c.states.push({ Status: 'exited', Running: false, Restarting: false })
    c.states.push({ Status: 'running', Running: true, Restarting: false })
    const before = sub.items.length
    c.streams[0]?.end()
    // re-opened once it runs again, at the last line's millisecond and without a tail
    await waitFor(() => c.streams.length === 2)
    expect(sub.items.slice(before)).toEqual([
      { lines: [], note: 'Container stopped; waiting for it to start…' },
      { lines: [], note: null },
    ])
    expect(c.calls[1]).toMatchObject({ since: `${Math.floor(T2 / 1000)}.500000000`, follow: true })
    expect(c.calls[1]).not.toHaveProperty('tail')
    // Docker repeats the lines of that millisecond: dropped
    c.streams[1]?.write(frame(1, msg(STAMP2, 'same millisecond\n')))
    c.streams[1]?.write(frame(1, msg('2026-12-05T10:00:09Z', 'second run\n')))
    await waitFor(() => messages().length >= 3)
    await sleep(50)
    expect(messages()).toEqual(['first run', 'same millisecond', 'second run'])
    // removed meanwhile: the log says so and ends
    c.removed = true
    c.streams[1]?.end()
    await sub.done
    expect(sub.items.at(-1)).toEqual({ lines: [], note: 'The container no longer exists' })
  }, 15_000)

  it("keeps a run's last output without a line end apart from the next run's, and shows it once", async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    const id = deployment(svc, 1, { status: 'active', container_id: 'ctr4', container_name: 'api-1' })
    db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: id, s: svc })
    const c = fakeContainer()
    docker = c.docker
    const ac = new AbortController()
    const sub = reader(await ws(ac.signal).deployments.runtimeLog({ serviceId: svc }))
    const messages = () => sub.items.flatMap((i) => i.lines.map((l) => l.m))
    await waitFor(() => c.streams.length === 1)
    c.streams[0]?.write(frame(1, msg(STAMP, 'first line\n')))
    // printf 'no newline at exit'; exit 3: shown at once, not only when the stream ends
    c.streams[0]?.write(frame(1, msg(STAMP2, 'no newline at exit')))
    await waitFor(() => messages().length === 2)
    c.states.push({ Status: 'exited', Running: false, Restarting: false })
    c.states.push({ Status: 'running', Running: true, Restarting: false })
    c.streams[0]?.end()
    await waitFor(() => c.streams.length === 2)
    // the re-opened log repeats that millisecond's message (dropped), then the restarted run's output follows
    c.streams[1]?.write(frame(1, msg(STAMP2, 'no newline at exit')))
    c.streams[1]?.write(frame(1, msg('2026-12-05T10:00:09Z', 'first line\n')))
    await waitFor(() => messages().length >= 3)
    await sleep(50)
    expect(messages()).toEqual(['first line', 'no newline at exit', 'first line'])
    ac.abort()
    await sub.done
  }, 15_000)

  it("ends with 'Container stopped' for an older deployment's stopped container", async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    const id = deployment(svc, 1, { status: 'failed', container_id: 'ctr2', container_name: 'api-1' })
    const c = fakeContainer()
    c.states.push({ Status: 'exited', Running: false, Restarting: false })
    docker = c.docker
    const sub = reader(await ws().deployments.runtimeLog({ serviceId: svc, deploymentId: id }))
    await waitFor(() => c.streams.length === 1)
    c.streams[0]?.write(frame(2, msg(STAMP, 'health check failed\n')))
    c.streams[0]?.end()
    await sub.done
    expect(sub.items).toEqual([
      { lines: [{ t: T, s: 'err', m: 'health check failed' }], note: null },
      { lines: [], note: 'Container stopped' },
    ])
  })

  it('waits for the container of a deployment that is still building, then follows it', async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    const id = deployment(svc, 1, { status: 'building', started_at: Date.now() })
    const c = fakeContainer()
    docker = c.docker
    const ac = new AbortController()
    const sub = reader(await ws(ac.signal).deployments.runtimeLog({ serviceId: svc, deploymentId: id }))
    await sub.until(1)
    expect(sub.items[0]).toEqual({ lines: [], note: 'Waiting for the container to be created…' })
    setDeployment(id, { status: 'deploying', container_id: 'ctr3', container_name: 'api-1' })
    await sub.until(2)
    expect(sub.items[1]).toEqual({ lines: [], note: null })
    await waitFor(() => c.streams.length === 1)
    c.streams[0]?.write(frame(1, msg(STAMP, 'listening on :8080\n')))
    await sub.until(3)
    expect(sub.items[2]?.lines.map((l) => l.m)).toEqual(['listening on :8080'])
    ac.abort()
    await sub.done
  })

  it("follows a service's first deployment while it runs, and not one queued behind it", async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    deployment(svc, 1, { status: 'failed', container_id: 'ctr0', container_name: 'api-1' })
    deployment(svc, 2, { status: 'deploying', container_id: 'ctr5', container_name: 'api-2' })
    deployment(svc, 3, { status: 'queued' })
    const c = fakeContainer()
    docker = c.docker
    const ac = new AbortController()
    const sub = reader(await ws(ac.signal).deployments.runtimeLog({ serviceId: svc }))
    await waitFor(() => c.streams.length === 1)
    c.streams[0]?.write(frame(1, msg(STAMP, 'migrating\n')))
    await sub.until(1)
    expect(sub.items).toEqual([{ lines: [{ t: T, s: 'out', m: 'migrating' }], note: null }])
    ac.abort()
    await sub.done
  })

  it('says there is no deployment yet only before the first one', async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    const sub = reader(await ws().deployments.runtimeLog({ serviceId: svc }))
    await sub.done
    expect(sub.items).toEqual([{ lines: [], note: 'No deployment yet' }])
  })

  it('shows what the newest deployment printed when none ever succeeded', async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    deployment(svc, 1, { status: 'failed', container_name: 'api-1' })
    deployment(svc, 2, { status: 'failed', container_id: 'ctr6', container_name: 'api-2' })
    const c = fakeContainer()
    c.states.push({ Status: 'exited', Running: false, Restarting: false })
    docker = c.docker
    const sub = reader(await ws().deployments.runtimeLog({ serviceId: svc }))
    await waitFor(() => c.streams.length === 1)
    c.streams[0]?.write(frame(2, msg(STAMP, 'DATABASE_URL is not set\n')))
    c.streams[0]?.end()
    await sub.done
    expect(sub.items).toEqual([
      { lines: [{ t: T, s: 'err', m: 'DATABASE_URL is not set' }], note: null },
      { lines: [], note: 'Container stopped' },
    ])
  })

  it('names the only deployment, and what became of it, when it never had a container', async () => {
    for (const [status, note] of [
      ['failed', 'Deployment #1 failed before its container was created'],
      ['cancelled', 'Deployment #1 was cancelled before its container was created'],
    ] as const) {
      const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
      deployment(svc, 1, { status, finished_at: 2 })
      const sub = reader(await ws().deployments.runtimeLog({ serviceId: svc }))
      await sub.done
      expect(sub.items).toEqual([{ lines: [], note }])
    }
  })

  it('tells the sheet which deployment it shows, so the Logs tab opens a new stream when that changes', async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    const logged = async () => (await api.services.get({ id: svc })).loggedDeployment?.seq ?? null
    const activate = (id: string) => {
      setDeployment(id, { status: 'active' })
      db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: id, s: svc })
    }
    expect(await logged()).toBeNull()
    // the first deployment, from the moment it is queued; not one queued behind it
    const one = deployment(svc, 1, { status: 'queued' })
    expect(await logged()).toBe(1)
    setDeployment(one, { status: 'deploying' })
    const two = deployment(svc, 2, { status: 'queued' })
    expect(await logged()).toBe(1)
    // it fails: the one behind it is next; when that fails too, its output stays
    setDeployment(one, { status: 'failed' })
    expect(await logged()).toBe(2)
    setDeployment(two, { status: 'failed' })
    expect(await logged()).toBe(2)
    // a later first success is the same stream from its start on
    const three = deployment(svc, 3, { status: 'building' })
    expect(await logged()).toBe(3)
    activate(three)
    expect(await logged()).toBe(3)
    // a redeploy leaves the running container's stream alone until it takes over, and when it fails
    const four = deployment(svc, 4, { status: 'deploying' })
    expect(await logged()).toBe(3)
    setDeployment(four, { status: 'failed' })
    expect(await logged()).toBe(3)
    const five = deployment(svc, 5, { status: 'deploying' })
    activate(five)
    expect(await logged()).toBe(5)
  })

  it('stays with a failed first deployment when the one queued behind it was cancelled before it started', async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    const logged = async () => (await api.services.get({ id: svc })).loggedDeployment?.seq ?? null
    const one = deployment(svc, 1, { status: 'deploying', started_at: 1 })
    const two = deployment(svc, 2, { status: 'queued' })
    setDeployment(two, { status: 'cancelled' })
    setDeployment(one, { status: 'failed' })
    expect(await logged()).toBe(1)
  })

  it('says a deployment never had a container rather than that it was removed', async () => {
    const svc = service(defaultSpec({ type: 'image', image: 'nginx:1' }))
    const failed = deployment(svc, 1, { status: 'failed', started_at: 1, finished_at: 2 })
    const removed = deployment(svc, 2, { status: 'removed', container_name: 'api-2' })
    const a = reader(await ws().deployments.runtimeLog({ serviceId: svc, deploymentId: failed }))
    await a.done
    expect(a.items).toEqual([{ lines: [], note: 'This deployment has no container' }])
    const b = reader(await ws().deployments.runtimeLog({ serviceId: svc, deploymentId: removed }))
    await b.done
    expect(b.items).toEqual([{ lines: [], note: 'The container was removed' }])
  })
})

describe('deployments.rollbackPreview', () => {
  it('lists what reverts, including a rotated shared secret, without any value', async () => {
    const base = defaultSpec({ type: 'image', image: 'nginx:1' })
    const vars = (v: Record<string, { value: string; secret?: boolean }>) =>
      Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, { value: x.value, secret: !!x.secret, buildArg: false }]),
      )
    const old: ServiceSpec = {
      ...base,
      source: { type: 'image', image: 'nginx:1.26' },
      variables: vars({
        STRIPE_KEY: { value: 'sk_old_revoked_key', secret: true },
        DB_URL: { value: '${{shared.DB}}' },
      }),
    }
    const current: ServiceSpec = {
      ...base,
      source: { type: 'image', image: 'nginx:1.27' },
      variables: vars({
        STRIPE_KEY: { value: 'sk_new_rotated_key', secret: true },
        DB_URL: { value: '${{shared.DB}}' },
      }),
    }
    const svc = service(current, { DB: { value: 'postgres://u:new-db-password@db/app', secret: true } })
    const target = deployment(svc, 1, {
      status: 'superseded',
      spec: old,
      env: { STRIPE_KEY: 'sk_old_revoked_key', DB_URL: 'postgres://u:old-db-password@db/app', GONE: 'x' },
    })
    const preview = await api.deployments.rollbackPreview({ deploymentId: target })
    expect(preview.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ section: 'source', before: 'nginx:1.27', after: 'nginx:1.26' }),
        expect.objectContaining({ section: 'variables', label: 'STRIPE_KEY', secret: true }),
      ]),
    )
    // STRIPE_KEY is in the settings diff already; DB_URL only differs through the shared secret
    expect(preview.env).toEqual(
      expect.arrayContaining([
        { key: 'DB_URL', kind: 'changed', secret: true },
        { key: 'GONE', kind: 'added', secret: false },
      ]),
    )
    expect(preview.env.map((e) => e.key)).not.toContain('STRIPE_KEY')
    const text = JSON.stringify(preview)
    for (const secret of ['sk_old_revoked_key', 'sk_new_rotated_key', 'old-db-password', 'new-db-password'])
      expect(text).not.toContain(secret)
  })
})
