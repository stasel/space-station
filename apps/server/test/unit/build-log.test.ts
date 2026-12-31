import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type GithubSource } from '@space-station/shared'
import { afterAll, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { createSession, validateSession } from '#/auth/sessions.ts'
import { Bus, type LogLine } from '#/bus.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import { DeploymentLogger, deploymentLogDir, deploymentLogFile, readDeploymentLog } from '#/engine/logger.ts'
import { BUILD_KEY_LABEL, buildFromGitHub, buildKey } from '#/github/build.ts'
import { createRedactor, REDACTED } from '#/security/redact.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

const dir = mkdtempSync(join(tmpdir(), 'space-station-build-log-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => quiet }
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
const db = new Db(join(dir, 'space-station.db'))
afterAll(() => db.close())
const box = new SecretBox(randomBytes(32))
const bus = new Bus()
let docker: unknown = null
const app = {
  cfg: { dataDir: dir },
  log: quiet,
  db,
  box,
  bus,
  settings: { get: () => null },
  docker: { get: () => ({ docker }) },
  instanceId: 'build-log',
  engine: { whenDone: async () => {} },
} as unknown as App

const messages = (id: string, kind?: 'deploy' | 'build') => readDeploymentLog(app, id, kind).map((l) => l.m)
const storedLines = (id: string) =>
  readFileSync(deploymentLogFile(app, id), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>)

let n = 0
const newId = () => `dep_bl_${String(++n).padStart(6, '0')}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const source: GithubSource = {
  type: 'github',
  repo: 'acme/web',
  branch: 'main',
  commit: null,
  rootDir: '',
  dockerfile: 'Dockerfile',
  target: '',
}

describe('DeploymentLogger', () => {
  it('keeps the build output apart from the deploy steps, in one file numbered in one sequence', () => {
    const id = newId()
    const published: LogLine[] = []
    const off = bus.onDeploymentLog(id, (l) => published.push(l))
    const log = new DeploymentLogger(app, id)
    log.sys('Deployment #1 of shop/web (apply)')
    log.build.sys('Fetching acme/web@1234567')
    log.build.out('#5 [2/3] RUN npm ci')
    log.build.err('npm warn deprecated')
    log.sys('Creating container web-1')
    log.close()
    off()

    expect(storedLines(id).map((l) => [l.n, l.k, l.s])).toEqual([
      [1, 'deploy', 'sys'],
      [2, 'build', 'sys'],
      [3, 'build', 'out'],
      [4, 'build', 'err'],
      [5, 'deploy', 'sys'],
    ])
    expect(messages(id, 'deploy')).toEqual(['Deployment #1 of shop/web (apply)', 'Creating container web-1'])
    expect(messages(id, 'build')).toEqual([
      'Fetching acme/web@1234567',
      '#5 [2/3] RUN npm ci',
      'npm warn deprecated',
    ])
    expect(messages(id)).toHaveLength(5)
    // live subscribers get the kind with each line
    expect(published.map((l) => [l.n, l.k])).toEqual([
      [1, 'deploy'],
      [2, 'build'],
      [3, 'build'],
      [4, 'build'],
      [5, 'deploy'],
    ])
  })

  it('reads a stored log by kind, and a logger opened on it again numbers on after its lines', () => {
    const id = newId()
    mkdirSync(deploymentLogDir(app), { recursive: true })
    writeFileSync(
      deploymentLogFile(app, id),
      [
        { n: 1, t: 1, s: 'sys', m: 'Deployment #1 of shop/web (apply)', k: 'deploy' },
        { n: 2, t: 2, s: 'out', m: '#5 DONE 0.1s', k: 'build' },
      ]
        .map((l) => `${JSON.stringify(l)}\n`)
        .join(''),
    )
    expect(readDeploymentLog(app, id, 'deploy')).toEqual([
      { n: 1, t: 1, s: 'sys', m: 'Deployment #1 of shop/web (apply)', k: 'deploy' },
    ])
    expect(readDeploymentLog(app, id, 'build')).toEqual([
      { n: 2, t: 2, s: 'out', m: '#5 DONE 0.1s', k: 'build' },
    ])

    // as when recovery after a restart marks a deployment that was running as interrupted
    const log = new DeploymentLogger(app, id)
    log.build.out('#6 exporting to image')
    log.err('Interrupted: Space station stopped while this deployment was running')
    log.close()
    expect(readDeploymentLog(app, id).map((l) => [l.n, l.k])).toEqual([
      [1, 'deploy'],
      [2, 'build'],
      [3, 'build'],
      [4, 'deploy'],
    ])
  })

  it('redacts build lines like deploy lines', () => {
    const id = newId()
    const published: string[] = []
    const off = bus.onDeploymentLog(id, (l) => published.push(l.m))
    const redact = createRedactor(['npm-token-value-123', 'rotated-secret-456'])
    const log = new DeploymentLogger(app, id, redact)
    log.build.out('#7 RUN echo npm-token-value-123')
    log.build.err('auth with rotated-secret-456 failed')
    log.close()
    off()

    const stored = readFileSync(deploymentLogFile(app, id), 'utf8')
    for (const text of [stored, published.join('\n')]) {
      expect(text).not.toContain('npm-token-value-123')
      expect(text).not.toContain('rotated-secret-456')
    }
    expect(messages(id, 'build')).toEqual([`#7 RUN echo ${REDACTED}`, `auth with ${REDACTED} failed`])
  })

  it('takes no time to trim a line with many spaces in it', () => {
    const id = newId()
    const log = new DeploymentLogger(app, id)
    const line = `a${' '.repeat(100_000)}b`
    log.build.out(`${line}\t \r\n`)
    log.close()
    expect(messages(id, 'build')).toEqual([line])
  }, 2_000)

  it('caps each log on its own: a flood of build output leaves room for the deploy steps', () => {
    const id = newId()
    const log = new DeploymentLogger(app, id)
    log.sys('Building space-station/shop-web:1-1234567: its output is in the build log')
    for (let i = 0; i < 50_010; i++) log.build.out(`#9 ${i}`)
    log.sys('Built in 42s')
    log.sys('Deployed in 50s')
    log.close()

    // the few lines past the cap fit in the end it keeps: nothing is left out
    const build = messages(id, 'build')
    expect(build).toHaveLength(50_010)
    expect(build.at(-1)).toBe('#9 50009')
    expect(messages(id, 'deploy')).toEqual([
      'Building space-station/shop-web:1-1234567: its output is in the build log',
      'Built in 42s',
      'Deployed in 50s',
    ])
  })

  it('keeps the end of a huge failed build: the error section and Space station’s failure line', () => {
    const id = newId()
    const published: LogLine[] = []
    const off = bus.onDeploymentLog(id, (l) => published.push(l))
    const log = new DeploymentLogger(app, id)
    log.sys('Building space-station/shop-web:1-1234567: its output is in the build log')
    for (let i = 0; i < 60_000; i++) log.build.out(`#9 ${i}`)
    // BuildKit prints why it failed at the very end
    const failure = [
      '------',
      ' > [3/3] RUN npm run build:',
      'src/app.ts(3,7): error TS2322',
      'ERROR: failed to build: failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 1',
    ]
    for (const l of failure) log.build.out(l)
    log.build.err('The build failed (exit 1)')
    log.sys('Deployment failed: The build failed (exit 1)')
    // printed after the failure (a child process winding down): kept, written at close
    for (let i = 0; i < 3; i++) log.build.out(`late ${i}`)
    log.close()
    off()

    const build = readDeploymentLog(app, id, 'build')
    expect(build.slice(0, 2).map((l) => l.m)).toEqual(['#9 0', '#9 1'])
    expect(build[49_999]?.m).toBe('#9 49999')
    // 10,004 output lines past the cap, of which the last 500 are kept
    expect(build[50_000]).toMatchObject({ s: 'sys', m: '… 9504 lines omitted' })
    expect(build.slice(50_001, 50_501).map((l) => l.m)).toEqual([
      ...Array.from({ length: 496 }, (_, i) => `#9 ${59_504 + i}`),
      ...failure,
    ])
    expect(build[50_501]).toMatchObject({ s: 'err', m: 'The build failed (exit 1)' })
    expect(build.slice(50_502).map((l) => l.m)).toEqual(['late 0', 'late 1', 'late 2'])
    expect(build).toHaveLength(50_505)
    // numbered in order, as live subscribers got them
    const all = readDeploymentLog(app, id)
    expect(all.map((l) => l.n)).toEqual(all.map((_, i) => i + 1))
    expect(published.map((l) => l.n)).toEqual(all.map((l) => l.n))
    expect(messages(id, 'deploy')).toEqual([
      'Building space-station/shop-web:1-1234567: its output is in the build log',
      'Deployment failed: The build failed (exit 1)',
    ])
  })

  it('lets error lines past the cap through up to a budget, then keeps only the last of them', () => {
    const id = newId()
    const log = new DeploymentLogger(app, id)
    for (let i = 0; i < 50_000; i++) log.build.out(`#9 ${i}`)
    for (let i = 0; i < 5_000; i++) log.build.err(`warning ${i}`)
    log.close()

    const build = messages(id, 'build')
    expect(build.slice(50_000, 50_002)).toEqual(['warning 0', 'warning 1'])
    expect(build[51_999]).toBe('warning 1999')
    expect(build[52_000]).toBe('… 2500 lines omitted')
    expect(build.slice(52_001)).toEqual(Array.from({ length: 500 }, (_, i) => `warning ${4_500 + i}`))
    expect(build).toHaveLength(52_501)
  })
})

