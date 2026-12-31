import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { defaultSpec, diffSpecs, type ServiceSpec } from '@space-station/shared'
import type Docker from 'dockerode'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { dnsProvider } from '#/dns/providers.ts'
import { healthGate } from '#/engine/health.ts'
import type { DeploymentLogger } from '#/engine/logger.ts'
import { containerCreateOptions, containerFingerprint } from '#/engine/spec-to-container.ts'
import { getRepo } from '#/github/api.ts'
import { type BuildInput, buildFromGitHub } from '#/github/build.ts'
import { fetchCommit, lsRemoteHeads } from '#/github/git.ts'
import { createRedactor } from '#/security/redact.ts'
import type { RunOptions, RunResult } from '#/security/spawn.ts'

// git runs through this fake: each call answers from `git.answer`, and is recorded with whether it sent the token
const git = vi.hoisted(() => ({
  calls: [] as { args: readonly string[]; withToken: boolean; cwd?: string }[],
  answer: (_args: readonly string[], _withToken: boolean): RunResult => ({ code: 0, stdout: '', stderr: '' }),
}))
vi.mock('#/security/spawn.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#/security/spawn.ts')>()),
  run: async (_cmd: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> => {
    const withToken = !!opts.env?.GIT_CONFIG_VALUE_0?.startsWith('AUTHORIZATION:')
    git.calls.push({ args, withToken, cwd: opts.cwd })
    return git.answer(args, withToken)
  },
}))

const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// ── command health check ────────────────────────────────────────────────────────────────────────────────────────

describe('a command health check', () => {
  const base = defaultSpec({ type: 'image', image: 'postgres:17' })
  const spec = (intervalSeconds: number, healthTimeoutSeconds: number): ServiceSpec => ({
    ...base,
    deploy: {
      ...base.deploy,
      healthcheck: { type: 'command', command: ['pg_isready'], intervalSeconds },
      healthTimeoutSeconds,
    },
  })
  const options = (s: ServiceSpec) =>
    containerCreateOptions({
      instanceId: 'inst',
      projectSlug: 'shop',
      serviceSlug: 'db',
      serviceId: 'svc_1234567890',
      deploymentId: 'dep_1234567890',
      seq: 1,
      spec: s,
      env: {},
      image: 'sha256:abc',
      serverLanIp: '',
    })

  it('is probed every second while the container starts, for as long as the health gate waits', () => {
    // with no start period Docker probes first one interval (here 300 s) after the start: the gate (120 s) failed
    expect(options(spec(300, 120)).Healthcheck).toEqual({
      Test: ['CMD', 'pg_isready'],
      Interval: 300e9,
      Timeout: 30e9,
      Retries: 3,
      StartPeriod: 120e9,
      StartInterval: 1e9,
    })
  })

  it('needs a new container for a new health timeout, as the start period is part of it', () => {
    const fp = (s: ServiceSpec) => containerFingerprint(s, {}, 'img')
    expect(fp(spec(10, 300))).not.toBe(fp(spec(10, 120)))
    // other checks are the panel's own: their timeout still changes in place
    const uptime = (t: number): ServiceSpec => ({
      ...base,
      deploy: { ...base.deploy, healthTimeoutSeconds: t },
    })
    expect(fp(uptime(300))).toBe(fp(uptime(120)))
    expect(options(uptime(120)).Healthcheck).toBeUndefined()
  })

  it('has a new health timeout staged as a restart, as the container is recreated for it', () => {
    const impact = (a: ServiceSpec, b: ServiceSpec) =>
      diffSpecs(a, b).find((c) => c.label === 'Health check timeout')?.impact
    expect(impact(spec(10, 120), spec(10, 300))).toBe('restart')
    const uptime = (t: number): ServiceSpec => ({
      ...base,
      deploy: { ...base.deploy, healthTimeoutSeconds: t },
    })
    expect(impact(uptime(120), uptime(300))).toBe('live')
  })
})

// ── health gate ─────────────────────────────────────────────────────────────────────────────────────────────────

interface Target {
  Running: boolean
  Restarting: boolean
  StartedAt: string
  RestartCount?: number
  ExitCode?: number
  Health?: { Status: string; Log: { ExitCode: number; Output: string }[] }
}

