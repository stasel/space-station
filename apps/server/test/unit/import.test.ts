import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type ServiceSpec } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { getProject, getProjectBySlug, listServices, saveSharedDraft } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { stagedSummary } from '#/engine/apply.ts'
import { Engine } from '#/engine/engine.ts'
import { durationSeconds, Interpolator, shortPort, shortVolume, sizeMb } from '#/import/common.ts'
import { translateCompose } from '#/import/compose.ts'
import { translateDockerRun } from '#/import/docker-run.ts'
import { isPlaceholder, translate } from '#/import/plan.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'
import {
  isEnvFile,
  limitsText,
  placeholderCount,
  portText,
  sourceText,
  stageBlocked,
  stageLabel,
  variablesText,
} from '../../../web/src/lib/import.ts'

// Importing a Compose file or docker run commands (apps/server/src/import): the translation of each format into a
// service's settings, with notes for what is done another way or left out; and the plan against the server's state
// (slugs, volume names, references between services, placeholder secrets, host ports) through imports.preview and
// imports.stage. A throwaway database; Docker is a stub that lists no containers.

const noEnv = new Map<string, string>()

describe('values', () => {
  it('reads sizes, durations and ports as Docker writes them', () => {
    expect([sizeMb('512m'), sizeMb('1g'), sizeMb('1.5GB'), sizeMb(1048576 * 64), sizeMb('lots')]).toEqual([
      512,
      1024,
      1536,
      64,
      null,
    ])
    expect([
      durationSeconds('1m30s'),
      durationSeconds('10s'),
      durationSeconds('500ms'),
      durationSeconds(5),
    ]).toEqual([90, 10, 1, 5])
    expect(shortPort('127.0.0.1:8080:80').mappings).toEqual([
      { containerPort: 80, hostPort: 8080, protocol: 'tcp', hostIp: '127.0.0.1' },
    ])
    expect(shortPort('53:53/udp').mappings).toEqual([
      { containerPort: 53, hostPort: 53, protocol: 'udp', hostIp: '' },
    ])
    expect(shortPort('[::1]:9000:9000').mappings[0]?.hostIp).toBe('::1')
    expect(shortPort('8000-8002:9000-9002').mappings.map((m) => `${m.hostPort}:${m.containerPort}`)).toEqual([
      '8000:9000',
      '8001:9001',
      '8002:9002',
    ])
    // every interface is Docker's reading of no address; Space station's default is the LAN IP, and says so
    const all = shortPort('0.0.0.0:80:80')
    expect([all.mappings[0]?.hostIp, all.notes[0]?.level]).toEqual(['', 'info'])
    // a container port alone needs no mapping
    expect(shortPort('3000')).toMatchObject({ mappings: [], notes: [{ level: 'info' }] })
    expect(shortPort('1-100:1-100').notes[0]?.level).toBe('skip')
  })

  it('tells host folders, folders next to the file, named and anonymous volumes apart', () => {
    const none = () => null
    expect(shortVolume('/srv/media:/media:ro', 'web', none).mount).toEqual({
      type: 'bind',
      source: '/srv/media',
      target: '/media',
      readOnly: true,
    })
    expect(shortVolume('./config:/config', 'web', none).mount).toMatchObject({
      type: 'volume',
      origin: 'path:./config',
      base: 'config',
    })
    expect(shortVolume('db-data:/var/lib/postgresql/data', 'db', none).mount).toMatchObject({
      origin: 'named:db-data',
      base: 'db-data',
      external: false,
    })
    expect(shortVolume('/var/lib/mysql', 'db', none).mount).toMatchObject({
      origin: 'anon:db:/var/lib/mysql',
    })
    expect(shortVolume('shared:/data', 'db', () => 'media-shared').mount).toMatchObject({
      origin: 'external:media-shared',
      external: true,
    })
  })

  it('interpolates like Compose: references in variables, values elsewhere', () => {
    const i = new Interpolator(
      new Map([
        ['TAG', '17'],
        ['EMPTY', ''],
      ]),
    )
    expect(i.substitute('postgres:${TAG}')).toBe('postgres:17')
    // set but empty: `:-` takes the default, `-` keeps the empty value
    expect(i.substitute('${EMPTY:-fallback} ${EMPTY-unused} ${UNSET-kept}|$$HOME')).toBe(
      'fallback  kept|$HOME',
    )
    expect(i.substitute('${NOPE:-${TAG}}')).toBe('17')
    expect(i.reference('postgres://u:${DB_PASS:-changeme}@db/app')).toBe(
      'postgres://u:${{shared.DB_PASS}}@db/app',
    )
    expect(i.shared.get('DB_PASS')).toEqual({ value: 'changeme', origin: 'default' })
    i.substitute('${MISSING:?set it}')
    expect([...i.missing, i.required.get('MISSING')]).toEqual(['MISSING', 'set it'])
  })

  it('knows a placeholder secret from a real one', () => {
    for (const v of [
      'changeme',
      'example',
      '<your password>',
      'your_token_here',
      'CHANGE_ME_PLEASE',
      'secret',
    ])
      expect(isPlaceholder(v), v).toBe(true)
    for (const v of ['k8Jd93hsLq', 'correct horse battery staple', '${{shared.X}}', ''])
      expect(isPlaceholder(v), v).toBe(false)
  })
})