describe('buildFromGitHub', () => {
  const input = (sha: string, log: DeploymentLogger) => ({
    app,
    projectSlug: 'shop',
    serviceSlug: 'web',
    serviceId: 'svc_bl_web',
    seq: 4,
    source,
    sha,
    variables: {},
    env: {},
    token: null,
    log,
    signal: new AbortController().signal,
  })
  /** A Docker with the given images, all of them inspectable. */
  const fakeDocker = (images: { Id: string; Labels: Record<string, string> }[]) => ({
    listImages: async () => images,
    getImage: (ref: string) => ({
      inspect: async () => {
        const img = images.find((i) => i.Id === ref)
        if (!img) throw Object.assign(new Error('No such image'), { statusCode: 404 })
        return { Id: img.Id, RepoDigests: [], Config: {} }
      },
      tag: async () => {},
    }),
  })

  it("writes the build's progress and failure to the build log, and only a pointer to it in the deploy log", async () => {
    docker = fakeDocker([])
    const id = newId()
    const log = new DeploymentLogger(app, id)
    // an invalid SHA fails the checkout at once, before git runs
    await expect(buildFromGitHub(input('not-a-commit', log))).rejects.toThrow('Not a commit SHA')
    log.close()
    expect(messages(id, 'deploy')).toEqual([
      expect.stringMatching(/^Building \S+:4-not-a-c: its output is in the build log$/),
    ])
    expect(readDeploymentLog(app, id, 'build').map((l) => [l.s, l.m])).toEqual([
      ['sys', 'Fetching acme/web@not-a-c'],
      ['err', 'Not a commit SHA: not-a-commit'],
    ])
  })

  it('tells about a reused image in both logs', async () => {
    const sha = 'b'.repeat(40)
    docker = fakeDocker([
      {
        Id: 'sha256:0123456789abcdef',
        Labels: {
          ...baseLabels('build-log', 'image'),
          [LABEL.serviceId]: 'svc_bl_web',
          [BUILD_KEY_LABEL]: buildKey(source, sha, [], []),
        },
      },
    ])
    const id = newId()
    const log = new DeploymentLogger(app, id)
    await expect(buildFromGitHub(input(sha, log))).resolves.toMatchObject({ reused: true })
    log.close()
    const reused = 'Reusing the image built from bbbbbbb with the same settings (0123456789ab)'
    expect(messages(id, 'deploy')).toEqual([reused])
    expect(messages(id, 'build')).toEqual([reused])
  })
})

