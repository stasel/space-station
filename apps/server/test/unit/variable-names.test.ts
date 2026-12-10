import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUILTIN_VARIABLES, defaultSpec, type ServiceSpec, type Variables } from '@space-station/shared'
import type { TRPCError } from '@trpc/server'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { MAX_NAMES, variableSuggestions } from '#/core/variable-names.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// The environment editor's suggestions (core/variable-names.ts, variables.suggestions) on a throwaway panel database
// whose variables are sealed as Space station stores them. The app's box cannot open anything: reading the names
// must never decrypt a value, a secret's least of all.
const dir = mkdtempSync(join(tmpdir(), 'panel-variable-names-'))
const silent = () => {}
const log = {
  info: silent,
  warn: silent,
  error: silent,
  debug: silent,
  trace: silent,
  fatal: silent,
  child: () => log,
}
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), log as never)
const db = new Db(join(dir, 'space-station.db'))
/** Seals the test data, as the panel did when it stored it. */
const sealing = new SecretBox(randomBytes(32))
let opened = 0
const box = {
  seal: (plain: string) => sealing.seal(plain),
  isSealed: (value: string) => sealing.isSealed(value),
  open: () => {
    opened++
    throw new Error('the suggestions opened a sealed value')
  },
} as unknown as SecretBox
const app = {
  cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443 },
  log,
  db,
  box,
  bus: { change() {} },
  settings: { get: () => null },
  docker: { conn: null },
  instanceId: 'variable-names',
} as unknown as App
const api = appRouter.createCaller({
  app,
  user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
  token: 't',
  ip: '127.0.0.1',
  userAgent: 'test',
  secure: false,
  reply: {} as never,
})

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  opened = 0
  db.run('DELETE FROM services')
  db.run('DELETE FROM projects')
})

/** Every value the tests store; none of them may come back, plain or sealed. */
const VALUES = {
  password: `pw-${randomBytes(8).toString('hex')}`,
  token: `tok-${randomBytes(8).toString('hex')}`,
  user: 'shop-user',
  region: 'eu-west-1',
}

const vars = (o: Record<string, { value: string; secret?: boolean }>): Variables =>
  Object.fromEntries(
    Object.entries(o).map(([k, v]) => [k, { value: v.value, secret: !!v.secret, buildArg: false }]),
  )

const spec = (variables: Variables): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'postgres:18-alpine' }),
  variables,
})

let clock = 1_000
function project(slug: string, o: { shared?: Variables; sharedDraft?: Variables } = {}): string {
  const id = `prj_${slug}`
  db.run(
    `INSERT INTO projects (id, slug, name, shared_vars, shared_vars_draft, created_at, updated_at)
     VALUES (:id, :slug, :slug, :shared, :draft, :t, :t)`,
    {
      id,
      slug,
      shared: storeVars(sealing, o.shared ?? {}),
      draft: o.sharedDraft ? storeVars(sealing, o.sharedDraft) : null,
      t: clock++,
    },
  )
  return id
}