describe('Compose files', () => {
  it('translates a service with most of its settings', () => {
    const draft = translateCompose(
      `
name: media
x-defaults: &defaults
  restart: unless-stopped
  environment:
    TZ: \${TZ:-Europe/Amsterdam}
services:
  jellyfin:
    <<: *defaults
    image: jellyfin/jellyfin:\${JELLYFIN_TAG:-10.10}
    container_name: jellyfin
    user: "1000:1000"
    ports: ["8096:8096", "7359:7359/udp", "8920"]
    volumes:
      - ./config:/config
      - cache:/cache
      - /srv/media:/media:ro
      - type: tmpfs
        target: /transcode
        tmpfs: { size: 1073741824 }
    devices: ["/dev/dri:/dev/dri"]
    group_add: ["109"]
    cap_add: [SYS_ADMIN]
    mem_limit: 4g
    cpus: "2.5"
    ulimits: { nofile: { soft: 65536, hard: 65536 } }
    healthcheck:
      test: ["CMD-SHELL", "curl -f http://localhost:8096/health || exit 1"]
      interval: 30s
      start_period: 2m
    stop_grace_period: 1m
    logging: { driver: json-file }
volumes:
  cache: {}
`,
      noEnv,
      false,
    )
    expect(draft.name).toBe('media')
    const s = draft.services[0]
    expect(s?.source).toEqual({ type: 'image', image: 'jellyfin/jellyfin:10.10' })
    const spec = s?.spec as NonNullable<typeof s>['spec']
    expect(spec.variables.TZ).toEqual({ value: '${{shared.TZ}}', secret: false, buildArg: false })
    expect(draft.shared.get('TZ')).toEqual({ value: 'Europe/Amsterdam', origin: 'default' })
    expect(spec.deploy).toMatchObject({
      user: '1000:1000',
      restartPolicy: 'unless-stopped',
      stopTimeoutSeconds: 60,
      healthcheck: {
        type: 'command',
        command: ['/bin/sh', '-c', 'curl -f http://localhost:8096/health || exit 1'],
        intervalSeconds: 30,
      },
      healthTimeoutSeconds: 210,
    })
    expect(spec.ports.map((p) => `${p.hostPort}:${p.containerPort}/${p.protocol}`)).toEqual([
      '8096:8096/tcp',
      '7359:7359/udp',
    ])
    expect(s?.mounts.map((m) => (m.type === 'bind' ? m.source : m.origin))).toEqual([
      'path:./config',
      'named:cache',
      '/srv/media',
    ])
    expect(spec.advanced).toMatchObject({
      devices: [{ hostPath: '/dev/dri', containerPath: '/dev/dri', permissions: 'rwm' }],
      groupAdd: ['109'],
      capAdd: ['SYS_ADMIN'],
      tmpfs: [{ target: '/transcode', sizeMb: 1024 }],
    })
    expect(spec.resources).toMatchObject({
      memoryMb: 4096,
      cpus: 2.5,
      ulimits: [{ name: 'nofile', soft: 65536, hard: 65536 }],
    })
    const texts = s?.notes.map((n) => `${n.level}: ${n.text}`) ?? []
    expect(texts).toContain('info: container_name is left out: Space station names its containers')
    expect(texts).toContain('skip: Logging options are left out: Space station keeps Docker’s logs')
    expect(texts.some((t) => t.startsWith('info: Port 8920/tcp has no host port'))).toBe(true)
  })

  it('takes the pasted .env for interpolation and env_file, and says what it cannot import', () => {
    const env = new Map([
      ['DB_PASSWORD', 'hunter22hunter'],
      ['APP_KEY', 'base64:abc'],
    ])
    const draft = translateCompose(
      `
services:
  app:
    build: .
    env_file: .env
    environment:
      - DATABASE_URL=postgres://app:\${DB_PASSWORD}@db/app
      - DEBUG
  site:
    build:
      context: https://github.com/acme/site.git#release:web
      dockerfile: Dockerfile.prod
  db:
    image: postgres:17
    network_mode: host
    ports: ["5432:5432", "15432:5432"]
    secrets: [pw]
networks:
  front: {}
secrets:
  pw: { file: ./pw.txt }
`,
      env,
      true,
    )
    const [app, site, db] = draft.services
    expect(app?.source).toBeNull()
    expect(app?.notes[0]).toEqual({
      level: 'skip',
      text: 'Built from a local folder (.): push it to GitHub and add it as a GitHub service',
    })
    // env_file is the pasted .env; environment wins over it; DEBUG has no value anywhere
    expect(Object.keys(app?.spec.variables ?? {})).toEqual(['DB_PASSWORD', 'APP_KEY', 'DATABASE_URL'])
    expect(app?.spec.variables.DB_PASSWORD?.secret).toBe(true)
    expect(app?.spec.variables.DATABASE_URL?.value).toBe('postgres://app:${{shared.DB_PASSWORD}}@db/app')
    expect(app?.notes.some((n) => n.text.startsWith('DEBUG takes its value from the shell'))).toBe(true)
    expect(site?.source).toEqual({
      type: 'github',
      repo: 'acme/site',
      branch: 'release',
      commit: null,
      rootDir: 'web',
      dockerfile: 'Dockerfile.prod',
      target: '',
    })
    // host network mode: only a mapping of a port to itself stays
    expect(db?.spec.networking.mode).toBe('host')
    expect(db?.spec.ports).toEqual([{ containerPort: 5432, hostPort: 5432, protocol: 'tcp', hostIp: '' }])
    expect(db?.notes.map((n) => n.text)).toContain('Secrets are left out: use secret variables')
    expect(draft.notes.map((n) => n.text)).toEqual([
      'Networks are left out: the services share the project’s network and reach each other by name',
      'Top-level secrets are left out',
    ])
  })

  it('says where a file cannot be read', () => {
    expect(() => translate('services:\n  web:\n    image: [nginx\n', noEnv, false)).toThrow(/./)
    try {
      translate('services:\n  web:\n    image: nginx\n  web:\n    image: x\n', noEnv, false)
      expect.unreachable()
    } catch (err) {
      expect((err as { line: number }).line).toBe(4)
    }
    expect(() => translate('just some words', noEnv, false)).toThrow(
      'Paste a Compose file or a docker run command',
    )
    expect(() => translate('version: "3"\nfoo: bar\n', noEnv, false)).toThrow(/No services found/)
  })
})