// ── the deployments.log subscription ───────────────────────────────────────────────────────────────────────────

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

const t0 = Date.now()
db.run(
  `INSERT INTO projects (id, slug, name, shared_vars, created_at, updated_at)
   VALUES ('prj_bl', 'shop', 'Shop', :sv, :t, :t)`,
  { sv: storeVars(box, {}), t: t0 },
)
db.run(
  `INSERT INTO services (id, project_id, slug, name, spec, created_at, updated_at)
   VALUES ('svc_bl_web', 'prj_bl', 'web', 'Web', :spec, :t, :t)`,
  { spec: storeSpec(box, defaultSpec(source)), t: t0 },
)
function deployment(seq: number, fields: Record<string, string | number | null>): string {
  const id = newId()
  const row: Record<string, string | number | null> = {
    id,
    service_id: 'svc_bl_web',
    seq,
    trigger: 'apply',
    spec: storeSpec(box, defaultSpec(source)),
    env: box.seal('{}'),
    created_at: Date.now(),
    ...fields,
  }
  const keys = Object.keys(row)
  db.run(`INSERT INTO deployments (${keys.join(', ')}) VALUES (${keys.map((k) => `:${k}`).join(', ')})`, row)
  return id
}

/** Reads a subscription in the background; `until` waits for the n-th item. */
function reader<T>(iterable: AsyncIterable<T>) {
  const items: T[] = []
  const done = (async () => {
    for await (const x of iterable) items.push(x)
    return items
  })()
  return {
    items,
    done,
    async until(count: number) {
      while (items.length < count) await sleep(10)
    },
  }
}