/** A target container whose inspect answers come from `target`, with a busybox image that may be missing. */
class GateDocker {
  target: () => Target = () => ({ Running: true, Restarting: false, StartedAt: new Date().toISOString() })
  /** The busybox image is present locally. */
  hasBusybox = true
  /** What pulling it answers. */
  pullError: Error | null = null
  pulls = 0
  /** What creating a probe helper answers. */
  createError: Error | null = null
  /** What the app answers a probe. */
  answer = '200 OK'
  creates = 0
  modem = {
    demuxStream: (stream: PassThrough, out: PassThrough) => stream.on('data', (d: Buffer) => out.write(d)),
    followProgress: (_s: unknown, done: (err: Error | null, out: unknown[]) => void) => {
      this.hasBusybox = true
      done(null, [])
    },
  }

  getImage() {
    return {
      inspect: async () => {
        if (!this.hasBusybox) throw dockerError(404, 'No such image: busybox:1.37')
        return { Id: 'sha256:busybox', RepoDigests: [], Config: {} }
      },
    }
  }

  pull(_ref: string, _opts: object, cb: (err: Error | null, stream?: PassThrough) => void) {
    this.pulls++
    if (this.pullError) cb(this.pullError)
    else cb(null, new PassThrough())
  }

  async createContainer() {
    this.creates++
    if (this.createError) throw this.createError
    return this.getContainer('helper')
  }

  getContainer(id: string) {
    return {
      id,
      inspect: async () => {
        const s = this.target()
        return {
          RestartCount: s.RestartCount ?? 0,
          State: {
            Status: s.Restarting ? 'restarting' : s.Running ? 'running' : 'exited',
            Running: s.Running,
            Restarting: s.Restarting,
            OOMKilled: false,
            ExitCode: s.ExitCode ?? 0,
            StartedAt: s.StartedAt,
            Health: s.Health,
          },
        }
      },
      start: async () => {},
      remove: async () => {},
      exec: async () => ({
        start: async () => {
          const s = new PassThrough()
          s.end(`HTTP/1.1 ${this.answer}\r\n`)
          return s
        },
        inspect: async () => ({ ExitCode: 0 }),
      }),
    }
  }
}

function gateSetup(deploy: Partial<ServiceSpec['deploy']>, secrets: string[] = []) {
  const docker = new GateDocker()
  const base = defaultSpec({ type: 'image', image: 'app:1' })
  const spec: ServiceSpec = { ...base, deploy: { ...base.deploy, watchSeconds: 0, ...deploy } }
  const lines: string[] = []
  const log = { sys: (s: string) => lines.push(s), out: (s: string) => lines.push(s), err: () => {} }
  const app = { log: { warn() {}, info() {}, debug() {} }, instanceId: 'bhe-test' } as unknown as App
  const run = () =>
    healthGate({
      app,
      docker: docker as unknown as Docker,
      containerId: 'target',
      spec,
      probeHost: 'localhost',
      imageHasHealthcheck: false,
      redact: createRedactor(secrets),
      log: log as unknown as DeploymentLogger,
      signal: new AbortController().signal,
    })
  return { docker, lines, run }
}

describe('the HTTP health check', () => {
  const http = { type: 'http', port: 8080, path: '/health' } as const

  it('fails at once, naming the helper image, when busybox cannot be pulled', async () => {
    const { docker, lines, run } = gateSetup({ healthcheck: http, healthTimeoutSeconds: 120 })
    docker.hasBusybox = false
    docker.pullError = new Error('toomanyrequests: You have reached your pull rate limit')
    expect(await run()).toEqual({
      ok: false,
      reason:
        'Cannot get the health-check helper image busybox:1.37: toomanyrequests: You have reached your pull rate limit',
    })
    // one pull, not one every 2 s until the timeout; no helper and no probe
    expect(docker.pulls).toBe(1)
    expect(docker.creates).toBe(0)
    expect(lines.join('\n')).not.toContain('Waiting for :8080')
  })

  it('pulls a missing busybox once, then probes', async () => {
    const { docker, run } = gateSetup({ healthcheck: http, healthTimeoutSeconds: 120 })
    docker.hasBusybox = false
    expect(await run()).toEqual({ ok: true })
    expect(docker.pulls).toBe(1)
  })

  it('shows why the probe itself failed, in the log and the reason, instead of blaming the app', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, lines, run } = gateSetup({ healthcheck: http, healthTimeoutSeconds: 10 })
    docker.createError = dockerError(500, 'cannot join network namespace of container target')
    const result = run()
    await vi.advanceTimersByTimeAsync(15_000)
    const failure = 'The health probe failed: cannot join network namespace of container target'
    expect(await result).toEqual({ ok: false, reason: `Not healthy after 10s (${failure})` })
    // noted once, though tried every 2 s
    expect(lines.filter((l) => l === failure)).toHaveLength(1)
    expect(docker.creates).toBeGreaterThan(1)
  })
})