describe('docker run', () => {
  it('translates a README quick start with continued lines, and skips other commands', () => {
    const draft = translateDockerRun(
      `
$ docker volume create kuma_data
sudo docker run -d \\
  --name=sonarr \\
  -e PUID=1000 -e TZ="Etc/UTC" \\
  -e API_KEY=changeme \\
  -p 8989:8989 \\
  -v /path/to/data:/config \\
  -v sonarr-cache:/cache \\
  --restart unless-stopped \\
  --memory=1g --cap-add NET_ADMIN \\
  lscr.io/linuxserver/sonarr:latest --verbose
docker run -it --rm --network host -v /data busybox:1.37 sh -c 'echo hi'
`,
      noEnv,
      false,
    )
    expect(draft.notes).toEqual([{ level: 'skip', text: 'Skipped: docker volume create kuma_data' }])
    const [sonarr, box] = draft.services
    expect(sonarr?.key).toBe('sonarr')
    expect(sonarr?.source).toEqual({ type: 'image', image: 'lscr.io/linuxserver/sonarr:latest' })
    expect(sonarr?.spec.deploy.command).toEqual(['--verbose'])
    expect(sonarr?.spec.variables).toEqual({
      PUID: { value: '1000', secret: false, buildArg: false },
      TZ: { value: 'Etc/UTC', secret: false, buildArg: false },
      API_KEY: { value: 'changeme', secret: true, buildArg: false },
    })
    expect(sonarr?.spec.ports).toEqual([{ containerPort: 8989, hostPort: 8989, protocol: 'tcp', hostIp: '' }])
    expect(sonarr?.mounts.map((m) => (m.type === 'bind' ? m.source : m.origin))).toEqual([
      '/path/to/data',
      'named:sonarr-cache',
    ])
    expect(sonarr?.spec.resources.memoryMb).toBe(1024)
    expect(sonarr?.spec.advanced.capAdd).toEqual(['NET_ADMIN'])
    expect(box?.key).toBe('busybox')
    expect(box?.spec.networking.mode).toBe('host')
    expect(box?.spec.deploy.command).toEqual(['sh', '-c', 'echo hi'])
    expect(box?.mounts[0]).toMatchObject({ origin: 'anon:busybox:/data' })
  })
})

