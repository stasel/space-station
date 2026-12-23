import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultSpec,
  ENV_KEY_RE,
  githubSourceSchema,
  type ServiceSpec,
  type Source,
  type Variables,
} from '@space-station/shared'
import type { FastifyBaseLogger } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import type { App } from '#/app.ts'
import { volumeName } from '#/core/naming.ts'
import { getProject } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { exportCompose } from '#/engine/compose.ts'
import { containerCreateOptions } from '#/engine/spec-to-container.ts'
import { SecretBox } from '#/security/secretbox.ts'

interface ComposeService {
  image?: string
  command?: string[]
  entrypoint?: string[]
  volumes?: { type: string; source: string; target: string }[]
  labels?: Record<string, string>
  extra_hosts?: string[]
  depends_on?: string[]
  hostname?: string
  profiles?: string[]
  environment?: Record<string, string>
  build?: {
    context: string
    args?: Record<string, string>
    secrets?: { source: string; target: string }[]
  }
  networks?: Record<string, { aliases?: string[] }>
  group_add?: string[]
  mem_reservation?: string
  deploy?: { resources: { reservations: { memory?: string; devices: Record<string, unknown>[] } } }
  mem_limit?: string
  memswap_limit?: string | number
  healthcheck?: {
    test: string[]
    interval: string
    timeout: string
    retries: number
    start_period: string
    start_interval: string
  }
}

interface ComposeDoc {
  name: string
  services: Record<string, ComposeService>
  networks?: Record<string, { name: string; external?: boolean }>
  volumes?: Record<string, { name: string; external?: boolean }>
  secrets?: Record<string, { environment: string }>
}

let dir = ''
let db: Db
let box: SecretBox
let app: App
let seq = 0
const newId = (prefix: string) => `${prefix}_${String(++seq).padStart(10, '0')}`
const quiet = { info() {}, warn() {}, error() {} } as unknown as FastifyBaseLogger

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'space-station-compose-export-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet)
  db = new Db(file)
  box = new SecretBox(randomBytes(32))
  app = { db, box, settings: new Settings(db) } as unknown as App
})

afterAll(() => {
  db?.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

/** `sharedDraft`: staged shared variables (null: none). */
function addProject(slug: string, shared: Variables = {}, sharedDraft: Variables | null = null): string {
  const id = newId('prj')
  db.run(
    `INSERT INTO projects (id, slug, name, shared_vars, shared_vars_draft, created_at, updated_at)
     VALUES (:id, :slug, :name, :shared, :draft, 0, 0)`,
    {
      id,
      slug,
      name: slug.toUpperCase(),
      shared: storeVars(box, shared),
      draft: sharedDraft ? storeVars(box, sharedDraft) : null,
    },
  )
  return id
}

const vars = (
  v: Record<string, string | { value: string; secret?: boolean; buildArg?: boolean }>,
): Variables =>
  Object.fromEntries(
    Object.entries(v).map(([k, x]) => [
      k,
      typeof x === 'string'
        ? { value: x, secret: false, buildArg: false }
        : { value: x.value, secret: !!x.secret, buildArg: !!x.buildArg },
    ]),
  )

const specOf = (source: Source, variables: Variables = {}, over: Partial<ServiceSpec> = {}): ServiceSpec => ({
  ...defaultSpec(source),
  variables,
  ...over,
})

/**
 * A service as the engine leaves it. `deployed` runs as deployment #1 with `env` (null: it never ran);
 * `current` are the settings applied since (default: the deployed ones); `draft` the staged ones. `imageRef` and
 * `mounts`: what the references in the image name and the mounts resolved to when it was deployed.
 */
function addService(
  projectId: string,
  slug: string,
  o: {
    deployed: ServiceSpec | null
    env?: Record<string, string>
    current?: ServiceSpec
    draft?: ServiceSpec
    stopped?: boolean
    repoDigest?: string | null
    gitSha?: string | null
    imageRef?: string
    mounts?: ServiceSpec['mounts']
  },
): void {
  const id = newId('svc')
  const dep = o.deployed ? newId('dep') : null
  const current = o.current ?? o.deployed
  db.run(
    `INSERT INTO services (id, project_id, slug, name, desired_state, spec, draft, active_deployment_id, next_seq,
       created_at, updated_at)
     VALUES (:id, :p, :slug, :slug, :state, :spec, :draft, :dep, 3, :t, :t)`,
    {
      id,
      p: projectId,
      slug,
      state: o.stopped ? 'stopped' : 'running',
      spec: current ? storeSpec(box, current) : null,
      draft: o.draft ? storeSpec(box, o.draft) : null,
      dep,
      t: seq,
    },
  )
  if (o.deployed && dep)
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, image_ref, mounts, repo_digest,
         git_sha, created_at)
       VALUES (:id, :s, 1, 'active', 'apply', :spec, :env, :ref, :mounts, :digest, :sha, 0)`,
      {
        id: dep,
        s: id,
        spec: storeSpec(box, o.deployed),
        env: box.seal(JSON.stringify(o.env ?? {})),
        ref: o.imageRef ?? null,
        mounts: o.mounts ? JSON.stringify(o.mounts) : null,
        digest: o.repoDigest ?? null,
        sha: o.gitSha ?? null,
      },
    )
  // a later deployment of the current settings that failed (the previous one was restarted)
  if (o.current && dep)
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, created_at)
       VALUES (:id, :s, 2, 'failed', 'apply', :spec, NULL, 1)`,
      { id: newId('dep'), s: id, spec: storeSpec(box, o.current) },
    )
}

/** The export, its parsed YAML and its services by slug (Compose names them by their private name). */
function exported(projectId: string, includeSecrets = false, volumesFolder: string | null = null) {
  const project = getProject(app, projectId)
  if (!project) throw new Error('no project')
  const out = exportCompose(app, project, { includeSecrets, volumesFolder })
  const doc = parse(out.yaml) as ComposeDoc
  const suffix = `.${project.slug}.internal`
  const s: Record<string, ComposeService> = {}
  for (const [k, v] of Object.entries(doc.services)) {
    expect(k.endsWith(suffix), k).toBe(true)
    s[k.slice(0, -suffix.length)] = v
  }
  return { ...out, doc, s }
}

