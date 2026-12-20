import { defaultSpec, parseTerminalServerMessage, type TerminalServerMessage } from '@space-station/shared'
import type Docker from 'dockerode'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { COOKIE_PLAIN, createSession } from '#/auth/sessions.ts'
import { closeEndedSessionSockets, SESSION_ENDED_CLOSE_CODE } from '#/auth/socket-registry.ts'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { storeSpec } from '#/core/specs.ts'
import { baseLabels } from '#/docker/labels.ts'
import { NoShellError, openTerminal, type Terminal } from '#/docker/terminal.ts'
import { ensureImage } from '#/engine/images.ts'
import { MAX_TERMINALS } from '#/http/terminal.ts'
import { bootPanel, type Harness } from './harness.ts'

// A service's terminal against the local Docker: the shell itself (docker/terminal.ts) in containers of this test
// panel, and the WebSocket route (http/terminal.ts) through a service whose active deployment names one of them. No
// host ports; every container carries this panel's labels and goes with it.

let h: Harness
let docker: Docker
let seq = 0

beforeAll(async () => {
  h = await bootPanel()
  docker = h.panel.app.docker.get().docker
  await ensureImage(docker, PROBE_IMAGE)
})

afterAll(async () => {
  await h?.close()
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until<T>(what: string, fn: () => T | Promise<T>, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(100)
  }
}

/** A running busybox container of this panel, doing nothing; no network. */
async function container(opts: { user?: string; env?: string[] } = {}) {
  const c = await docker.createContainer({
    Image: PROBE_IMAGE,
    Cmd: ['/bin/sleep', '3600'],
    User: opts.user,
    Env: opts.env,
    Labels: baseLabels(h.panel.app.instanceId, 'probe'),
    NetworkDisabled: true,
    HostConfig: { NetworkMode: 'none' },
  })
  await c.start()
  return c
}

/** The commands running in a container, as `docker top` gives them. */
async function commands(c: Docker.Container): Promise<string[]> {
  const top = (await c.top()) as { Processes: string[][] }
  return top.Processes.map((p) => p.at(-1) ?? '')
}

/** The terminals' shells running in a container: `exec sh` leaves a process whose command is just "sh". */
async function shells(c: Docker.Container): Promise<number> {
  return (await commands(c)).filter((cmd) => cmd === 'sh').length
}

/** What a terminal printed, as text, kept as it comes. */
function collect(t: Terminal) {
  let text = ''
  t.output.on('data', (chunk: Buffer) => {
    text += chunk.toString('utf8')
  })
  return {
    text: () => text,
    until: (s: string) => until(`"${s}" in the terminal`, () => text.includes(s)),
  }
}

describe('openTerminal() against Docker', () => {
  it('opens a shell of the size it was given, follows a resize and reports its exit code', async () => {
    const c = await container()
    const t = await openTerminal(docker, c, { cols: 100, rows: 30, root: false })
    expect(t.pid).toBeGreaterThan(1)
    const out = collect(t)
    t.write(Buffer.from('stty size\n'))
    await out.until('30 100')
    await t.resize(120, 40)
    t.write(Buffer.from('stty size\n'))
    await out.until('40 120')
    // the PID line never reaches the output
    expect(out.text()).not.toMatch(new RegExp(`^${t.pid}\\b`))
    t.write(Buffer.from('exit 3\n'))
    expect(await t.exited).toBe(3)
    await t.end()
  })

  it("runs as the container's user, or as root when asked", async () => {
    const c = await container({ user: '1000' })
    for (const [root, uid] of [
      [false, '1000'],
      [true, '0'],
    ] as const) {
      const t = await openTerminal(docker, c, { cols: 80, rows: 24, root })
      const out = collect(t)
      t.write(Buffer.from('echo "uid=$(id -u)."\n'))
      await out.until(`uid=${uid}.`)
      await t.end()
    }
    await until('no shell left', async () => (await shells(c)) === 0)
  })

  it('ends a shell that still runs, and what runs in it, leaving no process behind', async () => {
    const c = await container({ user: '1000' })
    const t = await openTerminal(docker, c, { cols: 80, rows: 24, root: false })
    const out = collect(t)
    t.write(Buffer.from('echo started; sleep 301\n'))
    await out.until('started')
    expect(await shells(c)).toBe(1)
    await t.end()
    // the same promise again: ending twice is harmless
    await t.end()
    await until('the shell and its sleep gone', async () => {
      const running = await commands(c)
      return !running.includes('sh') && !running.includes('sleep 301')
    })
    // 128 + SIGHUP: the first signal was enough
    expect(await t.exited).toBe(129)
  })

  it('says so when the image has no shell', async () => {
    const c = await container({ env: ['PATH=/nonexistent'] })
    await expect(openTerminal(docker, c, { cols: 80, rows: 24, root: false })).rejects.toBeInstanceOf(
      NoShellError,
    )
  })
})

/** A terminal through the route, as the browser opens it. */
class TestTerminal {
  readonly messages: TerminalServerMessage[] = []
  text = ''
  readonly closed: Promise<number>
  readonly #ws: WebSocket

  constructor(path: string, cookie: string, key: string) {
    this.#ws = new WebSocket(`${h.panel.url.replace(/^http/, 'ws')}${path}`, {
      headers: { cookie, origin: h.panel.url },
    })
    this.#ws.binaryType = 'arraybuffer'
    // the session was signed in over plain HTTP: its key is the first message, as the browser sends it
    this.#ws.addEventListener('open', () => this.#ws.send(JSON.stringify({ type: 'auth', key })))
    this.#ws.addEventListener('message', (e) => {
      if (typeof e.data === 'string') {
        const m = parseTerminalServerMessage(e.data)
        if (m) this.messages.push(m)
      } else this.text += Buffer.from(e.data as ArrayBuffer).toString('utf8')
    })
    this.closed = new Promise((resolve) => this.#ws.addEventListener('close', (e) => resolve(e.code)))
  }

  type(s: string) {
    this.#ws.send(Buffer.from(s))
  }

  close() {
    this.#ws.close()
  }

  message<T extends TerminalServerMessage['type']>(type: T) {
    return until(`a ${type} message`, () =>
      this.messages.find((m): m is Extract<TerminalServerMessage, { type: T }> => m.type === type),
    )
  }

  until(s: string) {
    return until(`"${s}" in the terminal`, () => this.text.includes(s))
  }
}

