import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type Mount, type ServiceSpec, type Variables } from '@space-station/shared'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { Bus } from '#/bus.ts'
import {
  type DeploymentRow,
  deploymentEnv,
  deploymentSettings,
  deploymentSpec,
  getProject,
} from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { ContainerStates } from '#/docker/state.ts'
import { stagedSummary } from '#/engine/apply.ts'
import { Engine } from '#/engine/engine.ts'
import { readDeploymentLog } from '#/engine/logger.ts'
import { containerFingerprint } from '#/engine/spec-to-container.ts'
import { REDACTED } from '#/security/redact.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// Secrets in what a deployment records (its log, its error, each step's reason), the commit a GitHub build gets as
// SPACE_STATION_GIT_SHA (in its mounts too), which commit an apply builds, the build's work dir, and what a shutdown cancels. GitHub
// builds run against a fake `git` and `docker` on PATH: git checks out an empty Dockerfile, and docker prints the
// build values it was given, as a careless RUN step would (a secret's from the variable its `--secret id=…,env=…`
// names). The GitHub API is unreachable, as when it is rate limited.

const HEAD = 'abcdef0123456789abcdef0123456789abcdef01'
const PINNED = '1111111111111111111111111111111111111111'

const NPM_TOKEN = 'build-secret-value-123'
const REDIS_PASSWORD = 's3cret-pass-123'
const SHARED_PASSWORD = 'sh4red-pass-456'
const RUNTIME_TOKEN = 'tok_live_9f8e7d6c5b4a'

const bin = mkdtempSync(join(tmpdir(), 'panel-ebs-bin-'))
const failMarker = join(bin, 'fail')
/** While it exists, a build runs until it is cancelled (after creating `started`). */
const slowMarker = join(bin, 'slow')
const startedMarker = join(bin, 'started')
const path = process.env.PATH

beforeAll(() => {
  const script = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  script(
    'git',
    `case "$*" in
  *ls-remote*) printf '%s\\trefs/heads/main\\n' ${HEAD} ;;
  *"log -1"*) printf 'Fix the thing\\000Ada\\n' ;;
  *) : > Dockerfile ;;
esac`,
  )
  script(
    'docker',
    `for a in "$@"; do
  case "$a" in
    id=NPM_TOKEN,env=*) npm_token=$(printenv "\${a#*env=}") ;;
    id=REDIS_URL,env=*) redis_url=$(printenv "\${a#*env=}") ;;
    id=PATH,env=*) echo "#5 0.100 path=$(printenv "\${a#*env=}")" ;;
  esac
done
echo "#5 [2/2] RUN ./build.sh"
echo "#5 0.101 token=$npm_token"
echo "#5 0.102 redis=$redis_url"
echo "#5 0.103 db=$DATABASE_URL"
echo "#5 0.104 release=$RELEASE"
if [ -e "${slowMarker}" ]; then
  : > "${startedMarker}"
  exec sleep 30
fi
if [ -e "${failMarker}" ]; then
  echo "#5 0.105 + curl -H 'Authorization: Bearer $npm_token' $redis_url" >&2
  echo "#5 0.106 $DATABASE_URL: connection refused" >&2
  echo "------" >&2
  echo "failed to build" >&2
  exit 1
fi`,
  )
  process.env.PATH = `${bin}:${path}`
  // the GitHub API is out of reach: commits come from git itself
  vi.stubGlobal('fetch', async () => {
    throw new Error('rate limited')
  })
})

afterAll(() => {
  process.env.PATH = path
  vi.unstubAllGlobals()
  rmSync(bin, { recursive: true, force: true })
})

type Labels = Record<string, string>
interface Box {
  id: string
  name: string
  labels: Labels
  env: string[]
  /** Its host folder mounts, as `folder:path`. */
  mounts: string[]
  running: boolean
}

const dockerError = (statusCode: number, message: string) =>
  Object.assign(new Error(`(HTTP code ${statusCode}) ${message}`), { statusCode, json: { message } })