const image = (ref: string): Source => ({ type: 'image', image: ref })
const github = githubSourceSchema.parse({ type: 'github', repo: 'acme/app', branch: 'main' })
const ask = (name: string) => `\${${name}?set ${name} in .env}`

describe('compose export: .env names', () => {
  it('gives differing values and odd names their own Compose-safe name, the same in env, args and secrets', () => {
    const p = addProject('names')
    const pg = (pw: string) => vars({ POSTGRES_PASSWORD: { value: pw, secret: true } })
    addService(p, 'db-a', {
      deployed: specOf(image('postgres:17'), pg('pw-AAA-111')),
      env: { POSTGRES_PASSWORD: 'pw-AAA-111' },
    })
    addService(p, 'db-b', {
      deployed: specOf(image('postgres:17'), pg('pw-BBB-222')),
      env: { POSTGRES_PASSWORD: 'pw-BBB-222' },
    })
    const app2 = (db: string) =>
      vars({
        DATABASE_URL: `postgres://u:\${{${db}.POSTGRES_PASSWORD}}@${db}/x`,
        SHARED_TOKEN: { value: 'tok-same-333', secret: true },
      })
    addService(p, 'api', {
      deployed: specOf(image('busybox:1.37'), app2('db-a')),
      env: { DATABASE_URL: 'postgres://u:pw-AAA-111@db-a/x', SHARED_TOKEN: 'tok-same-333' },
    })
    addService(p, 'worker', {
      deployed: specOf(image('busybox:1.37'), app2('db-b')),
      env: { DATABASE_URL: 'postgres://u:pw-BBB-222@db-b/x', SHARED_TOKEN: 'tok-same-333' },
    })
    const odd = vars({
      'spring.datasource.password': { value: 'spring-444', secret: true },
      'API-KEY': { value: 'dash-555', secret: true },
      API_KEY: { value: 'under-666', secret: true },
    })
    addService(p, 'search', {
      deployed: specOf(image('busybox:1.37'), odd),
      env: { 'spring.datasource.password': 'spring-444', 'API-KEY': 'dash-555', API_KEY: 'under-666' },
    })
    const build = vars({
      'NPM-TOKEN': { value: 'npm-777', secret: true, buildArg: true },
      'BUILD-URL': { value: 'https://u:${{db-a.POSTGRES_PASSWORD}}@x', buildArg: true },
      PLAIN: { value: 'plain-arg', buildArg: true },
    })
    addService(p, 'app', {
      deployed: specOf(github, build),
      env: { 'NPM-TOKEN': 'npm-777', 'BUILD-URL': 'https://u:pw-AAA-111@x', PLAIN: 'plain-arg' },
      gitSha: 'a'.repeat(40),
    })

    const out = exported(p)
    expect(out.omittedSecrets).toEqual([
      'API_KEY',
      'API_KEY_2',
      'API__DATABASE_URL',
      'BUILD_URL',
      'DB_A__POSTGRES_PASSWORD',
      'DB_B__POSTGRES_PASSWORD',
      'NPM_TOKEN',
      'SHARED_TOKEN',
      'WORKER__DATABASE_URL',
      'spring_datasource_password',
    ])
    for (const n of out.omittedSecrets) expect(n).toMatch(ENV_KEY_RE)
    for (const secret of ['pw-AAA', 'pw-BBB', 'tok-same', 'spring-444', 'dash-555', 'under-666', 'npm-777'])
      expect(out.yaml).not.toContain(secret)

    const s = out.s
    expect(s['db-a']?.environment?.POSTGRES_PASSWORD).toBe(ask('DB_A__POSTGRES_PASSWORD'))
    expect(s['db-b']?.environment?.POSTGRES_PASSWORD).toBe(ask('DB_B__POSTGRES_PASSWORD'))
    expect(s.api?.environment?.DATABASE_URL).toBe(ask('API__DATABASE_URL'))
    expect(s.worker?.environment?.DATABASE_URL).toBe(ask('WORKER__DATABASE_URL'))
    // one value everywhere: one name
    expect(s.api?.environment?.SHARED_TOKEN).toBe(ask('SHARED_TOKEN'))
    expect(s.worker?.environment?.SHARED_TOKEN).toBe(ask('SHARED_TOKEN'))
    // a valid name keeps itself; the sanitized one that clashes with it gets a suffix
    expect(s.search?.environment?.API_KEY).toBe(ask('API_KEY'))
    expect(s.search?.environment?.['API-KEY']).toBe(ask('API_KEY_2'))
    expect(s.search?.environment?.['spring.datasource.password']).toBe(ask('spring_datasource_password'))

    // build args and secrets use the same names as the environment
    expect(s.app?.environment?.['BUILD-URL']).toBe(ask('BUILD_URL'))
    // the commit as the build runner passes it, as well as the variables
    expect(s.app?.build?.args).toEqual({
      SPACE_STATION_GIT_SHA: 'a'.repeat(40),
      PLAIN: 'plain-arg',
      'BUILD-URL': ask('BUILD_URL'),
    })
    expect(s.app?.build?.secrets).toEqual([{ source: 'NPM_TOKEN', target: 'NPM-TOKEN' }])
    expect(out.doc.secrets).toEqual({ NPM_TOKEN: { environment: 'NPM_TOKEN' } })

    // the header maps every name to its services and variable, single-quoted
    expect(out.yaml).toContain("#   DB_B__POSTGRES_PASSWORD='…'   (db-b: POSTGRES_PASSWORD)")
    expect(out.yaml).toContain("#   SHARED_TOKEN='…'   (api, worker)")
    expect(out.yaml).toContain("#   API_KEY_2='…'   (search: API-KEY)")
    expect(out.yaml).toContain("#   NPM_TOKEN='…'   (app: NPM-TOKEN)")
    expect(out.yaml).toContain('Keep the single quotes')
  })

  it('asks only for build secrets when secret values are included', () => {
    const p = addProject('inline')
    addService(p, 'app', {
      deployed: specOf(
        github,
        vars({
          TOKEN: { value: 'inline-tok', secret: true },
          NPM_TOKEN: { value: 'inline-npm', secret: true, buildArg: true },
        }),
      ),
      env: { TOKEN: 'inline-tok', NPM_TOKEN: 'inline-npm' },
      gitSha: 'b'.repeat(40),
    })
    const out = exported(p, true)
    expect(out.omittedSecrets).toEqual(['NPM_TOKEN'])
    expect(out.s.app?.environment).toMatchObject({ TOKEN: 'inline-tok', NPM_TOKEN: 'inline-npm' })
    expect(out.s.app?.build?.secrets).toEqual([{ source: 'NPM_TOKEN', target: 'NPM_TOKEN' }])
    expect(out.yaml).toContain('Build secrets are not in this file')
    expect(out.yaml).toContain('secret values in plain text')
  })

  it('keeps a value out that has become secret since the running deployment', () => {
    const p = addProject('stale', vars({ DB_PASS: { value: 'new-shared-secret', secret: true } }))
    addService(p, 'api', {
      deployed: specOf(image('busybox:1.37'), vars({ DB_PASS: '${{shared.DB_PASS}}' })),
      env: { DB_PASS: 'old-shared-secret' },
    })
    const out = exported(p)
    expect(out.yaml).not.toContain('old-shared-secret')
    expect(out.omittedSecrets).toEqual(['DB_PASS'])
  })

  it('copes with a running variable named like an object member that the settings no longer have', () => {
    const p = addProject('members', vars({ PASS: { value: 'member-secret', secret: true } }))
    addService(p, 'api', {
      deployed: specOf(image('busybox:1.37'), vars({ toString: 'kept-value' })),
      env: { toString: 'kept-value' },
      current: specOf(image('busybox:1.37')),
    })
    const out = exported(p)
    expect(out.s.api?.environment?.toString).toBe('kept-value')
  })

  it('keeps out a secret that embeds a reference, wherever a plain variable or build arg resolves to it', () => {
    const p = addProject(
      'leak',
      vars({
        SHARED_DSN: { value: 'pg://u:SharedPw9@${{redis.SPACE_STATION_PRIVATE_DOMAIN}}/db', secret: true },
      }),
    )
    const redisUrl = 'redis://:S3cretPw@redis.leak.internal:6379'
    const dsn = 'pg://u:SharedPw9@redis.leak.internal/db'
    addService(p, 'redis', { deployed: specOf(image('redis:8')), env: {} })
    addService(p, 'api', {
      deployed: specOf(
        image('busybox:1.37'),
        vars({
          REDIS_URL: {
            value: 'redis://:S3cretPw@${{redis.SPACE_STATION_PRIVATE_DOMAIN}}:6379',
            secret: true,
          },
        }),
      ),
      env: { REDIS_URL: redisUrl },
    })
    addService(p, 'worker', {
      deployed: specOf(
        github,
        vars({
          REDIS_URL: '${{api.REDIS_URL}}',
          DSN: '${{shared.SHARED_DSN}}',
          BUILD_DSN: { value: '${{shared.SHARED_DSN}}', buildArg: true },
          MODE: 'plain-mode',
        }),
      ),
      env: { REDIS_URL: redisUrl, DSN: dsn, BUILD_DSN: dsn, MODE: 'plain-mode' },
      gitSha: 'd'.repeat(40),
    })

    const out = exported(p)
    for (const secret of ['S3cretPw', 'SharedPw9']) expect(out.yaml).not.toContain(secret)
    expect(out.omittedSecrets).toEqual(['BUILD_DSN', 'DSN', 'REDIS_URL'])
    expect(out.s.api?.environment?.REDIS_URL).toBe(ask('REDIS_URL'))
    expect(out.s.worker?.environment).toMatchObject({
      REDIS_URL: ask('REDIS_URL'),
      DSN: ask('DSN'),
      BUILD_DSN: ask('BUILD_DSN'),
      MODE: 'plain-mode',
    })
    expect(out.s.worker?.build?.args).toEqual({
      SPACE_STATION_GIT_SHA: 'd'.repeat(40),
      BUILD_DSN: ask('BUILD_DSN'),
    })
  })

  it('keeps out values marked secret only in the staged settings', () => {
    const p = addProject(
      'staged',
      vars({ DB_PASSWORD: 'hunter2-shared-pw', TOKEN: 'old-plain-token' }),
      vars({
        DB_PASSWORD: { value: 'hunter2-shared-pw', secret: true },
        // made secret with a new value: the running one came from it, so it stays out too
        TOKEN: { value: 'new-secret-token', secret: true },
      }),
    )
    const deployed = specOf(
      github,
      vars({
        STRIPE_KEY: 'sk_live_PLAINLEAK',
        NPM_TOKEN: { value: 'npm-plain-tok', buildArg: true },
        DATABASE_URL: 'postgres://u:${{shared.DB_PASSWORD}}@db/x',
        AUTH: 'Bearer ${{shared.TOKEN}}',
        MODE: 'plain-mode',
      }),
    )
    const staged: ServiceSpec = {
      ...deployed,
      variables: {
        ...deployed.variables,
        STRIPE_KEY: { value: 'sk_live_PLAINLEAK', secret: true, buildArg: false },
        NPM_TOKEN: { value: 'npm-plain-tok', secret: true, buildArg: true },
      },
    }
    addService(p, 'api', {
      deployed,
      env: {
        STRIPE_KEY: 'sk_live_PLAINLEAK',
        NPM_TOKEN: 'npm-plain-tok',
        DATABASE_URL: 'postgres://u:hunter2-shared-pw@db/x',
        AUTH: 'Bearer old-plain-token',
        MODE: 'plain-mode',
      },
      draft: staged,
      gitSha: 'e'.repeat(40),
    })

    const out = exported(p)
    for (const secret of ['sk_live_PLAINLEAK', 'npm-plain-tok', 'hunter2-shared-pw', 'old-plain-token'])
      expect(out.yaml).not.toContain(secret)
    expect(out.omittedSecrets).toEqual(['AUTH', 'DATABASE_URL', 'NPM_TOKEN', 'STRIPE_KEY'])
    expect(out.s.api?.environment).toMatchObject({ STRIPE_KEY: ask('STRIPE_KEY'), MODE: 'plain-mode' })
    // as deployed, NPM_TOKEN is a plain build arg: it is asked for as one
    expect(out.s.api?.build?.args).toEqual({
      SPACE_STATION_GIT_SHA: 'e'.repeat(40),
      NPM_TOKEN: ask('NPM_TOKEN'),
    })
  })
})