describe('a health check that fails, in a reason that goes to a phone', () => {
  /** The reason after a command check that prints this. */
  async function reason(output: string, secrets: string[] = []) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, run } = gateSetup(
      { healthcheck: { type: 'command', command: ['check'], intervalSeconds: 5 }, healthTimeoutSeconds: 10 },
      secrets,
    )
    docker.target = () => ({
      Running: true,
      Restarting: false,
      StartedAt: new Date().toISOString(),
      Health: { Status: 'starting', Log: [{ ExitCode: 1, Output: output }] },
    })
    const result = run()
    await vi.advanceTimersByTimeAsync(15_000)
    const why = (await result).reason ?? ''
    return why.replace(/^.*exited with code 1: /, '').replace(/\)$/, '')
  }

  it('has no part of a secret where the line is cut', async () => {
    const secret = 'tk_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'
    for (const before of [160, 175, 198]) {
      const said = await reason(`${'x'.repeat(before)} ${secret} no`, [secret])
      expect(said).toMatch(/^x+ •/)
      expect(said.length).toBeLessThanOrEqual(200)
    }
    // colour codes in it would hide it, and one of several lines is found only whole
    expect(await reason('key \u001b[31mtk_AbCd\u001b[1mEfGhIjK\u001b[0m\nmore', ['tk_AbCdEfGhIjK'])).toBe(
      'key ••••••',
    )
    expect(await reason('key ab12\ncd34\nef56 is not valid', ['ab12\ncd34\nef56'])).toBe(
      'key •••••• is not valid',
    )
    // progress output ends its lines so
    expect(await reason('50%\r100%')).toBe('50%')
  })

  it('has no part of the password of an address there either, which a message hides only later', async () => {
    const address = 'postgres://app:hunter2-SuperLong-0123456789@db:5432/shop'
    for (const before of [150, 170, 185]) {
      const said = await reason(`${'x'.repeat(before)} ${address} refused`)
      expect(said).not.toContain('hunter2')
    }
    // the variable is not secret: a line that fits keeps the address, for the deployment's own page
    expect(await reason(`${address}?sslmode=require refused\nmore`)).toBe(
      `${address}?sslmode=require refused`,
    )
  })

  it('names the path of an HTTP check without its query, which can hold a key', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, run } = gateSetup({
      healthcheck: { type: 'http', port: 8989, path: '/api/v3/health?apikey=k3y0f4pi' },
      healthTimeoutSeconds: 10,
    })
    docker.answer = '401 Unauthorized'
    const result = run()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await result).toEqual({
      ok: false,
      reason: 'Not healthy after 10s (GET :8989/api/v3/health answered 401)',
    })
  })
})

describe('a failing command health check in its start period', () => {
  it('says the check fails, and what it printed, though Docker still says starting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { docker, lines, run } = gateSetup({
      healthcheck: { type: 'command', command: ['pg_isready'], intervalSeconds: 300 },
      healthTimeoutSeconds: 10,
    })
    let n = 0
    docker.target = () => ({
      Running: true,
      Restarting: false,
      StartedAt: new Date().toISOString(),
      // what the check prints may change from one run to the next: the log line does not
      Health: { Status: 'starting', Log: [{ ExitCode: 2, Output: `no response after ${n++} ms\nmore` }] },
    })
    const result = run()
    await vi.advanceTimersByTimeAsync(15_000)
    const failing = 'Docker health status: starting; the last check exited with code 2'
    expect(await result).toEqual({
      ok: false,
      reason: `Not healthy after 10s (${failing}: no response after ${n - 1} ms)`,
    })
    expect(lines.filter((l) => l.startsWith('Docker health status'))).toEqual([failing])
  })
})