/** Just enough of dockerode for deploys of an image or a built image. */
class FakeDocker {
  readonly containers = new Map<string, Box>()
  readonly networks = new Map<string, Labels>()
  readonly modem = {}
  /** Fails a container create with this error. */
  createError: Error | null = null
  #seq = 0

  getContainer(ref: string) {
    const get = () => {
      const c = this.containers.get(ref) ?? [...this.containers.values()].find((x) => x.name === ref)
      if (!c) throw dockerError(404, 'no such container')
      return c
    }
    return {
      id: ref,
      inspect: async () => {
        const c = get()
        return {
          Id: c.id,
          Name: `/${c.name}`,
          RestartCount: 0,
          Config: { Labels: c.labels, Env: c.env },
          State: {
            Status: c.running ? 'running' : 'exited',
            Running: c.running,
            Restarting: false,
            ExitCode: 0,
            OOMKilled: false,
            Error: '',
            StartedAt: new Date().toISOString(),
            FinishedAt: '0001-01-01T00:00:00Z',
          },
          NetworkSettings: { Networks: {} },
        }
      },
      update: async () => {
        get()
      },
      stop: async () => {
        const c = get()
        if (!c.running) throw dockerError(304, 'not modified')
        c.running = false
      },
      start: async () => {
        const c = get()
        if (c.running) throw dockerError(304, 'not modified')
        c.running = true
      },
    }
  }

  async createContainer(o: {
    name: string
    Labels: Labels
    Env: string[]
    HostConfig?: { Mounts?: { Source: string; Target: string }[] }
  }) {
    if (this.createError) throw this.createError
    const c: Box = {
      id: `cid${++this.#seq}`,
      name: o.name,
      labels: o.Labels,
      env: o.Env,
      mounts: (o.HostConfig?.Mounts ?? []).map((m) => `${m.Source}:${m.Target}`),
      running: false,
    }
    this.containers.set(c.id, c)
    return this.getContainer(c.id)
  }

  getImage(ref: string) {
    return {
      inspect: async () => ({
        Id: ref.startsWith('sha256:') ? ref : `sha256:${ref}`,
        RepoDigests: [],
        Config: {},
      }),
      tag: async () => {},
    }
  }

  pull(_ref: string, _o: unknown, cb: (err: Error | null) => void) {
    cb(new Error('offline'))
  }

  getNetwork(name: string) {
    return {
      inspect: async () => {
        const labels = this.networks.get(name)
        if (!labels) throw dockerError(404, 'no such network')
        return { Name: name, Labels: labels }
      },
      connect: async () => {},
      disconnect: async () => {},
    }
  }

  async createNetwork(o: { Name: string; Labels: Labels }) {
    this.networks.set(o.Name, o.Labels)
  }

  async listContainers() {
    return []
  }

  async listImages() {
    return []
  }
}

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => quiet }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
  for (const f of [failMarker, slowMarker, startedMarker]) rmSync(f, { force: true })
})

const SERVICE = 'svc_0000000001'