describe('compose export: secret values outside the variables', () => {
  const bind = (source: string, target = '/data') => ({
    type: 'bind' as const,
    source,
    target,
    readOnly: false,
  })
  const volume = (name: string, target = '/data') => ({
    type: 'volume' as const,
    volume: name,
    target,
    readOnly: false,
  })

  it('asks for an image name and mounts whose references reach a secret, also when it changed since', () => {
    const shared = vars({
      REG: { value: 'registry-new', secret: true },
      ROOT: { value: 'hidden-new', secret: true },
      TAG: 'v2',
    })
    const p = addProject('templates', shared)
    addService(p, 'api', {
      deployed: specOf(
        image('${{shared.REG}}/app:1'),
        {},
        {
          mounts: [bind('/srv/${{shared.ROOT}}/files'), bind('/srv/plain', '/${{shared.TAG}}')],
        },
      ),
      imageRef: 'registry-old/app:1',
      mounts: [bind('/srv/hidden-old/files'), bind('/srv/plain', '/v2')],
    })
    addService(p, 'plain', { deployed: specOf(image('nginx:${{shared.TAG}}')), imageRef: 'nginx:v2' })
    const out = exported(p)
    for (const secret of ['registry-', 'hidden-']) expect(out.yaml).not.toContain(secret)
    expect(out.omittedSecrets).toEqual(['IMAGE_NAME', 'MOUNT_1_SOURCE'])
    expect(out.s.api?.image).toBe(ask('IMAGE_NAME'))
    expect(out.s.api?.volumes).toMatchObject([
      { type: 'bind', source: ask('MOUNT_1_SOURCE'), target: '/data' },
      { type: 'bind', source: '/srv/plain', target: '/v2' },
    ])
    expect(out.s.plain?.image).toBe('nginx:v2')
    expect(out.yaml).toContain("#   IMAGE_NAME='…'   (api: IMAGE NAME)")

    // asked to include them, the file has what runs
    const full = exported(p, true)
    expect(full.omittedSecrets).toEqual([])
    expect(full.s.api?.image).toBe('registry-old/app:1')
    expect(full.s.api?.volumes?.[0]?.source).toBe('/srv/hidden-old/files')
  })

  it('keeps the digest Docker pulled when it asks for the image name, but not one that came from a reference', () => {
    const digest = `sha256:${'1'.repeat(64)}`
    const p = addProject(
      'digests',
      vars({ REG: { value: 'registry-old', secret: true }, PIN: { value: digest, secret: true } }),
    )
    const pulled = (name: string, resolved: string, repoDigest: string) => ({
      deployed: specOf(image(name)),
      imageRef: resolved,
      repoDigest,
    })
    addService(p, 'api', pulled('${{shared.REG}}/app:1', 'registry-old/app:1', `registry-old/app@${digest}`))
    // Docker knows the image by another name only
    addService(
      p,
      'moved',
      pulled('${{shared.REG}}/app:1', 'registry-old/app:1', `registry-new/app@${digest}`),
    )
    addService(p, 'exact', pulled('app@${{shared.PIN}}', `app@${digest}`, `app@${digest}`))
    const out = exported(p)
    expect(out.yaml).not.toContain('registry-')
    expect(out.s.api?.image).toBe(`${ask('API__IMAGE_NAME')}@${digest}`)
    expect(out.s.moved?.image).toBe(`${ask('MOVED__IMAGE_NAME')}@${digest}`)
    expect(out.s.exact?.image).toBe(ask('EXACT__IMAGE_NAME'))
    expect(out.yaml).toContain('Images are pinned to the digest Space station runs (@sha256:…): api, ')
    expect(exported(p, true).s.api?.image).toBe(`registry-old/app:1@${digest}`)
  })

  it('asks only for the secret in a command, an entrypoint, a health check, a label or an extra host', () => {
    const p = addProject('typed')
    const base = specOf(
      image('postgres:17'),
      vars({
        REDIS_PASSWORD: { value: 'hunter2-pw', secret: true },
        // short, or an ordinary word: it is in the image name, which refers to nothing
        PIN: { value: '80', secret: true },
        DB_PASSWORD: { value: 'postgres', secret: true },
        COMMAND: { value: 'own-variable', secret: true },
      }),
    )
    addService(p, 'cache', {
      deployed: {
        ...base,
        deploy: {
          ...base.deploy,
          entrypoint: ['/run.sh', '--token=hunter2-pw'],
          command: ['redis-server', '--port', '80', '--requirepass', 'hunter2-pw'],
          healthcheck: {
            type: 'command',
            command: ['redis-cli', '-a', 'hunter2-pw', 'ping'],
            intervalSeconds: 5,
          },
        },
        mounts: [volume('postgres-data')],
        advanced: {
          ...base.advanced,
          labels: { 'proxy.auth': 'user:hunter2-pw', plain: 'yes' },
          extraHosts: ['hunter2-pw.example.com:10.0.0.1', 'nas:10.0.0.2'],
        },
      },
      env: { REDIS_PASSWORD: 'hunter2-pw', PIN: '80', DB_PASSWORD: 'postgres', COMMAND: 'own-variable' },
    })
    const out = exported(p)
    expect(out.yaml).not.toContain('hunter2-pw')
    // the service's own variable has that value: one line in .env for both, and the rest of each text stays
    const pw = ask('REDIS_PASSWORD')
    expect(out.omittedSecrets).toEqual(['COMMAND', 'DB_PASSWORD', 'PIN', 'REDIS_PASSWORD'])
    expect(out.s.cache?.command).toEqual(['redis-server', '--port', '80', '--requirepass', pw])
    expect(out.s.cache?.entrypoint).toEqual(['/run.sh', `--token=${pw}`])
    expect(out.s.cache?.healthcheck?.test).toEqual(['CMD', 'redis-cli', '-a', pw, 'ping'])
    expect(out.s.cache?.labels).toEqual({ 'proxy.auth': `user:${pw}`, plain: 'yes' })
    expect(out.s.cache?.extra_hosts).toEqual([`${pw}.example.com:10.0.0.1`, 'nas:10.0.0.2'])
    expect(out.s.cache?.image).toBe('postgres:17')
    expect(out.s.cache?.volumes?.[0]?.source).toBe('postgres-data')
    expect(out.s.cache?.environment?.COMMAND).toBe(ask('COMMAND'))
    expect(out.yaml).not.toContain('A volume name of')
    expect(exported(p, true).s.cache?.command?.[4]).toBe('hunter2-pw')
  })

  it('names each secret in a typed text that no variable of the service has, and keeps the text around them', () => {
    const p = addProject(
      'pieces',
      vars({
        FIRST: { value: 'first$ecret', secret: true },
        SECOND: { value: 'second-one', secret: true },
        // has the second in it, and one that overlaps it
        LONGER: { value: 'x-second-one', secret: true },
        OVERLAP: { value: 'one-more', secret: true },
      }),
    )
    const base = specOf(image('busybox:1.37'))
    addService(p, 'job', {
      deployed: {
        ...base,
        deploy: {
          ...base.deploy,
          command: [
            'sh',
            '-c',
            'echo $HOME $first$ecret; run second-one first$ecret',
            'x-second-one',
            'second-one-more!',
          ],
        },
      },
    })
    const out = exported(p)
    for (const secret of ['$ecret', 'second', 'more']) expect(out.yaml).not.toContain(secret)
    expect(out.s.job?.command).toEqual([
      'sh',
      '-c',
      // every other $ is doubled, so Compose keeps it
      `echo $$HOME $$${ask('COMMAND_3')}; run ${ask('COMMAND_3_2')} ${ask('COMMAND_3')}`,
      ask('COMMAND_4'),
      `${ask('COMMAND_5')}!`,
    ])
    expect(out.yaml).toContain("#   COMMAND_3_2='…'   (job: COMMAND 3 2)")
  })

  it('masks a secret typed into the path of an HTTP health check, which the header lists', () => {
    const p = addProject('httpcheck')
    const base = specOf(image('busybox:1.37'), vars({ TOKEN: { value: 'tok/hunter2', secret: true } }))
    const checked = (path: string): ServiceSpec => ({
      ...base,
      deploy: { ...base.deploy, healthcheck: { type: 'http', port: 80, path } },
    })
    addService(p, 'api', { deployed: checked('/up?t=tok/hunter2'), env: { TOKEN: 'tok/hunter2' } })
    addService(p, 'web', { deployed: checked('/up?t=tok%2Fhunter2'), env: { TOKEN: 'tok/hunter2' } })
    const out = exported(p)
    expect(out.yaml).not.toContain('hunter2')
    expect(out.yaml).toContain('#   api (GET :80/up?t=••••••)')
    expect(out.yaml).toContain('#   web (GET :80/up?t=••••••)')
    expect(exported(p, true).yaml).toContain('#   api (GET :80/up?t=tok/hunter2)')
  })

  it('keeps the name of a volume, which Compose finds it by, and says that it contains one', () => {
    const p = addProject('volname', vars({ TENANT: { value: 'acme-corp', secret: true } }))
    addService(p, 'db', {
      deployed: specOf(image('postgres:17'), {}, { mounts: [volume('data-${{shared.TENANT}}')] }),
      mounts: [volume('data-acme-corp')],
    })
    const out = exported(p)
    expect(out.s.db?.volumes?.[0]?.source).toBe('data-acme-corp')
    expect(Object.keys(out.doc.volumes ?? {})).toEqual(['data-acme-corp'])
    expect(out.omittedSecrets).toEqual([])
    expect(out.yaml).toContain('A volume name of db contains a secret value, and is in this file')
    expect(exported(p, true).yaml).not.toContain('A volume name of')
  })
})