describe('the health gate and the on-failure retry limit', () => {
  const exited = (RestartCount: number): Target => ({
    Running: false,
    Restarting: false,
    StartedAt: new Date().toISOString(),
    RestartCount,
    ExitCode: 1,
  })
  const deploy = (maxRetries: number) =>
    ({
      healthcheck: { type: 'uptime', seconds: 5 },
      healthTimeoutSeconds: 20,
      restartPolicy: 'on-failure',
      maxRetries,
    }) as const

  it('fails at once when Docker has used up the retries', async () => {
    const { docker, run } = gateSetup(deploy(3))
    docker.target = () => exited(3)
    expect(await run()).toEqual({
      ok: false,
      reason: 'The container exited with code 1 (Docker stopped restarting it after 3 restarts)',
    })
  })

  it('waits while retries are left, or when they are unlimited', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    for (const [maxRetries, restarts] of [
      [3, 2],
      [0, 50],
    ] as const) {
      const { docker, lines, run } = gateSetup(deploy(maxRetries))
      docker.target = () => exited(restarts)
      const result = run()
      await vi.advanceTimersByTimeAsync(25_000)
      expect(await result).toEqual({
        ok: false,
        reason: 'Not healthy after 20s (The container exited with code 1; waiting for Docker to restart it)',
      })
      expect(lines).toContain('The container exited with code 1; waiting for Docker to restart it')
    }
  })
})

// ── GitHub ──────────────────────────────────────────────────────────────────────────────────────────────────────

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
/** What git prints when GitHub answers 401: to a token it rejects, and to no credentials (a private repository). */
const REJECTED: RunResult = {
  code: 128,
  stdout: '',
  stderr:
    "remote: Invalid username or token. Password authentication is not supported for Git operations.\nfatal: Authentication failed for 'https://github.com/octo/repo.git/'\n",
}
const NO_CREDENTIALS: RunResult = {
  code: 128,
  stdout: '',
  stderr: "fatal: could not read Username for 'https://github.com': terminal prompts disabled\n",
}
const SHA = 'a'.repeat(40)
const TOKEN = 'github_pat_expired0123456789'

describe('git with a stored token GitHub rejects (expired or revoked)', () => {
  beforeEach(() => {
    git.calls.length = 0
  })

  it('still lists the branches of a public repository, without the token', async () => {
    git.answer = (_args, withToken) => (withToken ? REJECTED : ok(`${SHA}\trefs/heads/main\n`))
    expect(await lsRemoteHeads('octo/repo', TOKEN)).toEqual([{ name: 'main', sha: SHA }])
    expect(git.calls.map((c) => c.withToken)).toEqual([true, false])
  })

  it('still fetches a commit of a public repository, without the token, and says so', async () => {
    git.answer = (args, withToken) => (args.includes('fetch') && withToken ? REJECTED : ok())
    const lines: string[] = []
    await fetchCommit({
      repo: 'octo/repo',
      sha: SHA,
      dir: '/nonexistent',
      token: TOKEN,
      onLine: (l) => lines.push(l),
    })
    const fetches = git.calls.filter((c) => c.args.includes('fetch'))
    expect(fetches.map((c) => c.withToken)).toEqual([true, false])
    expect(lines).toContain(
      'GitHub rejected the stored token (it may be expired or revoked); trying without it',
    )
    expect(git.calls.at(-1)?.args).toContain('checkout')
  })

  it('blames the token, not a missing one, for a private repository', async () => {
    git.answer = (args, withToken) =>
      args.includes('fetch') || args.includes('ls-remote') ? (withToken ? REJECTED : NO_CREDENTIALS) : ok()
    const rejected =
      'GitHub rejected the stored token (it may be expired or revoked). Replace it in Settings with one that can read this repository.'
    await expect(lsRemoteHeads('octo/private', TOKEN)).rejects.toThrow(`Listing branches failed: ${rejected}`)
    await expect(
      fetchCommit({ repo: 'octo/private', sha: SHA, dir: '/nonexistent', token: TOKEN, onLine: () => {} }),
    ).rejects.toThrow(`Fetching aaaaaaa failed: ${rejected}`)
  })

  it('without a token, still asks for one for a private repository', async () => {
    git.answer = () => NO_CREDENTIALS
    await expect(lsRemoteHeads('octo/private', null)).rejects.toThrow(
      'Listing branches failed: GitHub refused access. For a private repository, connect a token with access to it in Settings.',
    )
    // nothing to try without
    expect(git.calls).toHaveLength(1)
  })
})

