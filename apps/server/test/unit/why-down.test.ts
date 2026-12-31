import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type ServiceSpec, type Variables } from '@space-station/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { Bus } from '#/bus.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { ContainerStates } from '#/docker/state.ts'
import { Engine } from '#/engine/engine.ts'
import { shownLines } from '#/engine/why-down.ts'
import { createRedactor } from '#/security/redact.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// What the General tab's banner gets from Docker of a service that is down (engine/why-down.ts), as the page asks for it
// (`services.whyDown`): Docker's error, the last lines of the right run, or the last health check, masked and only then
// cut; and nothing, rather than an error, when Docker cannot say. An in-memory Docker with one container.

const SERVICE = 'svc_0000000001'
const TOKEN = 'tok-5f0c2a91e7'
const KEY = '-----BEGIN KEY-----\nab12\ncd34\n-----END KEY-----'
const ESC = '\u001b'
/** The run that went down, and the start of the next one when Docker started it again. */
const BEGAN = '2026-12-30T22:55:46.750000000Z'
const FINISHED = '2026-12-30T22:55:49.250000000Z'
const STARTED = '2026-12-30T22:55:49.500000000Z'

/** A moment as a log is asked for it, `ms` later. */
const stamp = (iso: string, ms = 0) => {
  const at = Date.parse(iso) + ms
  return `${Math.floor(at / 1000)}.${String(at % 1000).padStart(3, '0')}000000`
}

const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })

/** A container's log as Docker gives it: one frame per line, each with its timestamp. */
const logOf = (lines: string[]) =>
  Buffer.concat(
    lines.map((l) => {
      const body = Buffer.from(`${FINISHED} ${l}\n`)
      const head = Buffer.alloc(8)
      head[0] = 1
      head.writeUInt32BE(body.length, 4)
      return Buffer.concat([head, body])
    }),
  )

class FakeDocker {
  state: Record<string, unknown> = {}
  restartCount = 0
  hostConfig: Record<string, unknown> = { RestartPolicy: { Name: 'no', MaximumRetryCount: 0 }, Memory: 0 }
  gone = false
  log: string[] | Error = []
  /** The logs of other containers, by id. */
  readonly logs: Record<string, string[]> = {}
  /** What was asked of the log, one entry per read. */
  readonly reads: Record<string, unknown>[] = []

  getContainer(id: string) {
    return {
      inspect: async () => {
        if (this.gone) throw dockerError(404, `No such container: ${id}`)
        return {
          Id: id,
          Name: '/shop-web-1',
          RestartCount: this.restartCount,
          Config: { Tty: false, Labels: { 'space-station.service-id': SERVICE } },
          HostConfig: this.hostConfig,
          State: {
            Status: 'exited',
            Running: false,
            Restarting: false,
            OOMKilled: false,
            ExitCode: 3,
            Error: '',
            StartedAt: BEGAN,
            FinishedAt: FINISHED,
            ...this.state,
          },
        }
      },
      logs: async ({ since, until, tail }: Record<string, unknown>) => {
        this.reads.push({ since, until, tail })
        if (this.log instanceof Error) throw this.log
        return logOf(this.logs[id] ?? this.log)
      },
    }
  }
}

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

const secret = (value: string) => ({ value, secret: true, buildArg: false })
const plain = (value: string) => ({ value, secret: false, buildArg: false })