describe('the terminal route against Docker', () => {
  /** A service of a project of its own whose active deployment runs `c`: what the route looks up. */
  function serviceOf(c: Docker.Container): { id: string; target: string } {
    const { db, box } = h.panel.app
    const n = String(++seq).padStart(10, '0')
    const [project, service, deployment] = [`prj_${n}`, `svc_${n}`, `dep_${n}`]
    db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :s, :s, 0, 0)', {
      id: project,
      s: `term${n}`,
    })
    db.run(
      `INSERT INTO services (id, project_id, slug, name, created_at, updated_at) VALUES (:id, :p, 'shell', 'shell', 0, 0)`,
      { id: service, p: project },
    )
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, container_id, created_at)
       VALUES (:id, :s, 1, 'active', 'apply', :spec, :env, :c, 0)`,
      {
        id: deployment,
        s: service,
        spec: storeSpec(box, defaultSpec({ type: 'image', image: PROBE_IMAGE })),
        env: box.seal('{}'),
        c: c.id,
      },
    )
    db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: deployment, s: service })
    return { id: service, target: `term${n}/shell` }
  }

  const path = (id: string, root = false) =>
    `/api/services/${id}/terminal?cols=80&rows=24${root ? '&root=1' : ''}`
  const audits = (target: string) =>
    h.panel.app.db.all<{ actor: string; detail: string }>(
      'SELECT actor, detail FROM audit_log WHERE action = :a AND target = :t ORDER BY id',
      { a: 'service.terminal', t: target },
    )

  it('opens a shell as the container’s user or root, audits each, and closes when the container stops', async () => {
    const c = await container({ user: '1000' })
    const svc = serviceOf(c)

    const asRoot = new TestTerminal(path(svc.id, true), h.cookie(), h.key())
    expect(await asRoot.message('ready')).toEqual({ type: 'ready', user: 'root', containerUser: '1000' })
    asRoot.type('echo "uid=$(id -u)."\n')
    await asRoot.until('uid=0.')
    asRoot.close()

    const t = new TestTerminal(path(svc.id), h.cookie(), h.key())
    expect(await t.message('ready')).toEqual({ type: 'ready', user: '1000', containerUser: '1000' })
    t.type('echo $((6*7))\n')
    await t.until('42')
    expect(audits(svc.target)).toEqual([
      { actor: 'admin', detail: 'as root' },
      { actor: 'admin', detail: '' },
    ])

    await c.stop({ t: 0 })
    expect(await t.message('exit')).toMatchObject({ type: 'exit', stopped: true })
    expect(await t.closed).toBe(1000)
  })

  it('ends the shell when the browser closes the socket, and when the session ends', async () => {
    const c = await container()
    const svc = serviceOf(c)

    const t = new TestTerminal(path(svc.id), h.cookie(), h.key())
    await t.message('ready')
    expect(await shells(c)).toBe(1)
    t.close()
    await until('the shell ended', async () => (await shells(c)) === 0)

    // a session of its own: signing it out must not sign the harness's API client out
    const userId = h.panel.app.db.get<{ id: string }>('SELECT id FROM users')?.id ?? ''
    const session = createSession(h.panel.app.db, userId, '127.0.0.1', 'test', { bound: true })
    const other = new TestTerminal(path(svc.id), `${COOKIE_PLAIN}=${session.token}`, session.key ?? '')
    await other.message('ready')
    expect(await shells(c)).toBe(1)
    h.panel.app.db.run('DELETE FROM sessions WHERE user_agent = :ua', { ua: 'test' })
    expect(closeEndedSessionSockets(h.panel.app)).toBe(1)
    expect(await other.closed).toBe(SESSION_ENDED_CLOSE_CODE)
    await until('the shell ended', async () => (await shells(c)) === 0)
  })

  it(`refuses a terminal past ${MAX_TERMINALS} open ones`, async () => {
    const c = await container()
    const svc = serviceOf(c)
    const open = Array.from(
      { length: MAX_TERMINALS },
      () => new TestTerminal(path(svc.id), h.cookie(), h.key()),
    )
    await Promise.all(open.map((t) => t.message('ready')))
    const extra = new TestTerminal(path(svc.id), h.cookie(), h.key())
    expect(await extra.message('error')).toEqual({
      type: 'error',
      message: `${MAX_TERMINALS} terminals are open already. Close one first.`,
    })
    expect(await extra.closed).toBe(1000)
    for (const t of open) t.close()
    await until('every shell ended', async () => (await shells(c)) === 0, 30_000)
  })
})