describe('deployments.log', () => {
  it('streams one log: the deploy steps by default, the build output when asked for', async () => {
    const id = deployment(1, { status: 'building', started_at: Date.now() })
    const log = new DeploymentLogger(app, id)
    log.sys('Commit 1234567 "Fix the footer"')
    log.build.sys('Fetching acme/web@1234567')

    const ac = new AbortController()
    const deploySub = reader(await ws(ac.signal).deployments.log({ id }))
    const buildSub = reader(await ws(ac.signal).deployments.log({ id, kind: 'build' }))
    await Promise.all([deploySub.until(1), buildSub.until(1)])
    log.build.out('#5 [2/3] RUN npm ci')
    log.sys('Built in 12s')
    log.build.sys('Built in 12s')
    log.sys('Deployed in 20s')
    log.close()
    db.run(`UPDATE deployments SET status = 'active', finished_at = :t WHERE id = :id`, { t: Date.now(), id })
    bus.deploymentDone(id)

    const [deployItems, buildItems] = await Promise.all([deploySub.done, buildSub.done])
    const lines = (items: typeof deployItems) => items.flatMap((i) => i.lines.map((l) => [l.k, l.m]))
    expect(lines(deployItems)).toEqual([
      ['deploy', 'Commit 1234567 "Fix the footer"'],
      ['deploy', 'Built in 12s'],
      ['deploy', 'Deployed in 20s'],
    ])
    expect(lines(buildItems)).toEqual([
      ['build', 'Fetching acme/web@1234567'],
      ['build', '#5 [2/3] RUN npm ci'],
      ['build', 'Built in 12s'],
    ])
    // history first, then the live lines
    expect(deployItems[0]?.lines.map((l) => l.m)).toEqual(['Commit 1234567 "Fix the footer"'])
    expect(buildItems[0]?.lines.map((l) => l.m)).toEqual(['Fetching acme/web@1234567'])
    for (const items of [deployItems, buildItems]) expect(items.at(-1)?.done).toBe(true)
    ac.abort()
  })

  it('hides what was made secret since, in what is stored and in what comes', async () => {
    const API_KEY = { value: 'k3y-0f4pi-77', secret: false, buildArg: true }
    const spec = { ...defaultSpec(source), variables: { API_KEY } }
    const id = deployment(3, {
      status: 'building',
      started_at: Date.now(),
      spec: storeSpec(box, spec),
      env: box.seal(JSON.stringify({ API_KEY: API_KEY.value })),
    })
    const log = new DeploymentLogger(app, id)
    log.build.out('#7 curl -H k3y-0f4pi-77')
    // in an edit that is only staged, with another value
    db.run("UPDATE services SET draft = :d WHERE id = 'svc_bl_web'", {
      d: storeSpec(box, {
        ...spec,
        variables: { API_KEY: { value: 'n3w-0ne', secret: true, buildArg: true } },
      }),
    })
    const ac = new AbortController()
    const sub = reader(await ws(ac.signal).deployments.log({ id, kind: 'build' }))
    await sub.until(1)
    log.build.err('ERROR: 401 for k3y-0f4pi-77')
    await sub.until(2)
    ac.abort()
    log.close()
    db.run("UPDATE services SET draft = NULL WHERE id = 'svc_bl_web'")
    expect(sub.items.flatMap((i) => i.lines.map((l) => l.m))).toEqual([
      '#7 curl -H ••••••',
      'ERROR: 401 for ••••••',
    ])
  })

  it("streams a finished deployment's stored deploy log, and an empty build log when it has no build lines", async () => {
    const id = deployment(2, { status: 'superseded', started_at: 1, finished_at: 2 })
    mkdirSync(deploymentLogDir(app), { recursive: true })
    writeFileSync(
      deploymentLogFile(app, id),
      `${JSON.stringify({ n: 1, t: 1, s: 'sys', m: 'Deployed in 20s', k: 'deploy' })}\n`,
    )
    const deployItems = await reader(await ws().deployments.log({ id, kind: 'deploy' })).done
    const buildItems = await reader(await ws().deployments.log({ id, kind: 'build' })).done
    expect(deployItems.flatMap((i) => i.lines.map((l) => l.m))).toEqual(['Deployed in 20s'])
    expect(buildItems).toEqual([
      { lines: [], done: false },
      { lines: [], done: true },
    ])
    // what the browser names a downloaded log after: <service>-<seq>-<log>.log
    expect(await api.deployments.get({ id })).toMatchObject({
      serviceSlug: 'web',
      seq: 2,
      sourceType: 'github',
    })
  })
})