/** Service web, whose deployment #1 is active in container c1, with a secret of one line and one of several. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'panel-why-down-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
  const db = new Db(join(dir, 'space-station.db'))
  cleanup.push(() => db.close())
  const docker = new FakeDocker()
  const holder = new DockerHolder()
  holder.conn = { docker } as never
  holder.error = null
  const settings = new Settings(db)
  const app = {
    cfg: { dataDir: dir },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus: new Bus(),
    settings,
    docker: holder,
    instanceId: settings.get('instanceId'),
  } as unknown as App
  const states = new ContainerStates(app)
  cleanup.push(() => states.stop())
  ;(app as { engine: Engine }).engine = new Engine(app, states)
  const base = defaultSpec({ type: 'image', image: 'app:1' })
  const spec: ServiceSpec = {
    ...base,
    variables: { API_TOKEN: secret(TOKEN), TLS_KEY: secret(KEY) },
  }
  db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', 1, 1)`,
  )
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, next_seq, desired_state, created_at, updated_at)
     VALUES (:id, 'prj_shop', 'web', 'Web', :spec, 2, 'running', 1, 1)`,
    { id: SERVICE, spec: storeSpec(app.box, spec) },
  )
  db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, strategy, spec, env, container_id, container_name, created_at, started_at, finished_at)
     VALUES ('dep_0000000001', :s, 1, 'active', 'apply', 'recreate', :spec, :env, 'c1', 'shop-web-1', 1, 1, 1)`,
    {
      s: SERVICE,
      spec: storeSpec(app.box, spec),
      env: app.box.seal(JSON.stringify({ API_TOKEN: TOKEN, TLS_KEY: KEY })),
    },
  )
  db.run(`UPDATE services SET active_deployment_id = 'dep_0000000001'`)
  const api = appRouter.createCaller({
    app,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  })
  /** Deploys these variables as #1, with their references resolved to `env`. */
  const deploy = (variables: Variables, env: Record<string, string>) => {
    const stored = storeSpec(app.box, { ...base, variables })
    db.run('UPDATE services SET spec = :s, draft = NULL WHERE id = :id', { s: stored, id: SERVICE })
    db.run('UPDATE deployments SET spec = :s, env = :e', { s: stored, e: app.box.seal(JSON.stringify(env)) })
  }
  /** Stages these variables. */
  const stage = (variables: Variables) =>
    db.run('UPDATE services SET draft = :d WHERE id = :id', {
      d: storeSpec(app.box, { ...base, variables }),
      id: SERVICE,
    })
  return { app, db, docker, holder, states, deploy, stage, ask: () => api.services.whyDown({ id: SERVICE }) }
}