describe('git without the API', () => {
  beforeEach(() => {
    git.calls.length = 0
  })
  const COMMIT = 'b'.repeat(40)
  const TAG_OBJECT = 'c'.repeat(40)

  it('lists branches only, and with `tags` the tags after them, each with its commit', async () => {
    git.answer = () =>
      ok(
        [
          `${SHA}\trefs/heads/main`,
          `${COMMIT}\trefs/tags/light`,
          `${TAG_OBJECT}\trefs/tags/main`,
          `${TAG_OBJECT}\trefs/tags/v4`,
          // an annotated tag's commit
          `${COMMIT}\trefs/tags/v4^{}`,
          '',
        ].join('\n'),
      )
    expect(await lsRemoteHeads('octo/repo', null)).toEqual([{ name: 'main', sha: SHA }])
    expect(git.calls[0]?.args).toEqual(['ls-remote', '--heads', '--', 'https://github.com/octo/repo.git'])
    const refs = await lsRemoteHeads('octo/repo', null, undefined, { tags: true })
    expect(git.calls[1]?.args).toEqual([
      'ls-remote',
      '--heads',
      '--tags',
      '--',
      'https://github.com/octo/repo.git',
    ])
    expect(refs).toContainEqual({ name: 'light', sha: COMMIT })
    expect(refs).toContainEqual({ name: 'v4', sha: COMMIT })
    expect(refs.filter((r) => r.name === 'v4')).toHaveLength(1)
    // a branch comes before a tag of its name
    expect(refs.find((r) => r.name === 'main')?.sha).toBe(SHA)
  })

  it('says that git ran out of time', async () => {
    git.answer = (args) =>
      args.includes('fetch') || args.includes('ls-remote')
        ? { code: 128, stdout: '', stderr: '', timedOut: true }
        : ok()
    await expect(lsRemoteHeads('octo/repo', null)).rejects.toThrow(
      'Listing branches failed: git did not finish within 30 seconds',
    )
    await expect(
      fetchCommit({ repo: 'octo/repo', sha: SHA, dir: '/nonexistent', token: null, onLine: () => {} }),
    ).rejects.toThrow('Fetching aaaaaaa failed: git did not finish within 10 minutes')
  })

  it('asks for no progress, and gives the reason of a failed fetch without what progress there was', async () => {
    const progress = Array.from({ length: 45 }, (_, i) => `Receiving objects: ${i}% (${i}/100)\r`).join('')
    git.answer = (args) =>
      args.includes('fetch')
        ? {
            code: 128,
            stdout: '',
            stderr: `${progress}error: RPC failed; curl 92\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output\n`,
          }
        : ok()
    await expect(
      fetchCommit({ repo: 'octo/repo', sha: SHA, dir: '/nonexistent', token: null, onLine: () => {} }),
    ).rejects.toThrow(
      /^Fetching aaaaaaa failed: error: RPC failed; curl 92 fatal: early EOF fatal: fetch-pack: invalid index-pack output$/,
    )
    expect(git.calls.find((c) => c.args.includes('fetch'))?.args).not.toContain('--progress')
  })
})