function setup(shared: Variables = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'panel-ebs-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
  const db = new Db(join(dir, 'space-station.db'))
  cleanup.push(() => db.close())
  const docker = new FakeDocker()
  const holder = new DockerHolder()
  holder.conn = { docker } as never
  holder.error = null
  const settings = new Settings(db)
  const box = new SecretBox(randomBytes(32))
  const app = {
    cfg: { dataDir: dir },
    log: quiet,
    db,
    box,
    bus: new Bus(),
    settings,
    docker: holder,
    instanceId: settings.get('instanceId'),
  } as unknown as App
  const states = new ContainerStates(app)
  cleanup.push(() => states.stop())
  const engine = new Engine(app, states)
  engine.routesChanged = async () => ({ live: true })
  const t = Date.now()
  db.run(
    `INSERT INTO projects (id, slug, name, shared_vars, created_at, updated_at)
     VALUES ('prj_shop', 'shop', 'Shop', :v, :t, :t)`,
    { v: storeVars(box, shared), t },
  )
  /** Applies `spec` (the first time, creates the service). */
  const apply = (spec: ServiceSpec) =>
    db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, next_seq, created_at, updated_at)
       VALUES (:id, 'prj_shop', 'web', 'Web', :spec, 1, :t, :t)
       ON CONFLICT (id) DO UPDATE SET spec = :spec`,
      { id: SERVICE, spec: storeSpec(box, spec), t },
    )
  const row = (id: string) =>
    db.get<DeploymentRow>('SELECT * FROM deployments WHERE id = :id', { id }) as DeploymentRow
  /** Applies `spec` and deploys it; resolves with the finished row. */
  const deploy = async (spec: ServiceSpec) => {
    apply(spec)
    const id = engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
    await engine.whenDone(id)
    return row(id)
  }
  const steps = (id: string) =>
    db.all<{ step: string; status: string; detail: string | null }>(
      'SELECT step, status, detail FROM deployment_steps WHERE deployment_id = :d ORDER BY id',
      { d: id },
    )
  const log = (id: string) =>
    readDeploymentLog(app, id)
      .map((l) => l.m)
      .join('\n')
  return { app, docker, engine, apply, row, deploy, steps, log }
}

const v = (value: string, opts: { secret?: boolean; buildArg?: boolean } = {}) => ({
  value,
  secret: !!opts.secret,
  buildArg: !!opts.buildArg,
})

/** Short timeouts and a health check that passes at once. */
function spec(source: ServiceSpec['source'], variables: Variables = {}): ServiceSpec {
  const s = defaultSpec(source)
  return {
    ...s,
    variables,
    deploy: {
      ...s.deploy,
      healthcheck: { type: 'uptime', seconds: 0 },
      watchSeconds: 0,
      stopTimeoutSeconds: 1,
    },
  }
}

const github = (commit: string | null = null): ServiceSpec['source'] => ({
  type: 'github',
  repo: 'owner/app',
  branch: 'main',
  commit,
  rootDir: '',
  dockerfile: 'Dockerfile',
  target: '',
})

/** Build values printed by the fake docker: secrets (one embeds a reference), a shared secret, the commit. */
const buildVariables: Variables = {
  NPM_TOKEN: v(NPM_TOKEN, { secret: true, buildArg: true }),
  REDIS_URL: v(`redis://:${REDIS_PASSWORD}@\${{SPACE_STATION_PRIVATE_DOMAIN}}:6379/0`, {
    secret: true,
    buildArg: true,
  }),
  DATABASE_URL: v('${{shared.DB_URL}}', { buildArg: true }),
  RELEASE: v('${{SPACE_STATION_GIT_SHA}}', { buildArg: true }),
}
const sharedSecrets: Variables = {
  DB_URL: v(`postgres://app:${SHARED_PASSWORD}@\${{web.SPACE_STATION_PRIVATE_DOMAIN}}:5432/app`, {
    secret: true,
  }),
}
const leaked = (text: string) =>
  [NPM_TOKEN, REDIS_PASSWORD, SHARED_PASSWORD, RUNTIME_TOKEN].filter((s) => text.includes(s))