function service(
  projectId: string,
  slug: string,
  o: { spec?: ServiceSpec | string; draft?: ServiceSpec | string; pendingDelete?: 1 | 2; name?: string },
): void {
  const stored = (s: ServiceSpec | string | undefined) =>
    s === undefined ? null : typeof s === 'string' ? s : storeSpec(sealing, s)
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, draft, pending_delete, created_at, updated_at)
     VALUES (:id, :p, :slug, :name, :spec, :draft, :pd, :t, :t)`,
    {
      id: `svc_${projectId}_${slug}`,
      p: projectId,
      slug,
      name: o.name ?? slug,
      spec: stored(o.spec),
      draft: stored(o.draft),
      pd: o.pendingDelete ?? 0,
      t: clock++,
    },
  )
}

/** Two projects: a shop with a database (a secret among its variables) and an API, and a blog. */
function server() {
  const shop = project('shop', {
    shared: vars({ REGION: { value: VALUES.region } }),
    sharedDraft: vars({ REGION: { value: VALUES.region }, API_TOKEN: { value: VALUES.token, secret: true } }),
  })
  service(shop, 'db', {
    name: 'Postgres',
    spec: spec(
      vars({
        POSTGRES_USER: { value: VALUES.user },
        POSTGRES_PASSWORD: { value: VALUES.password, secret: true },
      }),
    ),
  })
  service(shop, 'api', {
    spec: spec(vars({ DATABASE_URL: { value: '${{db.POSTGRES_USER}}' } })),
    // staged: a secret added, DATABASE_URL kept
    draft: spec(
      vars({
        DATABASE_URL: { value: '${{db.POSTGRES_USER}}' },
        SESSION_SECRET: { value: VALUES.password, secret: true },
      }),
    ),
  })
  const blog = project('blog', { shared: vars({ REGION: { value: VALUES.region } }) })
  service(blog, 'ghost', {
    spec: spec(vars({ DATABASE_URL: { value: 'mysql://x' }, POSTGRES_USER: { value: 'other' } })),
  })
  return { shop, blog }
}

describe('variables.suggestions', () => {
  it('lists the names in use in every project, the most used first, with how many services and projects use them', async () => {
    const { shop } = server()
    const s = await api.variables.suggestions({ projectId: shop })
    expect(s.names).toEqual([
      // two services, two projects' shared variables
      { name: 'DATABASE_URL', services: 2, shared: 0 },
      { name: 'POSTGRES_USER', services: 2, shared: 0 },
      { name: 'REGION', services: 0, shared: 2 },
      { name: 'API_TOKEN', services: 0, shared: 1 },
      { name: 'POSTGRES_PASSWORD', services: 1, shared: 0 },
      { name: 'SESSION_SECRET', services: 1, shared: 0 },
    ])
    expect(opened).toBe(0)
  })

  it("gives this project's shared variables and services, with their names as the next apply resolves them", async () => {
    const { shop, blog } = server()
    const s = await api.variables.suggestions({ projectId: shop })
    // the staged shared variables, the staged secret's name with them
    expect(s.shared).toEqual(['API_TOKEN', 'REGION'])
    expect(s.services).toEqual([
      { slug: 'api', name: 'api', variables: ['DATABASE_URL', 'SESSION_SECRET'] },
      { slug: 'db', name: 'Postgres', variables: ['POSTGRES_PASSWORD', 'POSTGRES_USER'] },
    ])
    expect(s.builtins).toEqual(Object.keys(BUILTIN_VARIABLES))
    // another project's are its own
    const other = await api.variables.suggestions({ projectId: blog })
    expect(other.shared).toEqual(['REGION'])
    expect(other.services.map((x) => x.slug)).toEqual(['ghost'])
    expect(opened).toBe(0)
  })

  it('never holds a value, plain or sealed, and never opens one', async () => {
    const { shop, blog } = server()
    const sealedValues = [
      ...db
        .all<{ spec: string | null; draft: string | null }>('SELECT spec, draft FROM services')
        .flatMap((r) =>
          [r.spec, r.draft].flatMap((j) =>
            j ? Object.values((JSON.parse(j) as ServiceSpec).variables).map((v) => v.value) : [],
          ),
        ),
      ...db
        .all<{ shared_vars: string }>('SELECT shared_vars FROM projects')
        .flatMap((r) => Object.values(JSON.parse(r.shared_vars) as Variables).map((v) => v.value)),
    ]
    expect(sealedValues.length).toBeGreaterThan(5)
    for (const projectId of [shop, blog]) {
      const json = JSON.stringify(await api.variables.suggestions({ projectId }))
      for (const v of [...Object.values(VALUES), ...sealedValues]) expect(json).not.toContain(v)
      expect(json).not.toContain('v1.')
    }
    expect(opened).toBe(0)
  })

  it('leaves out a service staged for deletion as a reference, but counts its names', async () => {
    const { shop } = server()
    service(shop, 'old', { spec: spec(vars({ LEGACY_FLAG: { value: '1' } })), pendingDelete: 1 })
    const s = await api.variables.suggestions({ projectId: shop })
    expect(s.services.map((x) => x.slug)).toEqual(['api', 'db'])
    expect(s.names).toContainEqual({ name: 'LEGACY_FLAG', services: 1, shared: 0 })
  })

  it('reads past a row it cannot read: no names from it, its applied ones when only its staged settings are broken', async () => {
    const { shop } = server()
    service(shop, 'broken', { spec: '{"variables": {"LOST":' })
    service(shop, 'halfway', { spec: spec(vars({ KEPT: { value: 'x' } })), draft: 'not json' })
    // a name the editor would refuse never comes back
    service(shop, 'odd', {
      spec: '{"variables": {"1BAD": {"value": "x"}, "__proto__": {"value": "x"}, "GOOD": {"value": "x"}}}',
    })
    const s = await api.variables.suggestions({ projectId: shop })
    expect(s.services.map((x) => [x.slug, x.variables])).toEqual([
      ['api', ['DATABASE_URL', 'SESSION_SECRET']],
      ['db', ['POSTGRES_PASSWORD', 'POSTGRES_USER']],
      ['halfway', ['KEPT']],
      ['odd', ['GOOD']],
    ])
    const names = s.names.map((n) => n.name)
    expect(names).toContain('KEPT')
    expect(names).not.toContain('LOST')
    expect(names).not.toContain('1BAD')
  })

  it('sends at most MAX_NAMES names', () => {
    const many = Object.fromEntries(
      Array.from({ length: MAX_NAMES + 5 }, (_, i) => [
        `NAME_${i}`,
        { value: 'x', secret: false, buildArg: false },
      ]),
    )
    const id = project('big', { shared: many })
    expect(variableSuggestions(app, id)?.names).toHaveLength(MAX_NAMES)
  })

  it('refuses a project that is not there', async () => {
    server()
    await expect(api.variables.suggestions({ projectId: 'prj_missing' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    } satisfies Partial<TRPCError>)
  })
})