// ── the plan against the server ─────────────────────────────────────────────────

const quiet = {
  info() {},
  warn() {},
  debug() {},
  trace() {},
  fatal() {},
  error() {},
  child() {
    return quiet
  },
}

let dir: string
let app: App
let api: ReturnType<typeof appRouter.createCaller>
let ids = 0

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'panel-import-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  app = {
    cfg: { caddyHttpPort: 80, caddyHttpsPort: 443, port: 3000, dataDir: dir },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus: { change() {}, deploymentDone() {} },
    settings: new Settings(db),
    docker: new DockerHolder(),
    instanceId: 'import-test',
  } as unknown as App
  app.engine = new Engine(app, { get: () => null } as never)
  app.docker.conn = { docker: { listContainers: async () => [] } } as never
  api = appRouter.createCaller({
    app,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '192.168.1.20',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  })
})

afterEach(() => {
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
})

function addProject(slug: string): string {
  const id = `prj_${String(++ids).padStart(10, '0')}`
  app.db.run(
    'INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, 1, 1)',
    {
      id,
      slug,
    },
  )
  return id
}

function addService(projectId: string, slug: string, spec: ServiceSpec): void {
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, icon, icon_color, spec, position, created_at, updated_at)
     VALUES (:id, :p, :slug, :slug, '', '', :spec, 1, 1, 1)`,
    { id: `svc_${String(++ids).padStart(10, '0')}`, p: projectId, slug, spec: storeSpec(app.box, spec) },
  )
}

const STACK = `
name: Wiki
services:
  db:
    image: postgres:17
    environment:
      POSTGRES_USER: wiki
      POSTGRES_PASSWORD: \${DB_PASSWORD:-changeme}
      PGDATA: /var/lib/postgresql/data/pgdata
    volumes: [db-data:/var/lib/postgresql/data]
  wiki:
    image: ghcr.io/requarks/wiki:2
    depends_on: [db]
    environment:
      DB_HOST: db
      DB_PASS: \${DB_PASSWORD:-changeme}
      ADMIN_TOKEN: supersecret-token-123
      SESSION_SECRET: example
    ports: ["3000:3000"]
  cache:
    image: redis:7
    depends_on: { db: { condition: service_healthy } }
    environment:
      REDIS_PASSWORD: supersecret-token-123
    volumes: ["./redis:/data"]
volumes:
  db-data: {}