describe('compose export: what runs', () => {
  it('passes SPACE_STATION_GIT_SHA as the build runner does, unless the variable of that name says otherwise', () => {
    const p = addProject('gitsha')
    addService(p, 'known', { deployed: specOf(github), env: {}, gitSha: 'f'.repeat(40) })
    addService(p, 'unknown', { deployed: specOf(github), env: {}, gitSha: null })
    addService(p, 'own', {
      deployed: specOf(github, vars({ SPACE_STATION_GIT_SHA: { value: 'my-version', buildArg: true } })),
      env: { SPACE_STATION_GIT_SHA: 'my-version' },
      gitSha: '9'.repeat(40),
    })
    const s = exported(p).s
    expect(s.known?.build?.args).toEqual({ SPACE_STATION_GIT_SHA: 'f'.repeat(40) })
    // no known commit: the file builds the branch head, and no commit is claimed
    expect(s.unknown?.build?.args).toBeUndefined()
    expect(s.unknown?.build?.context).toBe('https://github.com/acme/app.git#main')
    expect(s.own?.build?.args).toEqual({ SPACE_STATION_GIT_SHA: 'my-version' })
  })

  it('writes Depends on as depends_on, by private name, leaving out what a running service cannot depend on', () => {
    const p = addProject('deps')
    const deps = (dependsOn: string[]) => specOf(image('busybox:1.37'), {}, { dependsOn })
    addService(p, 'db', { deployed: deps([]), env: {} })
    addService(p, 'old', { deployed: deps([]), env: {}, stopped: true })
    addService(p, 'web', { deployed: deps(['db', 'old', 'never']), env: {} })
    addService(p, 'cron', { deployed: deps(['db', 'old']), env: {}, stopped: true })
    addService(p, 'never', { deployed: null, current: deps([]) })
    const s = exported(p).s
    // a stopped one is in the `stopped` profile, which a running service cannot depend on; one never deployed is not
    // exported at all
    expect(s.web?.depends_on).toEqual(['db.deps.internal'])
    expect(s.cron?.depends_on).toEqual(['db.deps.internal', 'old.deps.internal'])
    expect(s.db).not.toHaveProperty('depends_on')
  })

  it('leaves out of depends_on what a rollback took out of the settings: a loop is no valid file', () => {
    const p = addProject('loop')
    const deps = (dependsOn: string[]) => specOf(image('busybox:1.37'), {}, { dependsOn })
    // a runs its deployment that depended on b, which depends on a now: the rollback left b out
    addService(p, 'a', { deployed: deps(['b']), current: deps([]), env: {} })
    addService(p, 'b', { deployed: deps(['a']), env: {} })
    const s = exported(p).s
    expect(s.a).not.toHaveProperty('depends_on')
    expect(s.b?.depends_on).toEqual(['a.loop.internal'])
  })

  it('gives unlimited swap where Space station does', () => {
    const p = addProject('swap')
    const limited = (allowSwap: boolean) => {
      const base = specOf(image('busybox:1.37'))
      return { ...base, resources: { ...base.resources, memoryMb: 256, allowSwap } }
    }
    addService(p, 'swaps', { deployed: limited(true), env: {} })
    addService(p, 'noswap', { deployed: limited(false), env: {} })
    addService(p, 'nolimit', { deployed: specOf(image('busybox:1.37')), env: {} })
    const s = exported(p).s
    expect(s.swaps).toMatchObject({ mem_limit: '256m', memswap_limit: -1 })
    expect(s.noswap).toMatchObject({ mem_limit: '256m', memswap_limit: '256m' })
    expect(s.nolimit).not.toHaveProperty('memswap_limit')
  })

  it('gives a command health check the timings of the Healthcheck Space station gives its container', () => {
    const p = addProject('health')
    const checked = (intervalSeconds: number, healthTimeoutSeconds: number): ServiceSpec => {
      const base = specOf(image('postgres:18'))
      return {
        ...base,
        deploy: {
          ...base.deploy,
          healthTimeoutSeconds,
          healthcheck: { type: 'command', command: ['pg_isready', '-U', 'app'], intervalSeconds },
        },
      }
    }
    const often = checked(5, 90)
    const rarely = checked(120, 600)
    addService(p, 'often', { deployed: often, env: {} })
    addService(p, 'rarely', { deployed: rarely, env: {} })
    addService(p, 'uptime', { deployed: specOf(image('busybox:1.37')), env: {} })
    const s = exported(p).s
    // without the start period and interval, Compose would first probe one full interval after the start
    expect(s.often?.healthcheck).toEqual({
      test: ['CMD', 'pg_isready', '-U', 'app'],
      interval: '5s',
      timeout: '5s',
      retries: 3,
      start_period: '90s',
      start_interval: '1s',
    })
    expect(s.rarely?.healthcheck).toMatchObject({ interval: '120s', timeout: '30s', start_period: '600s' })
    expect(s.uptime).not.toHaveProperty('healthcheck')

    const seconds = (d: string | undefined) => Number(d?.replace(/s$/, '')) * 1e9
    for (const [slug, spec] of [
      ['often', often],
      ['rarely', rarely],
    ] as const) {
      const panel = containerCreateOptions({
        instanceId: 'inst',
        projectSlug: 'health',
        serviceSlug: slug,
        serviceId: 'svc_1234567890',
        deploymentId: 'dep_1234567890',
        seq: 1,
        spec,
        env: {},
        image: 'sha256:abc',
        serverLanIp: '',
      }).Healthcheck
      const hc = s[slug]?.healthcheck
      expect(panel).toEqual({
        Test: hc?.test,
        Interval: seconds(hc?.interval),
        Timeout: seconds(hc?.timeout),
        Retries: hc?.retries,
        StartPeriod: seconds(hc?.start_period),
        StartInterval: seconds(hc?.start_interval),
      })
    }
  })

  it('renders the active deployment, pinned to its image digest and commit, and flags the rest', () => {
    const p = addProject('runs')
    const digest = `sha256:${'1'.repeat(64)}`
    addService(p, 'api', {
      deployed: specOf(image('myapp:1.4'), vars({ MODE: 'old' })),
      env: { MODE: 'old' },
      current: specOf(image('myapp:1.5'), vars({ MODE: 'new' })),
      repoDigest: `myapp@${digest}`,
    })
    addService(p, 'web', { deployed: specOf(github), env: {}, gitSha: 'c'.repeat(40) })
    addService(p, 'local', { deployed: specOf(image('local/thing:dev')), env: {} })
    addService(p, 'idle', { deployed: specOf(image('busybox:1.37')), env: {}, stopped: true })
    // applied, but its first deployment failed: nothing of it runs
    addService(p, 'never', { deployed: null, current: specOf(image('busybox:1.37')) })

    const out = exported(p)
    const s = out.s
    expect(Object.keys(s).sort()).toEqual(['api', 'idle', 'local', 'web'])
    expect(out.skipped).toEqual(['never'])
    expect(s.api?.image).toBe(`myapp:1.4@${digest}`)
    expect(s.api?.environment?.MODE).toBe('old')
    expect(s.web?.build?.context).toBe(`https://github.com/acme/app.git#${'c'.repeat(40)}`)
    expect(s.local?.image).toBe('local/thing:dev')
    expect(s.idle?.profiles).toEqual(['stopped'])
    expect(s.api?.profiles).toBeUndefined()
    expect(out.yaml).toContain(
      'Settings changed since the running deployment (a failed deploy, say): api (#1)',
    )
    expect(out.yaml).toContain('not the branch head: web (ccccccc of main)')
    expect(out.yaml).toContain('No registry digest is known for local')
    expect(out.yaml).toContain('Stopped in Space station: idle.')
    expect(out.yaml).toContain('docker compose -f runs.docker-compose.yml up -d leaves them out')
    expect(out.yaml).toContain('so not included: never')
  })

  it('does not flag settings that list the same capabilities in another order, which run the same', () => {
    const p = addProject('order')
    const busybox = image('busybox:1.37')
    const caps = (capAdd: string[]) =>
      specOf(busybox, {}, { advanced: { ...defaultSpec(busybox).advanced, capAdd } })
    addService(p, 'net', {
      deployed: caps(['NET_ADMIN', 'SYS_TIME']),
      env: {},
      current: caps(['SYS_TIME', 'NET_ADMIN']),
    })
    addService(p, 'clock', {
      deployed: caps(['SYS_TIME']),
      env: {},
      current: caps(['SYS_TIME', 'NET_ADMIN']),
    })
    expect(exported(p).yaml).toContain(
      'Settings changed since the running deployment (a failed deploy, say): clock (#1).',
    )
  })

  it('exports GPUs as a device reservation, one per kind of id', () => {
    const p = addProject('gpus')
    const busybox = image('busybox:1.37')
    const gpu = (gpus: ServiceSpec['advanced']['gpus'], memoryReservationMb: number | null = null) => {
      const s = specOf(busybox)
      return {
        ...s,
        advanced: { ...s.advanced, gpus },
        resources: { ...s.resources, memoryReservationMb },
      }
    }
    addService(p, 'all', { deployed: gpu({ type: 'all' }), env: {} })
    addService(p, 'two', { deployed: gpu({ type: 'count', count: 2 }, 256), env: {} })
    addService(p, 'ids', { deployed: gpu({ type: 'ids', ids: ['0', 'nvidia.com/gpu=1'] }), env: {} })
    addService(p, 'plain', { deployed: specOf(busybox), env: {} })
    const { s } = exported(p)
    const reserved = (name: string) => s[name]?.deploy?.resources.reservations
    expect(reserved('all')).toEqual({ devices: [{ count: 'all', capabilities: ['gpu'] }] })
    // Compose refuses a mem_reservation next to a reservation that does not repeat it
    expect(s.two?.mem_reservation).toBeTruthy()
    expect(reserved('two')).toEqual({
      memory: s.two?.mem_reservation,
      devices: [{ count: 2, capabilities: ['gpu'] }],
    })
    expect(reserved('ids')).toEqual({
      devices: [
        { device_ids: ['0'], capabilities: ['gpu'] },
        { driver: 'cdi', device_ids: ['nvidia.com/gpu=1'], capabilities: ['gpu'] },
      ],
    })
    expect(s.plain).not.toHaveProperty('deploy')
  })

  it('adds supplementary groups to the container and the export, in any order as the same setting', () => {
    const p = addProject('groups')
    const busybox = image('busybox:1.37')
    const grouped = (groupAdd: string[]) =>
      specOf(busybox, {}, { advanced: { ...defaultSpec(busybox).advanced, groupAdd } })
    addService(p, 'serial', {
      deployed: grouped(['dialout', '110']),
      env: {},
      current: grouped(['110', 'dialout']),
    })
    addService(p, 'plain', { deployed: specOf(busybox), env: {} })
    const out = exported(p)
    expect(out.s.serial?.group_add).toEqual(['dialout', '110'])
    expect(out.s.plain).not.toHaveProperty('group_add')
    // the same groups in another order run the same: not flagged as changed
    expect(out.yaml).not.toContain('Settings changed since the running deployment')
    const groupsOf = (groupAdd: string[]) =>
      containerCreateOptions({
        instanceId: 'inst',
        projectSlug: 'groups',
        serviceSlug: 'serial',
        serviceId: 'svc_1234567890',
        deploymentId: 'dep_1234567890',
        seq: 1,
        spec: grouped(groupAdd),
        env: {},
        image: 'sha256:abc',
        serverLanIp: '',
      }).HostConfig?.GroupAdd
    expect(groupsOf(['dialout'])).toEqual(['dialout'])
    expect(groupsOf([])).toBeUndefined()
  })

  it('names the Compose project apart from Space station and keeps the hostname Space station gives', () => {
    const p = addProject('hosts')
    const bridge = specOf(image('busybox:1.37'))
    const host = specOf(image('busybox:1.37'), {}, { networking: { mode: 'host', shared: [] } })
    addService(p, 'mq', { deployed: bridge, env: {} })
    addService(p, 'agent', { deployed: host, env: {} })

    const out = exported(p)
    // the panel's containers are hosts-mq-<n>; slugs never contain "_"
    expect(out.doc.name).toBe('hosts_compose')
    // the command names the file as it is downloaded: without -f Compose looks for docker-compose.yml only
    expect(out.filename).toBe('hosts.docker-compose.yml')
    expect(out.yaml).toContain('# Run it with: docker compose -f hosts.docker-compose.yml up -d\n')
    expect(out.yaml).toContain("Stop Space station's containers of this project first")
    const panel = (spec: ServiceSpec, serviceSlug: string, projectSlug = 'hosts') =>
      containerCreateOptions({
        instanceId: 'inst',
        projectSlug,
        serviceSlug,
        serviceId: 'svc_1234567890',
        deploymentId: 'dep_1234567890',
        seq: 1,
        spec,
        env: {},
        image: 'sha256:abc',
        serverLanIp: '',
      }).Hostname
    expect(out.s.mq?.hostname).toBe('mq.hosts.internal')
    expect(out.s.mq?.hostname).toBe(panel(bridge, 'mq'))
    expect(out.s.agent?.hostname).toBeUndefined()
    expect(panel(host, 'agent')).toBeUndefined()

    // Docker refuses hostnames over 64 bytes: both then leave it to Docker
    const longProject = 'h'.repeat(30)
    const longService = 'x'.repeat(32)
    const lp = addProject(longProject)
    addService(lp, longService, { deployed: bridge, env: {} })
    expect(exported(lp).s[longService]?.hostname).toBeUndefined()
    expect(panel(bridge, longService, longProject)).toBeUndefined()
  })

  it("never lets two projects' services answer for each other's bare names on a shared network", () => {
    const shop = addProject('netshop')
    const blog = addProject('netblog')
    const on = (...shared: string[]) =>
      specOf(image('busybox:1.37'), {}, { networking: { mode: 'bridge', shared } })
    addService(shop, 'db', { deployed: on('mon'), env: {} })
    addService(shop, 'api', { deployed: on(), env: {} })
    addService(blog, 'db', { deployed: on('mon'), env: {} })
    addService(blog, 'web', { deployed: on('mon', 'other'), env: {} })

    // every name a service has on a network: Compose adds the service's own name to its aliases on each one
    const namesOn = (doc: ComposeDoc, network: string) =>
      Object.entries(doc.services).flatMap(([name, svc]) =>
        svc.networks && network in svc.networks ? [name, ...(svc.networks[network]?.aliases ?? [])] : [],
      )
    const a = exported(shop)
    const b = exported(blog)
    expect(Object.keys(a.doc.services).sort()).toEqual(['api.netshop.internal', 'db.netshop.internal'])
    expect(namesOn(a.doc, 's-mon').sort()).toEqual(['db.netshop.internal', 'db.netshop.internal'])
    expect(namesOn(b.doc, 's-mon').sort()).toEqual([
      'db.netblog.internal',
      'db.netblog.internal',
      'web.netblog.internal',
      'web.netblog.internal',
    ])
    expect(namesOn(a.doc, 's-mon').filter((n) => namesOn(b.doc, 's-mon').includes(n))).toEqual([])
    // the bare name only on the project's own network, as in the panel
    expect(a.s.db?.networks).toEqual({
      default: { aliases: ['db', 'db.netshop.internal'] },
      's-mon': { aliases: ['db.netshop.internal'] },
    })
    expect(a.s.api?.networks).toEqual({ default: { aliases: ['api', 'api.netshop.internal'] } })
    expect(b.doc.networks).toEqual({
      's-mon': { name: 's-mon', external: true },
      's-other': { name: 's-other', external: true },
    })
    expect(a.yaml).toContain('Each service is named by its private name (<service>.netshop.internal)')
  })

  it('keeps a shared network named default apart from the project network', () => {
    const p = addProject('defnet')
    addService(p, 'api', {
      deployed: specOf(image('busybox:1.37'), {}, { networking: { mode: 'bridge', shared: ['default'] } }),
      env: {},
    })
    addService(p, 'db', { deployed: specOf(image('busybox:1.37')), env: {} })
    const out = exported(p)
    expect(out.doc.networks).toEqual({ 's-default': { name: 's-default', external: true } })
    expect(Object.keys(out.s.api?.networks ?? {}).sort()).toEqual(['default', 's-default'])
    expect(Object.keys(out.s.db?.networks ?? {})).toEqual(['default'])
  })
})

