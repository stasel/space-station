import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type ServiceSpec } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { getProject, getService, saveDraft, saveSpec } from '#/core/records.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { stagedSummary } from '#/engine/apply.ts'
import { Engine } from '#/engine/engine.ts'
import { SecretBox } from '#/security/secretbox.ts'

// What the review shows for a staged new service, and how it is counted. A throwaway database; Docker is never
// connected.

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

const DOMAIN = 'dom_0000000001'

let dir: string
let app: App
let ids: number

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('missing')
  return v
}
const nextId = (prefix: string) => `${prefix}_${String(++ids).padStart(10, '0')}`
const base = defaultSpec({ type: 'image', image: 'postgres:18' })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'panel-staged-shell-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  app = {
    cfg: { caddyHttpPort: 80, caddyHttpsPort: 443, port: 3000 },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus: { change() {}, deploymentDone() {} },
    settings: new Settings(db),
    docker: new DockerHolder(),
    instanceId: 'unittest',
  } as unknown as App
  app.engine = new Engine(app, {} as never)
  ids = 0
  db.run(
    `INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES (:id, 'example.com', 'internal', 1, 1)`,
    { id: DOMAIN },
  )
})

afterEach(() => {
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
})

function addProject(slug: string): string {
  const id = nextId('prj')
  app.db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, 1, 1)`,
    {
      id,
      slug,
    },
  )
  return id
}

/** A staged (never applied) service. */
function addStaged(projectId: string, slug: string, s: ServiceSpec): string {
  const id = nextId('svc')
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, created_at, updated_at) VALUES (:id, :p, :slug, :slug, 1, 1)`,
    { id, p: projectId, slug },
  )
  saveDraft(app, id, s)
  return id
}

const summaryOf = (projectId: string) => stagedSummary(app, must(getProject(app, projectId)))

/** Postgres with a private port, a proxied and a host port, a volume, a bind mount, variables and limits. */
const postgres: ServiceSpec = {
  ...base,
  ports: [
    { containerPort: 5432, protocol: 'tcp', name: '', proxy: [], host: null },
    {
      containerPort: 8080,
      protocol: 'tcp',
      name: '',
      proxy: [{ domainId: DOMAIN, subdomain: 'db' }],
      host: null,
    },
    {
      containerPort: 9187,
      protocol: 'tcp',
      name: '',
      proxy: [],
      host: { hostPort: 19187, hostIp: '127.0.0.1' },
    },
  ],
  mounts: [
    { type: 'volume', volume: 'pgdata', target: '/var/lib/postgresql', readOnly: false },
    { type: 'bind', source: '/srv/initdb', target: '/docker-entrypoint-initdb.d', readOnly: true },
  ],
  variables: {
    POSTGRES_USER: { value: 'shop-user', secret: false, buildArg: false },
    POSTGRES_PASSWORD: { value: 'never-shown-password', secret: true, buildArg: false },
  },
  resources: { ...base.resources, memoryMb: 1024, shmSizeMb: 256 },
}

describe('a staged new service in the review', () => {
  it('lists its ports with their exposure, mounts, the number of variables and its limits', async () => {
    const shop = addProject('shop')
    const db = addStaged(shop, 'db', postgres)
    const summary = await summaryOf(shop)
    expect(summary.items.map((i) => [i.kind, i.serviceId])).toEqual([['create', db]])
    expect(summary.items[0]?.changes.map((c) => [c.label, c.after])).toEqual([
      ['Source', 'postgres:18'],
      ['Memory limit', '1024 MB'],
      ['/dev/shm size', '256 MB'],
      ['Variables', '2 (1 secret)'],
      ['Port 5432/tcp', 'private'],
      // the domain's name, not its id
      ['Port 8080/tcp', 'proxy db.example.com'],
      ['Port 9187/tcp', 'host 127.0.0.1:19187'],
      ['Mount /var/lib/postgresql', 'volume pgdata → /var/lib/postgresql'],
      ['Mount /docker-entrypoint-initdb.d', '/srv/initdb → /docker-entrypoint-initdb.d (read-only)'],
    ])
    // no variable value reaches the browser, secret or not
    const text = JSON.stringify(summary)
    expect(text).not.toContain('never-shown-password')
    expect(text).not.toContain('shop-user')
  })

  it('counts as one change however much it lists, next to the edits of an applied service', async () => {
    const shop = addProject('shop')
    addStaged(shop, 'db', postgres)
    expect((await summaryOf(shop)).count).toBe(1)

    const web = addStaged(shop, 'web', base)
    saveSpec(app, web, base)
    saveDraft(app, web, {
      ...must(getService(app, web)?.spec),
      resources: { ...base.resources, cpus: 2, memoryMb: 512 },
    })
    const summary = await summaryOf(shop)
    expect(summary.items.map((i) => [i.kind, i.slug, i.changes.length])).toEqual([
      ['create', 'db', 9],
      ['update', 'web', 2],
    ])
    expect(summary.count).toBe(3)
  })

  it('keeps an update a diff against what is applied', async () => {
    const shop = addProject('shop')
    const web = addStaged(shop, 'web', base)
    saveSpec(app, web, base)
    saveDraft(app, web, { ...base, mounts: postgres.mounts.slice(0, 1) })
    const [item] = (await summaryOf(shop)).items
    expect(item?.changes.map((c) => [c.kind, c.label, c.before, c.after])).toEqual([
      ['added', 'Mount /var/lib/postgresql', null, 'volume pgdata → /var/lib/postgresql'],
    ])
  })
})