describe('a failed step', () => {
  it('stores its reason redacted, cut after redaction', async () => {
    const s = setup()
    // the daemon echoes a value back (as an env validation error might), where the 2000-character cut falls
    s.docker.createError = dockerError(400, `${'x'.repeat(1983)} TOKEN=${RUNTIME_TOKEN}`)
    const d = await s.deploy(
      spec({ type: 'image', image: 'nginx:alpine' }, { TOKEN: v(RUNTIME_TOKEN, { secret: true }) }),
    )
    expect(d.status).toBe('failed')
    const create = s.steps(d.id).find((x) => x.step === 'create')
    expect(create?.status).toBe('failed')
    expect(create?.detail).toContain(`TOKEN=${REDACTED}`)
    // not even the start of it, where the cut falls
    expect(create?.detail).not.toContain('tok_')
    expect(d.error).toContain(REDACTED)
    expect(leaked(`${d.error}\n${s.log(d.id)}`)).toEqual([])
  })

  it('is redacted again when the API returns it, with the secrets of today', async () => {
    const s = setup()
    const d = await s.deploy(
      spec({ type: 'image', image: 'nginx:alpine' }, { TOKEN: v(RUNTIME_TOKEN, { secret: true }) }),
    )
    s.app.db.run(
      `INSERT INTO deployment_steps (deployment_id, step, status, detail, started_at, finished_at)
       VALUES (:d, 'source', 'failed', :e, 1, 2)`,
      { d: d.id, e: `Pull failed: Bearer ${RUNTIME_TOKEN}` },
    )
    const api = appRouter.createCaller({
      app: s.app,
      user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
      token: 't',
      ip: '127.0.0.1',
      userAgent: 'test',
      secure: false,
      reply: {} as never,
    })
    const got = await api.deployments.get({ id: d.id })
    expect(got.steps.map((x) => x.detail)).toContain(`Pull failed: Bearer ${REDACTED}`)
  })
})