`

describe('imports.preview and imports.stage', () => {
  it('turns depends_on into Depends on, for the services imported with it', async () => {
    const plan = await api.imports.preview({ text: STACK, target: { kind: 'new' } })
    expect(plan.services.map((s) => [s.slug, s.spec?.dependsOn])).toEqual([
      ['db', []],
      ['wiki', ['db']],
      ['cache', ['db']],
    ])
    const without = await api.imports.preview({ text: STACK, target: { kind: 'new' }, exclude: ['db'] })
    const wiki = without.services.find((s) => s.slug === 'wiki')
    expect(wiki?.spec?.dependsOn).toEqual([])
    expect(wiki?.notes.map((n) => n.text)).toContain(
      'It depends on db, which is not imported: left out of its Depends on',
    )
  })

  it('previews a new project: slugs, prefixed volumes, shared variables and placeholders, no secret values', async () => {
    const plan = await api.imports.preview({ text: STACK, target: { kind: 'new' } })
    expect(plan.format).toBe('compose')
    expect(plan.project).toEqual({ kind: 'new', id: null, name: 'Wiki', slug: 'wiki', problem: null })
    expect(plan.services.map((s) => [s.slug, s.included])).toEqual([
      ['db', true],
      ['wiki', true],
      ['cache', true],
    ])
    expect(plan.services[0]?.volumes).toEqual([
      {
        name: 'wiki-db-data',
        target: '/var/lib/postgresql/data',
        isNew: true,
        from: 'db-data',
        readOnly: false,
      },
    ])
    expect(plan.services[2]?.volumes[0]?.name).toBe('wiki-redis')
    expect(plan.services[2]?.notes.map((n) => n.text)).toContain(
      './redis is volume wiki-redis now: copy its files there before you deploy',
    )
    // the shared password is a placeholder: generated, once, for both services that use it
    expect(plan.shared).toEqual([
      { key: 'DB_PASSWORD', value: '', secret: true, origin: 'default', placeholder: true },
    ])
    // SESSION_SECRET's placeholder is a whole secret; REDIS_PASSWORD's value is no placeholder but the same as
    // ADMIN_TOKEN's, of a service cache doesn't depend on: it stays a value of its own
    expect(plan.services[1]?.placeholders).toEqual(['SESSION_SECRET'])
    expect(plan.services[1]?.spec?.variables.ADMIN_TOKEN?.value).toBe('')
    expect(plan.services[1]?.spec?.variables.DB_HOST?.value).toBe('db')
    expect(plan.services[2]?.linked).toEqual([])
  })

  it('stages the project, generating placeholder secrets and linking values a dependency shares', async () => {
    const text = STACK.replace(
      'REDIS_PASSWORD: supersecret-token-123',
      'REDIS_PASSWORD: s3cr3t-redis-pw',
    ).replace(
      '    environment:\n      POSTGRES_USER',
      '    environment:\n      REDIS_PASSWORD: s3cr3t-redis-pw\n      POSTGRES_USER',
    )
    const preview = await api.imports.preview({ text, target: { kind: 'new' } })
    expect(preview.services[2]?.linked).toEqual([{ key: 'REDIS_PASSWORD', to: 'db.REDIS_PASSWORD' }])
    const r = await api.imports.stage({ text, target: { kind: 'new', name: 'Team wiki' } })
    expect(r).toMatchObject({ projectSlug: 'team-wiki', services: ['db', 'wiki', 'cache'], generated: 2 })
    const project = getProjectBySlug(app, 'team-wiki')
    const password = project?.sharedDraft?.DB_PASSWORD
    expect(password?.secret).toBe(true)
    expect(password?.value).toMatch(/^[A-Za-z0-9_-]{24}$/)
    const services = listServices(app, project?.id as string)
    expect(services.map((s) => [s.slug, s.spec, s.draft?.source])).toEqual([
      ['db', null, { type: 'image', image: 'postgres:17' }],
      ['wiki', null, { type: 'image', image: 'ghcr.io/requarks/wiki:2' }],
      ['cache', null, { type: 'image', image: 'redis:7' }],
    ])
    const wiki = services[1]?.draft as ServiceSpec
    expect(wiki.variables.DB_PASS?.value).toBe('${{shared.DB_PASSWORD}}')
    expect(wiki.variables.SESSION_SECRET?.value).toMatch(/^[A-Za-z0-9_-]{24}$/)
    expect(wiki.variables.SESSION_SECRET?.value).not.toBe(password?.value)
    expect(services[2]?.draft?.variables.REDIS_PASSWORD?.value).toBe('${{db.REDIS_PASSWORD}}')
    expect(services[0]?.draft?.mounts).toEqual([
      { type: 'volume', volume: 'team-wiki-db-data', target: '/var/lib/postgresql/data', readOnly: false },
    ])
    expect(listAudit(app.db, 5).map((e) => [e.action, e.target, e.detail])).toEqual([
      ['project.import', 'team-wiki', 'Compose file: db, wiki, cache; 2 placeholder secrets replaced'],
      ['project.create', 'team-wiki', ''],
    ])
    // the review takes them as they are, but for the host port the preview warned about (this server's own port)
    expect(preview.services[1]?.notes.map((n) => n.text)).toContain(
      'Host port 3000/tcp is taken by Space station',
    )
    const staged = await stagedSummary(app, getProject(app, project?.id as string) as never)
    expect(staged.errors).toEqual([])
    expect(staged.items.flatMap((i) => i.errors)).toEqual([
      'Host port 3000/tcp is already used by Space station',
    ])
  })

  it('imports into an existing project around what it has: slugs, volumes, shared variables, host ports', async () => {
    const p = addProject('home')
    addService(p, 'db', {
      ...defaultSpec({ type: 'image', image: 'mariadb:11' }),
      ports: [{ containerPort: 80, protocol: 'tcp', hostPort: 8080, hostIp: '' }],
      mounts: [{ type: 'volume', volume: 'home-db-data', target: '/var/lib/mysql', readOnly: false }],
    })
    saveSharedDraft(app, p, { DB_PASSWORD: { value: 'kept-as-it-is', secret: true, buildArg: false } })
    const text = STACK.replace('"3000:3000"', '"8080:3000"')
    const plan = await api.imports.preview({
      text,
      target: { kind: 'existing', projectId: p },
      exclude: ['cache'],
    })
    expect(plan.services.map((s) => [s.key, s.slug, s.included])).toEqual([
      ['db', 'db-2', true],
      ['wiki', 'wiki', true],
      ['cache', 'cache', false],
    ])
    expect(plan.services[0]?.volumes[0]?.name).toBe('home-db-data-2')
    expect(plan.shared[0]).toMatchObject({ key: 'DB_PASSWORD', origin: 'existing', placeholder: false })
    expect(plan.services[1]?.notes.map((n) => n.text)).toContain('Host port 8080/tcp is taken by home/db')
    await api.imports.stage({ text, target: { kind: 'existing', projectId: p }, exclude: ['cache'] })
    expect(listServices(app, p).map((s) => s.slug)).toEqual(['db', 'db-2', 'wiki'])
    expect(getProject(app, p)?.sharedDraft?.DB_PASSWORD?.value).toBe('kept-as-it-is')
  })

  it('refuses what it cannot stage, and shows a parse error in the preview', async () => {
    addProject('wiki')
    const taken = await api.imports.preview({ text: STACK, target: { kind: 'new' } })
    expect(taken.project.problem).toBe('A project with the slug "wiki" already exists')
    await expect(api.imports.stage({ text: STACK, target: { kind: 'new' } })).rejects.toThrow(
      /already exists/,
    )
    const broken = await api.imports.preview({
      text: 'services:\n  a:\n    image: [x\n',
      target: { kind: 'new' },
    })
    expect(broken.error?.message).toBeTruthy()
    expect(broken.services).toEqual([])
    await expect(
      api.imports.stage({
        text: STACK,
        target: { kind: 'new', name: 'Other' },
        exclude: ['db', 'wiki', 'cache'],
      }),
    ).rejects.toThrow('Choose at least one service to import')
    // a folder in the volumes folder counts as a volume's name too
    mkdirSync(join(dir, 'volumes', 'other-db-data'), { recursive: true })
    const plan = await api.imports.preview({ text: STACK, target: { kind: 'new', name: 'Other' } })
    expect(plan.services[0]?.volumes[0]?.name).toBe('other-db-data-2')
  })

  it('keeps a placeholder that is also written elsewhere, with a warning', async () => {
    const text = `services:
  app:
    image: nginx
    environment:
      DB_PASSWORD: changeme
      DATABASE_URL: postgres://app:changeme@db/app