describe('the last lines of a container that went down', () => {
  it('are the last of that run while it does not run, masked, without blank lines and stack frames', async () => {
    const { docker, ask } = setup()
    docker.log = [
      'listening on :8080',
      '',
      `${ESC}[31mError: the token ${TOKEN} was refused${ESC}[39m`,
      ...Array.from({ length: 10 }, (_, i) => `${ESC}[90m    at step${i} (/app/server.js:${i}:1)${ESC}[39m`),
      '   ',
      'Node.js v26.13.1',
    ]
    expect(await ask()).toEqual({
      error: null,
      lines: ['listening on :8080', 'Error: the token •••••• was refused', 'Node.js v26.13.1'],
      check: null,
      restartPolicy: { name: 'no', maximum: 0 },
      memoryBytes: 0,
    })
    // not of an earlier one, which can have ended for another reason
    expect(docker.reads).toEqual([{ tail: 2000, since: stamp(BEGAN) }])
  })

  it('are read the same way while Docker waits to try again: it then says that it runs', async () => {
    const { docker, ask } = setup()
    docker.state = { Status: 'restarting', Running: true, Restarting: true, ExitCode: 1 }
    docker.log = ['no database']
    expect((await ask())?.lines).toEqual(['no database'])
    expect(docker.reads).toEqual([{ tail: 2000, since: stamp(BEGAN) }])
  })

  describe('are asked for by their time once it runs again, as the last ones are of the new run', () => {
    /** Docker waits for the next try of a run that began then, and then starts it. */
    async function again(began: string) {
      const s = setup()
      s.docker.state = { Status: 'running', Running: true, ExitCode: 0, StartedAt: began }
      await s.states.inspect('c1')
      s.docker.restartCount = 1
      s.docker.state = {
        Status: 'restarting',
        Running: true,
        Restarting: true,
        ExitCode: 1,
        StartedAt: began,
      }
      await s.states.inspect('c1')
      s.docker.state = { Status: 'running', Running: true, ExitCode: 0, StartedAt: STARTED }
      s.docker.log = ['no database']
      return s
    }

    it('from the start of the run that ended, until the start of the new one', async () => {
      const { docker, ask } = await again(BEGAN)
      expect((await ask())?.lines).toEqual(['no database'])
      expect(docker.reads).toEqual([{ since: stamp(BEGAN), until: stamp(STARTED) }])
    })

    it('from 10 s before its end when it ran for longer', async () => {
      const { docker, ask } = await again('2026-12-30T21:00:00.000000000Z')
      await ask()
      expect(docker.reads).toEqual([{ since: stamp(FINISHED, -10_000), until: stamp(STARTED) }])
    })

    it('from 10 s before its end when its start is not known', async () => {
      const { docker, states, ask } = await again(BEGAN)
      // as after a gap in Docker's events; the restart is still known
      const start = vi.spyOn(states, 'lastRunStart').mockReturnValue(null)
      await ask()
      // Docker's event of the crash comes after the page asked: the start known is the new run's
      start.mockReturnValue(Date.parse(STARTED))
      await ask()
      const read = { since: stamp(FINISHED, -10_000), until: stamp(STARTED) }
      expect(docker.reads).toEqual([read, read])
    })
  })

  it('are read of a container that ran out of memory too', async () => {
    const { docker, ask } = setup()
    docker.state = { OOMKilled: true, ExitCode: 137 }
    docker.log = ['indexing 18402 photos']
    expect((await ask())?.lines).toEqual(['indexing 18402 photos'])
  })

  it("are of the active deployment's container, not of a newer one that failed", async () => {
    const { db, docker, states, ask } = setup()
    await states.inspect('c1')
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, strategy, spec, env, container_id, container_name, created_at, started_at, finished_at)
       SELECT 'dep_0000000002', service_id, 2, 'failed', trigger, strategy, spec, env, 'c2', 'shop-web-2', 2, 2, 2 FROM deployments`,
    )
    docker.logs.c1 = ['no database']
    docker.logs.c2 = ['unknown option --prot']
    expect((await ask())?.lines).toEqual(['no database'])
  })

  it('are null when Docker cannot read the log, and the rest is there', async () => {
    const { docker, ask } = setup()
    docker.log = dockerError(501, 'configured logging driver does not support reading')
    docker.hostConfig = { RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 }, Memory: 512 * 2 ** 20 }
    expect(await ask()).toEqual({
      error: null,
      lines: null,
      check: null,
      restartPolicy: { name: 'on-failure', maximum: 3 },
      memoryBytes: 512 * 2 ** 20,
    })
  })
})

describe('a start that Docker refused', () => {
  const REASON =
    'failed to set up container networking: driver failed programming external connectivity on endpoint shop-web-1 (37e6cd3f43fa0b54c65d2e83350960c5c33c6b515e4d0cd612d6a8026d89dd09): Bind for 0.0.0.0:8080 failed: port is already allocated'

  it("gives Docker's error whole, and no lines: the log is of the run before", async () => {
    const { docker, ask } = setup()
    docker.state = { ExitCode: 128, Error: `${REASON} ${'x'.repeat(500)} ${TOKEN}` }
    docker.log = ['a line of the run before']
    expect(await ask()).toMatchObject({
      error: `${REASON} ${'x'.repeat(500)} ••••••`,
      lines: null,
      check: null,
    })
    expect(docker.reads).toEqual([])
  })

  it('gives the answer Docker did not leave on the container, with what to fix once', async () => {
    const { docker, states, ask } = setup()
    const answer =
      "error while mounting volume '/var/lib/docker/volumes/x_data/_data': failed to mount local volume: mount /data/volumes/data:/var/lib/docker/volumes/x_data/_data, flags: 0x1000: no such file or directory"
    docker.log = ['a line of the run before']
    await states.startRefused('c1', dockerError(400, `${answer} ${TOKEN}`))
    const why = await ask()
    expect(why).toMatchObject({ lines: null, check: null })
    expect(why?.error).toMatch(/no such file or directory ••••••\. Docker finds no folder for the volume/)
    expect(why?.error?.split('Docker finds no folder')).toHaveLength(2)
    expect(docker.reads).toEqual([])

    // before the error of an earlier start, which Docker keeps until one works
    docker.state = { ExitCode: 128, Error: REASON }
    expect((await ask())?.error).toBe(REASON)
    await states.startRefused('c1', dockerError(400, 'stat /mnt/nas/films: stale NFS file handle'))
    expect((await ask())?.error).toBe('stat /mnt/nas/films: stale NFS file handle')
  })

  it('says what to fix when Space station knows', async () => {
    const { docker, ask } = setup()
    docker.state = {
      Error:
        "error while mounting volume '/var/lib/docker/volumes/x_data/_data': failed to mount local volume: mount /data/volumes/data:/var/lib/docker/volumes/x_data/_data, flags: 0x1000: no such file or directory",
    }
    expect((await ask())?.error).toMatch(/no such file or directory\. Docker finds no folder for the volume/)
  })
})

describe('secrets in what is shown', () => {
  it('are masked when a plain variable got them from another service', async () => {
    const { app, db, docker, deploy, ask } = setup()
    const PASSWORD = 'pg-9f1c7be2'
    const theirs = { ...defaultSpec({ type: 'image', image: 'postgres:18' }) }
    theirs.variables = { POSTGRES_PASSWORD: secret(PASSWORD) }
    db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, next_seq, desired_state, created_at, updated_at)
       VALUES ('svc_0000000002', 'prj_shop', 'db', 'Db', :spec, 2, 'running', 1, 1)`,
      { spec: storeSpec(app.box, theirs) },
    )
    deploy(
      { DATABASE_URL: plain('postgres://app:${{db.POSTGRES_PASSWORD}}@db/shop') },
      { DATABASE_URL: `postgres://app:${PASSWORD}@db/shop` },
    )
    docker.log = [`cannot connect to postgres://app:${PASSWORD}@db/shop`]
    const masked = ['cannot connect to postgres://app:••••••@db/shop']
    expect((await ask())?.lines).toEqual(masked)

    // saved anew since, and this service is not deployed again yet
    theirs.variables = { POSTGRES_PASSWORD: secret('pg-the-new-one') }
    db.run(`UPDATE services SET spec = :spec WHERE slug = 'db'`, { spec: storeSpec(app.box, theirs) })
    expect((await ask())?.lines).toEqual(masked)
  })

  it('are masked with the value they had when it was deployed', async () => {
    const { docker, deploy, ask } = setup()
    const OLD = 'old-value-77aa'
    // as a rollback: its settings have the reference, its env what that gave then
    deploy({ API_TOKEN: secret('${{shared.TOKEN}}') }, { API_TOKEN: OLD })
    docker.log = [`token ${OLD} was refused`]
    expect((await ask())?.lines).toEqual(['token •••••• was refused'])
  })

  it('are masked once a variable is made secret, also in an edit that is only staged', async () => {
    const { docker, deploy, stage, ask } = setup()
    const LOGIN = 'app:hunter2-5f0c'
    deploy({ LOGIN: plain(LOGIN) }, { LOGIN })
    docker.log = [`cannot sign in as ${LOGIN}`]
    expect((await ask())?.lines).toEqual([`cannot sign in as ${LOGIN}`])
    stage({ LOGIN: secret(LOGIN) })
    expect((await ask())?.lines).toEqual(['cannot sign in as ••••••'])

    // with a reference in it, the app never prints it as it is written
    const written = `${LOGIN}@\${{SPACE_STATION_PRIVATE_DOMAIN}}`
    const printed = `cannot sign in as ${LOGIN}@web.shop.internal`
    deploy({ LOGIN: plain(written) }, { LOGIN: `${LOGIN}@web.shop.internal` })
    docker.log = [printed]
    expect((await ask())?.lines).toEqual([printed])
    stage({ LOGIN: secret(written) })
    expect((await ask())?.lines).toEqual(['cannot sign in as ••••••'])
    // the settings on a deployment's page do have it as written, and are masked with the same secrets
    docker.log = [`cannot sign in as ${written}`]
    expect((await ask())?.lines).toEqual(['cannot sign in as ••••••'])
  })

  it('keep the words beside a reference that does not resolve yet, in a staged secret', async () => {
    const { docker, stage, ask } = setup()
    docker.log = ['401 Unauthorized: the Bearer token was refused']
    stage({ AUTH: secret('Bearer ${{shared.GONE}}') })
    expect((await ask())?.lines).toEqual(docker.log)
  })

  it('are masked as the app got them, when the edit that makes them secret changes them too', async () => {
    const { app, db, docker, deploy, stage, ask } = setup()
    const LOGIN = 'app:hunter2-5f0c'
    const got = `${LOGIN}@web.shop.internal`
    deploy({ LOGIN: plain(`${LOGIN}@\${{SPACE_STATION_PRIVATE_DOMAIN}}`) }, { LOGIN: got })
    docker.log = [`cannot sign in as ${got}`]
    for (const staged of ['app:the-new-one', `${LOGIN}@\${{shared.GONE}}`]) {
      stage({ LOGIN: secret(staged) })
      expect((await ask())?.lines).toEqual(['cannot sign in as ••••••'])
    }

    // a shared one, which a plain variable refers to
    db.run('UPDATE projects SET shared_vars = :applied, shared_vars_draft = :staged', {
      applied: storeVars(app.box, { PASSWORD: plain('hunter2-5f0c') }),
      staged: storeVars(app.box, { PASSWORD: secret('the-new-one') }),
    })
    deploy({ DB: plain('postgres://app:${{shared.PASSWORD}}@db') }, { DB: `postgres://${LOGIN}@db` })
    docker.log = [`cannot connect to postgres://${LOGIN}@db`]
    expect((await ask())?.lines).toEqual(['cannot connect to postgres://app:••••••@db'])
  })
})