describe('a GitHub build', () => {
  it('masks build secrets as resolved (embedded references, shared ones) in the log', async () => {
    const s = setup(sharedSecrets)
    const d = await s.deploy(spec(github(), buildVariables))
    expect(d.status, d.error ?? '').toBe('active')
    const log = s.log(d.id)
    expect(log).toContain(`token=${REDACTED}`)
    expect(log).toContain(`redis=${REDACTED}`)
    expect(log).toContain(`db=${REDACTED}`)
    expect(leaked(log)).toEqual([])
  })

  it('masks them in the error and in every step of a build that fails', async () => {
    const s = setup(sharedSecrets)
    writeFileSync(failMarker, '')
    const d = await s.deploy(spec(github(), buildVariables))
    expect(d.status).toBe('failed')
    // the end of the build's output is the reason, here with every secret in it
    expect(d.error).toContain(`Bearer ${REDACTED}`)
    const steps = s.steps(d.id)
    expect(steps.find((x) => x.step === 'source')?.detail).toContain(`Bearer ${REDACTED}`)
    expect(leaked([d.error, s.log(d.id), ...steps.map((x) => x.detail)].join('\n'))).toEqual([])
  })

  it('takes a secret of any name, and refuses a build argument that would change the docker command', async () => {
    const s = setup()
    // as a secret it reaches the command under another name, and never replaces a build argument
    const secret = await s.deploy(
      spec(github(), {
        PATH: v('/secret/bin/dir', { secret: true, buildArg: true }),
        SPACE_STATION_SECRET_0: v('an argument', { buildArg: true }),
      }),
    )
    expect(secret.status, secret.error ?? '').toBe('active')
    expect(s.log(secret.id)).toContain(`path=${REDACTED}`)

    const refused = await s.deploy(spec(github(), { PATH: v('/app/bin', { buildArg: true }) }))
    expect(refused.status).toBe('failed')
    expect(refused.error).toBe(
      'PATH cannot be available at build time: the docker command that builds the image uses that name itself. Give the build another name for it.',
    )
    // not at build time, it is the container's own business
    const runtime = await s.deploy(spec(github(), { PATH: v('/app/bin') }))
    expect(runtime.status, runtime.error ?? '').toBe('active')
  }, 30_000)

  it('gets the commit it builds as SPACE_STATION_GIT_SHA, in build values and in the container', async () => {
    const s = setup(sharedSecrets)
    const d = await s.deploy(spec(github(), buildVariables))
    expect(d.status, d.error ?? '').toBe('active')
    expect(d.git_sha).toBe(HEAD)
    expect(s.log(d.id)).toContain(`release=${HEAD}`)
    const env = s.docker.containers.get(d.container_id ?? '')?.env
    expect(env).toEqual(expect.arrayContaining([`SPACE_STATION_GIT_SHA=${HEAD}`, `RELEASE=${HEAD}`]))
    expect(deploymentEnv(s.app, d)).toMatchObject({ SPACE_STATION_GIT_SHA: HEAD, RELEASE: HEAD })
    // the API was out of reach: the message comes from the checkout
    expect(d).toMatchObject({ git_message: 'Fix the thing', git_author: 'Ada' })
  })

  describe('with the commit in a mount', () => {
    const folder = (source: string, target: string): Mount => ({
      type: 'bind',
      source,
      target,
      readOnly: false,
    })
    const mounted = (source: ServiceSpec['source'], ...mounts: Mount[]) => ({
      ...spec(source, buildVariables),
      mounts,
    })
    const cache = folder('/srv/${{SPACE_STATION_GIT_SHA}}/in', '/cache/${{RELEASE}}')
    const project = (app: App) => {
      const p = getProject(app, 'prj_shop')
      if (!p) throw new Error('no project')
      return p
    }

    it('mounts the path of the commit it builds, also through a variable, and leaves nothing to redeploy', async () => {
      const s = setup(sharedSecrets)
      const plain = folder('/srv/plain', '/plain')
      const d = await s.deploy(mounted(github(), cache, plain))
      expect(d.status, d.error ?? '').toBe('active')
      const resolved = [folder(`/srv/${HEAD}/in`, `/cache/${HEAD}`), plain]
      expect(JSON.parse(d.mounts ?? '')).toEqual(resolved)
      expect(s.docker.containers.get(d.container_id ?? '')?.mounts).toEqual([
        `/srv/${HEAD}/in:/cache/${HEAD}`,
        '/srv/plain:/plain',
      ])
      expect(deploymentSpec(s.app, d).mounts).toEqual(resolved)
      // the settings keep what was written
      expect(deploymentSettings(s.app, d).mounts).toEqual([cache, plain])
      expect((await stagedSummary(s.app, project(s.app))).items).toEqual([])
    })

    it('needs no new container for an apply of the same commit that changes only what applies live', async () => {
      const s = setup(sharedSecrets)
      const first = await s.deploy(mounted(github(), cache))
      const next = mounted(github(), cache)
      const kept = await s.deploy({ ...next, resources: { ...next.resources, memoryMb: 512 } })
      expect(kept.status, kept.error ?? '').toBe('active')
      expect(kept.mounts).toBe(first.mounts)
      // what the engine compares to apply it live; the fake docker gives every build an image of its own
      const fingerprint = (d: DeploymentRow) =>
        containerFingerprint(deploymentSpec(s.app, d), deploymentEnv(s.app, d), 'sha256:same')
      expect(fingerprint(kept)).toBe(fingerprint(first))
    })

    it('mounts the path of a pinned commit', async () => {
      const s = setup(sharedSecrets)
      const d = await s.deploy(mounted(github(PINNED), cache))
      expect(d.status, d.error ?? '').toBe('active')
      expect(s.docker.containers.get(d.container_id ?? '')?.mounts).toEqual([
        `/srv/${PINNED}/in:/cache/${PINNED}`,
      ])
    })

    it('stores the mounts without a commit when it ends before one is picked, as its env', async () => {
      const s = setup(sharedSecrets)
      const d = await s.deploy(mounted({ ...github(), branch: 'gone' } as ServiceSpec['source'], cache))
      expect(d.status).toBe('failed')
      expect(d.error).toContain('no branch or tag gone')
      expect(JSON.parse(d.mounts ?? '')).toEqual([folder('/srv//in', '/cache/')])
      expect(deploymentEnv(s.app, d)).not.toHaveProperty('SPACE_STATION_GIT_SHA')
    })

    it('says that a volume name does not fit, without the stand-in for the commit', async () => {
      const s = setup(sharedSecrets)
      const d = await s.deploy(
        mounted(github(), {
          type: 'volume',
          volume: 'c-${{SPACE_STATION_GIT_SHA}}',
          target: '/c',
          readOnly: false,
        }),
      )
      expect(d.status).toBe('failed')
      expect(d.error).toContain('resolves to "c-<commit>", which is not a volume name')
      expect(`${d.error}${d.mounts}${s.log(d.id)}`).not.toContain('space-station-git-sha')
    })
  })

  it('gets a pinned commit as SPACE_STATION_GIT_SHA', async () => {
    const s = setup(sharedSecrets)
    const d = await s.deploy(spec(github(PINNED), buildVariables))
    expect(d.status, d.error ?? '').toBe('active')
    expect(deploymentEnv(s.app, d)).toMatchObject({ SPACE_STATION_GIT_SHA: PINNED, RELEASE: PINNED })
  })

  it('leaves nothing to redeploy once deployed: a reference to SPACE_STATION_GIT_SHA resolves to the running commit', async () => {
    const s = setup(sharedSecrets)
    const d = await s.deploy(spec(github(), buildVariables))
    expect(d.status, d.error ?? '').toBe('active')
    const project = getProject(s.app, 'prj_shop')
    if (!project) throw new Error('no project')
    expect((await stagedSummary(s.app, project)).items).toEqual([])
  })

  it('builds the branch head on the apply that unpins the commit, and keeps it on a settings-only apply', async () => {
    const s = setup(sharedSecrets)
    const pinned = await s.deploy(spec(github(PINNED), buildVariables))
    expect(pinned.git_sha).toBe(PINNED)
    const unpinned = await s.deploy(spec(github(), buildVariables))
    expect(unpinned.status, unpinned.error ?? '').toBe('active')
    expect(unpinned.git_sha).toBe(HEAD)
    expect(s.log(unpinned.id)).not.toContain('Keeping commit')

    const next = spec(github(), buildVariables)
    const kept = await s.deploy({ ...next, resources: { ...next.resources, memoryMb: 512 } })
    expect(kept.status, kept.error ?? '').toBe('active')
    expect(kept.git_sha).toBe(HEAD)
    expect(s.log(kept.id)).toContain(`Keeping commit ${HEAD.slice(0, 7)}`)
    expect(deploymentEnv(s.app, kept)).toMatchObject({ SPACE_STATION_GIT_SHA: HEAD })
    // each start-first cutover drains the previous container for a few seconds
  }, 30_000)

  it('removes the work dirs an interrupted build of the same install left, and no other', async () => {
    const s = setup(sharedSecrets)
    const stale = join(tmpdir(), `space-station-build-${s.app.instanceId}-stale`)
    const other = join(tmpdir(), 'space-station-build-0123456789ab-other')
    mkdirSync(stale, { recursive: true })
    mkdirSync(other, { recursive: true })
    // both go, also when the sweep did not run
    for (const dir of [stale, other]) cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const d = await s.deploy(spec(github(), buildVariables))
    expect(d.status, d.error ?? '').toBe('active')
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(other)).toBe(true)
  })
})

describe('shutting down', () => {
  it('cancels a running build, whose work dir goes, and leaves queued deployments for the next start', async () => {
    const s = setup(sharedSecrets)
    s.apply(spec(github(), buildVariables))
    writeFileSync(slowMarker, '')
    const running = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
    const queued = s.engine.enqueue(SERVICE, { trigger: 'apply', actor: 'test' })
    await vi.waitFor(() => expect(existsSync(startedMarker)).toBe(true), { timeout: 10_000 })
    await s.engine.cancelAll(5_000)
    expect(s.row(running)).toMatchObject({ status: 'cancelled', error: 'Space station is shutting down' })
    expect(s.log(running)).toContain('Deployment cancelled: Space station is shutting down')
    const left = readdirSync(tmpdir()).filter((n) => n.startsWith(`space-station-build-${s.app.instanceId}-`))
    expect(left).toEqual([])
    await s.engine.whenDone(queued)
    expect(s.row(queued).status).toBe('queued')
  })
})