`
    const plan = await api.imports.preview({ text, target: { kind: 'new', name: 'x' } })
    expect(plan.services[0]?.placeholders).toEqual([])
    expect(plan.services[0]?.notes.map((n) => n.text)).toContain(
      'DB_PASSWORD is a placeholder (changeme): change it before you deploy',
    )
  })
})

describe('the Import dialog’s words (apps/web/src/lib/import.ts)', () => {
  const service = (over: Record<string, unknown> = {}) => ({
    key: 'db',
    slug: 'db',
    included: true,
    spec: { source: { type: 'image' as const, image: 'postgres:17' }, variables: {} },
    errors: [] as string[],
    placeholders: [] as string[],
    ...over,
  })
  const plan = (over: Record<string, unknown> = {}) => ({
    error: null,
    project: { problem: null },
    services: [service()],
    shared: [] as { placeholder: boolean }[],
    ...over,
  })

  it('says a service’s source, ports and variables in a few words', () => {
    expect(sourceText({ type: 'image', image: 'nginx:1.27' })).toBe('nginx:1.27')
    expect(
      sourceText({
        type: 'github',
        repo: 'acme/site',
        branch: 'main',
        commit: null,
        rootDir: 'web',
        dockerfile: 'Dockerfile',
        target: '',
      }),
    ).toBe('acme/site@main /web')
    expect(portText({ hostPort: 8080, containerPort: 80, protocol: 'tcp', hostIp: '' })).toBe('8080 → 80')
    expect(portText({ hostPort: 53, containerPort: 53, protocol: 'udp', hostIp: '' })).toBe('53/udp')
    expect(portText({ hostPort: 9000, containerPort: 9000, protocol: 'tcp', hostIp: '::1' })).toBe(
      '[::1]:9000',
    )
    expect(
      variablesText({
        A: { value: '1', secret: false, buildArg: false },
        B: { value: '2', secret: true, buildArg: false },
      }),
    ).toBe('2 variables, 1 secret')
    expect(variablesText({})).toBe('')
    expect(limitsText({ memoryMb: 512, cpus: 0.5 })).toBe('512 MB, 0.5 CPU')
    expect(limitsText({ memoryMb: 2048, cpus: null })).toBe('2 GB')
    expect(limitsText({ memoryMb: null, cpus: null })).toBe('')
    expect([
      isEnvFile('.env'),
      isEnvFile('prod.env'),
      isEnvFile('.env.local'),
      isEnvFile('compose.yml'),
    ]).toEqual([true, true, true, false])
  })

  it('counts placeholders and says why Stage cannot run', () => {
    expect(
      placeholderCount(
        plan({
          services: [
            service({ placeholders: ['A', 'B'] }),
            service({ included: false, placeholders: ['C'] }),
          ],
          shared: [{ placeholder: true }, { placeholder: false }],
        }),
      ),
    ).toBe(3)
    expect(stageLabel(plan({ services: [service(), service(), service({ included: false })] }))).toBe(
      'Stage 2 services',
    )
    expect(stageLabel(null)).toBe('Stage')
    expect(stageBlocked('', null)).toBe('Paste a Compose file or a docker run command')
    expect(stageBlocked('x', null)).toBe('Reading the file…')
    expect(stageBlocked('x', plan({ error: { message: 'bad', line: 2 } }))).toBe('Fix the file first')
    expect(stageBlocked('x', plan({ project: { problem: 'Name the project' } }))).toBe('Name the project')
    expect(stageBlocked('x', plan({ services: [service({ included: false })] }))).toBe(
      'Choose at least one service',
    )
    expect(stageBlocked('x', plan({ services: [service({ errors: ['ports.0: no'] })] }))).toMatch(
      /^db has settings/,
    )
    expect(stageBlocked('x', plan())).toBeNull()
  })
})