describe('a service that is unhealthy', () => {
  const unhealthy = (Log: unknown[]) => ({
    Status: 'running',
    Running: true,
    ExitCode: 0,
    Health: { Status: 'unhealthy', FailingStreak: 3, Log },
  })

  it('gives its last health check, and no lines of the log', async () => {
    const { docker, ask } = setup()
    docker.state = unhealthy([
      { ExitCode: 1, Output: 'an earlier one' },
      { ExitCode: 22, Output: `\ncurl: (22) error: 503\r\ntoken=${TOKEN}\n` },
    ])
    expect(await ask()).toMatchObject({
      error: null,
      lines: null,
      check: { exitCode: 22, lines: ['curl: (22) error: 503', 'token=••••••'] },
    })
    expect(docker.reads).toEqual([])
  })

  it('gives the exit code of one that printed nothing, and nothing before the first one', async () => {
    const { docker, ask } = setup()
    docker.state = unhealthy([{ ExitCode: 1, Output: '' }])
    expect((await ask())?.check).toEqual({ exitCode: 1, lines: [] })
    docker.state = unhealthy([])
    expect((await ask())?.check).toBeNull()
  })
})

describe('what cannot be read', () => {
  it('is null, not an error: without Docker, without the container, before the first deploy', async () => {
    const { db, docker, holder, ask } = setup()
    docker.gone = true
    expect(await ask()).toBeNull()
    holder.conn = null
    expect(await ask()).toBeNull()
    db.run('UPDATE services SET active_deployment_id = NULL')
    expect(await ask()).toBeNull()
  })

  it('is nothing of a service that is not down', async () => {
    const { docker, ask } = setup()
    docker.state = { Status: 'running', Running: true, ExitCode: 0 }
    expect(await ask()).toMatchObject({ error: null, lines: null, check: null })
    expect(docker.reads).toEqual([])
  })
})