describe('a build that runs into its time limit', () => {
  it('says so, and removes its checkout', async () => {
    git.calls.length = 0
    git.answer = (args) => {
      const cwd = git.calls.at(-1)?.cwd
      if (args.includes('checkout') && cwd) writeFileSync(join(cwd, 'Dockerfile'), '')
      return args[0] === 'buildx'
        ? { code: 1, stdout: '', stderr: 'ERROR: failed to build: context canceled\n', timedOut: true }
        : ok()
    }
    const input = {
      app: {
        cfg: {},
        instanceId: 'bhe-limit',
        docker: { get: () => ({ docker: { listImages: async () => [] } }) },
      },
      projectSlug: 'shop',
      serviceSlug: 'web',
      serviceId: 'svc_1234567890',
      seq: 1,
      source: {
        type: 'github',
        repo: 'octo/repo',
        branch: 'main',
        commit: null,
        rootDir: '',
        dockerfile: 'Dockerfile',
        target: '',
      },
      sha: SHA,
      variables: {},
      env: {},
      token: null,
      log: { sys() {}, out() {}, err() {} },
      signal: new AbortController().signal,
    } as unknown as BuildInput
    await expect(buildFromGitHub(input)).rejects.toThrow(
      'The build was stopped after 60 minutes, the longest a build may take',
    )
    const dir = git.calls.find((c) => c.args.includes('checkout'))?.cwd ?? ''
    expect(dir).toContain('space-station-build-bhe-limit-')
    expect(existsSync(dir)).toBe(false)
  })
})

describe("GitHub's rate limit", () => {
  const limited = (resetInSeconds: number) =>
    vi.stubGlobal('fetch', async () =>
      Response.json(
        { message: 'API rate limit exceeded' },
        {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + resetInSeconds),
          },
        },
      ),
    )

  it('says how long it lasts, not a clock time in the server time zone', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-08T13:50:00Z') })
    limited(40 * 60)
    await expect(getRepo('octo/repo', null)).rejects.toThrow(
      "GitHub's rate limit is used up for about 40 more minutes. Connect a token in Settings for a higher limit.",
    )
    limited(20)
    await expect(getRepo('octo/repo', 'tok')).rejects.toThrow(
      "GitHub's rate limit is used up for about 1 more minute.",
    )
  })
})

// ── Cloudflare ──────────────────────────────────────────────────────────────────────────────────────────────────

describe('the Cloudflare key test', () => {
  const json = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status })
  const INVALID = { success: false, errors: [{ code: 1000, message: 'Invalid API Token' }] }
  let calls: string[]

  /** `verify`: what /user/tokens/verify answers; `zones`: whether the token can list zones and write records. */
  const cloudflare = (verify: Response, zones: boolean) =>
    vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input))
      const method = init.method ?? 'GET'
      calls.push(`${method} ${url.pathname}`)
      if (url.pathname === '/client/v4/user/tokens/verify') return verify
      if (!zones) return json(401, INVALID)
      if (url.pathname === '/client/v4/zones')
        return json(200, {
          success: true,
          result: [{ id: 'zone0', name: 'example.com', account: { id: 'acct' } }],
          result_info: { total_count: 1, total_pages: 1 },
        })
      return json(200, { success: true, result: { id: 'rec1' } })
    })

  beforeEach(() => {
    calls = []
  })

  it('accepts an account API token, which the user verify endpoint calls invalid, when it can write records', async () => {
    cloudflare(json(401, INVALID), true)
    expect(await dnsProvider('cloudflare').test(`cfat_${'x'.repeat(40)}`)).toEqual({
      ok: true,
      message: 'Token works; 1 zone visible, records writable in example.com',
    })
    expect(calls).toEqual([
      'GET /client/v4/user/tokens/verify',
      'GET /client/v4/zones',
      'POST /client/v4/zones/zone0/dns_records',
      'DELETE /client/v4/zones/zone0/dns_records/rec1',
    ])
  })

  it("refuses a token that cannot list zones either, in Cloudflare's words", async () => {
    cloudflare(json(401, INVALID), false)
    expect(await dnsProvider('cloudflare').test('not-a-real-token')).toEqual({
      ok: false,
      message: 'Invalid API Token',
    })
  })

  it('names the missing permission of an active token that cannot read zones', async () => {
    cloudflare(json(200, { success: true, result: { status: 'active' } }), false)
    expect(await dnsProvider('cloudflare').test('user-token-without-zone-read')).toEqual({
      ok: false,
      message: 'The token is active but cannot read zones (add Zone → Zone → Read)',
    })
  })

  it('says a disabled user token is disabled', async () => {
    cloudflare(json(200, { success: true, result: { status: 'disabled' }, errors: [] }), false)
    expect(await dnsProvider('cloudflare').test('disabled-user-token')).toEqual({
      ok: false,
      message: 'The token is disabled',
    })
  })
})