describe('compose export: volumes', () => {
  const mount = (volume: string, target: string) => ({
    type: 'volume' as const,
    volume,
    target,
    readOnly: false,
  })

  it("mounts Space station's existing volumes, each named with the folder that holds its files", () => {
    const p = addProject('vols')
    addService(p, 'db', {
      deployed: specOf(image('postgres:17'), {}, { mounts: [mount('pg-data', '/var/lib/postgresql/data')] }),
      env: {},
    })
    addService(p, 'backup', {
      deployed: specOf(image('busybox:1.37'), {}, { mounts: [mount('pg-data', '/backup')] }),
      env: {},
    })
    const out = exported(p, false, '/srv/space-station/volumes')
    // server-wide volumes: the install's Docker volume, never one Compose would create (empty) for the project
    expect(out.doc.volumes).toEqual({ 'pg-data': { name: volumeName('pg-data'), external: true } })
    expect(out.yaml).toContain('  # folder /srv/space-station/volumes/pg-data\n  pg-data:\n')
    expect(out.yaml).toContain('remove "external" and "name" to start with empty volumes')

    // where the data folder is for Docker is not known: the folder is named by where it sits in it
    expect(exported(p).yaml).toContain(
      "  # folder volumes/pg-data in Space station's data folder\n  pg-data:\n",
    )
  })
})

describe('compose export: HTTP addresses', () => {
  it('lists the hostnames for your own proxy, each with the proxy options it needs', () => {
    const domainId = newId('dom')
    db.run(
      `INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES (:id, 'proxy.example', 'internal', 1, 1)`,
      { id: domainId },
    )
    const p = addProject('proxied')
    const route = (subdomain: string, over: { bufferRequests?: boolean; http3?: boolean } = {}) => ({
      domainId,
      subdomain,
      containerPort: 3000,
      bufferRequests: false,
      http3: true,
      ...over,
    })
    addService(p, 'speed', {
      deployed: specOf(
        image('openspeedtest/latest'),
        {},
        {
          routes: [route('speed', { bufferRequests: true, http3: false }), route('www')],
        },
      ),
    })
    const { yaml } = exported(p)
    expect(yaml).toContain(
      '#   https://speed.proxy.example → speed.proxied.internal:3000 (buffers uploads, no HTTP/3)\n',
    )
    expect(yaml).toContain('#   https://www.proxy.example → speed.proxied.internal:3000\n')
  })
})