describe('the lines shown', () => {
  const redact = createRedactor([TOKEN, KEY])

  it('are the last 20 that say something', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`)
    expect(shownLines(lines, redact)).toEqual(lines.slice(-20))
    // the message is above its frames, however many
    const frames = Array.from({ length: 100 }, (_, i) => `    at step${i} (/app/server.js:${i}:1)`)
    expect(shownLines(['Error: no database', ...frames], redact)).toEqual(['Error: no database'])
    // a Java frame starts with a tab; a sentence that begins with "at" is no frame
    expect(shownLines(['at noon', '\tat com.shop.Main.run(Main.java:12)', '', ' at last'], redact)).toEqual([
      'at noon',
    ])
    expect(shownLines(['', ' '], redact)).toEqual([])
  })

  it('are masked before they are cut, so that no part of a secret is left at the cut', () => {
    const [cut] = shownLines([`${'x'.repeat(195)}${TOKEN} and more`], redact)
    expect(cut).toBe(`${'x'.repeat(195)}•••••…`)
    // exactly as long as a line may be
    expect(shownLines(['y'.repeat(200)], redact)).toEqual(['y'.repeat(200)])
    // no character is cut in half
    expect(shownLines(['🚀'.repeat(300)], redact)).toEqual([`${'🚀'.repeat(200)}…`])
  })

  it('are masked once the colour codes are gone, and together, for a secret of several lines', () => {
    const inColour = `${TOKEN.slice(0, 5)}${ESC}[1m${TOKEN.slice(5)}${ESC}[0m`
    expect(shownLines([`token ${inColour}`], redact)).toEqual(['token ••••••'])
    // two of its lines are too short to be masked on their own; its first ones are above the lines shown
    const after = Array.from({ length: 18 }, (_, i) => `line ${i}`)
    expect(shownLines(['bad key:', ...KEY.split('\n'), ...after], redact)).toEqual([
      'bad key:',
      '••••••',
      ...after,
    ])
  })
})
