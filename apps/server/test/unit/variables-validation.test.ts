import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec } from '@space-station/shared'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { getService, listAllServices, listServices } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// A throwaway panel database: no Docker, no HTTP, only the routers and records.
const dir = mkdtempSync(join(tmpdir(), 'panel-variables-validation-'))
const logged: string[] = []
const log = {
  info() {},
  warn() {},
  debug() {},
  trace() {},
  fatal() {},
  error(_obj: unknown, msg: string) {
    logged.push(msg)
  },
  child() {
    return log
  },
}
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), log as never)
const db = new Db(join(dir, 'space-station.db'))
const box = new SecretBox(randomBytes(32))
const app = {
  cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443 },
  log,
  db,
  box,
  bus: { change() {} },
  settings: { get: () => null },
  docker: { conn: null },
  instanceId: 'variables-validation',
  engine: { status: () => ({ status: 'online', active: null, container: null }), deleting: () => false },
} as unknown as App
const api = appRouter.createCaller({
  app,
  user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
  token: 't',
  ip: '127.0.0.1',
  userAgent: 'test',
  secure: false,
  // an HTTP request (queries and mutations never go over the WebSocket)
  reply: {} as never,
})

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

let n = 0
/** A project with one applied service, as after a deploy. */
function fixture(variables: Record<string, { value: string; secret?: boolean }> = {}) {
  n++
  const projectId = `prj_vv_${String(n).padStart(6, '0')}`
  const serviceId = `svc_vv_${String(n).padStart(6, '0')}`
  const t = Date.now()
  db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, :t, :t)', {
    id: projectId,
    slug: `vv${n}`,
    t,
  })
  const spec = {
    ...defaultSpec({ type: 'image', image: 'nginx:1' }),
    variables: Object.fromEntries(
      Object.entries(variables).map(([k, v]) => [k, { value: v.value, secret: !!v.secret, buildArg: false }]),
    ),
  }
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, created_at, updated_at)
     VALUES (:id, :p, 'api', 'api', :spec, :t, :t)`,
    { id: serviceId, p: projectId, spec: storeSpec(box, spec), t },
  )
  return { projectId, slug: `vv${n}`, serviceId, target: { kind: 'service' as const, serviceId } }
}

beforeEach(() => {
  logged.length = 0
})

describe('long variable values', () => {
  it('stores and reads back a 60,000-character value and a long CJK value', async () => {
    const f = fixture()
    const ascii = 'a'.repeat(60_000)
    const cjk = '漢'.repeat(20_000)
    await api.variables.upsert({ target: f.target, key: 'BUNDLE', value: ascii })
    await api.variables.upsert({ target: f.target, key: 'CJK', value: cjk, secret: true })
    expect(getService(app, f.serviceId)?.draft?.variables).toMatchObject({
      BUNDLE: { value: ascii },
      CJK: { value: cjk, secret: true },
    })
    expect((await api.variables.list({ target: f.target })).map((r) => r.key)).toEqual(['BUNDLE', 'CJK'])
    expect((await api.projects.list()).some((p) => p.slug === f.slug)).toBe(true)
    expect((await api.projects.get({ slug: f.slug })).stagedCount).toBe(2)
    expect((await api.variables.reveal({ target: f.target, key: 'CJK' })).value).toBe(cjk)
  })

  it('rejects over-long names and values from the raw editor with line numbers', async () => {
    const f = fixture({ A: { value: '1' } })
    const { base } = await api.variables.raw({ target: f.target })
    await expect(
      api.variables.saveRaw({ target: f.target, base, text: `A=1\nBIG=${'a'.repeat(70_000)}\n` }),
    ).rejects.toThrow('Line 2: Value of BIG is longer than 65,536 characters')
    await expect(
      api.variables.saveRaw({ target: f.target, base, text: `${'K'.repeat(300)}=x\n` }),
    ).rejects.toThrow(/Line 1: Variable name K+… is longer than 255 characters/)
    expect(getService(app, f.serviceId)?.draft).toBeNull()
    await api.projects.list()
  })

  it('applies the same limits to shared variables', async () => {
    const f = fixture()
    const target = { kind: 'shared' as const, projectId: f.projectId }
    const { base } = await api.variables.raw({ target })
    await expect(api.variables.saveRaw({ target, base, text: `BIG=${'a'.repeat(70_000)}` })).rejects.toThrow(
      /longer than 65,536/,
    )
    await expect(api.variables.upsert({ target, key: '__proto__', value: 'x' })).rejects.toThrow()
  })

  it('checks the whole set on every save, so an old over-long entry must be fixed first', async () => {
    const f = fixture()
    const target = { kind: 'shared' as const, projectId: f.projectId }
    // stored by the raw editor before it checked lengths (shared variables are not validated on load)
    db.run('UPDATE projects SET shared_vars_draft = :d WHERE id = :id', {
      d: storeVars(box, { BIG: { value: 'a'.repeat(70_000), secret: false, buildArg: false } }),
      id: f.projectId,
    })
    await expect(api.variables.upsert({ target, key: 'A', value: '1' })).rejects.toThrow(
      'BIG: the value is longer than 65,536 characters',
    )
    await api.variables.remove({ target, key: 'BIG' })
    await api.variables.upsert({ target, key: 'A', value: '1' })
    expect((await api.variables.list({ target })).map((r) => r.key)).toEqual(['A'])
  })

  it('validates the variables of a new service', async () => {
    const f = fixture()
    const create = (key: string, value: string) =>
      api.services.create({
        projectId: f.projectId,
        name: `svc ${key.length} ${value.length}`,
        source: { type: 'image', image: 'nginx:1' },
        variables: [{ key, value }],
      })
    await expect(create('K'.repeat(300), 'x')).rejects.toThrow()
    await expect(create('__proto__', 'x')).rejects.toThrow()
    await expect(create('BIG', 'a'.repeat(70_000))).rejects.toThrow()
    const { id } = await create('BIG', 'a'.repeat(60_000))
    expect(getService(app, id)?.draft?.variables.BIG?.value).toHaveLength(60_000)
  })
})

describe('unreadable rows', () => {
  it('ignore an unreadable draft (flagged) and let it be discarded', async () => {
    const f = fixture({ A: { value: '1' } })
    // written before names and values were validated on every path
    const bad = storeSpec(box, {
      ...defaultSpec({ type: 'image', image: 'nginx:1' }),
      variables: { ['K'.repeat(300)]: { value: 'x', secret: false, buildArg: false } },
    })
    db.run('UPDATE services SET draft = :d WHERE id = :id', { d: bad, id: f.serviceId })

    const svc = getService(app, f.serviceId)
    expect(svc?.draft).toBeNull()
    expect(svc?.draftError).toMatch(/variables/)
    expect(svc?.spec?.variables.A?.value).toBe('1')
    expect(logged).toEqual(['the staged settings of service api cannot be read'])
    expect(listServices(app, f.projectId)).toHaveLength(1)
    await api.projects.list()
    await api.projects.get({ slug: f.slug })
    await api.services.discard({ id: f.serviceId })
    expect(
      db.get<{ draft: string | null }>('SELECT draft FROM services WHERE id = :id', { id: f.serviceId }),
    ).toEqual({ draft: null })
    expect(getService(app, f.serviceId)?.draftError).toBeUndefined()
  })

  it('leave out a service whose applied settings cannot be read', async () => {
    const f = fixture()
    const other = fixture()
    db.run('UPDATE services SET spec = :s WHERE id = :id', { s: '{"source":42}', id: f.serviceId })
    expect(listServices(app, f.projectId)).toEqual([])
    expect(listAllServices(app).some((s) => s.id === other.serviceId)).toBe(true)
    expect(logged).toContain('the settings of service api cannot be read')
    await api.projects.list()
    await api.projects.get({ slug: other.slug })
    // a removal that has to know every user stops instead: the left-out service may use what it removes
    expect(() => listAllServices(app, { strict: true })).toThrow(
      'The settings of service api cannot be read, so Space station cannot tell what it uses',
    )
    await expect(api.volumes.delete({ volume: 'data', confirm: 'data' })).rejects.toThrow(
      'The settings of service api cannot be read',
    )
    db.run(`INSERT INTO networks (id, slug, created_at) VALUES ('net_vv_000001', 'vvshared', 1)`)
    await expect(api.networks.delete({ id: 'net_vv_000001' })).rejects.toThrow(
      'The settings of service api cannot be read',
    )
    expect(db.get('SELECT slug FROM networks WHERE id = :id', { id: 'net_vv_000001' })).toEqual({
      slug: 'vvshared',
    })
    db.run(`DELETE FROM networks WHERE id = 'net_vv_000001'`)
    db.run('DELETE FROM services WHERE id = :id', { id: f.serviceId })
  })
})

describe('variable names like Object.prototype members', () => {
  it('are ordinary names in the editor', async () => {
    const f = fixture()
    await expect(api.variables.upsert({ target: f.target, key: 'toString' })).rejects.toThrow('Enter a value')
    await api.variables.upsert({ target: f.target, key: 'A', value: '1' })
    await api.variables.upsert({ target: f.target, key: 'constructor', previousKey: 'A' })
    const rows = await api.variables.list({ target: f.target })
    expect(rows.map((r) => [r.key, r.value, r.state])).toEqual([['constructor', '1', 'added']])
    await expect(api.variables.reveal({ target: f.target, key: 'valueOf' })).rejects.toThrow(
      'No such variable',
    )
  })

  it('in a reference are reported as missing instead of breaking the project page', async () => {
    const f = fixture()
    await api.variables.upsert({ target: f.target, key: 'GREETING', value: 'Hello ${{ constructor }}' })
    const shared = { kind: 'shared' as const, projectId: f.projectId }
    await api.variables.upsert({ target: shared, key: 'S', value: '${{ toString }}' })
    await api.variables.upsert({ target: f.target, key: 'B', value: '${{shared.S}} ${{api.hasOwnProperty}}' })
    const summary = await api.changes.summary({ projectId: f.projectId })
    expect(summary.items[0]?.errors).toEqual([
      'GREETING: ${{constructor}} is not defined in this service',
      'B: ${{shared.toString}} is not defined in shared variables',
      'B: ${{hasOwnProperty}} is not defined in this service',
    ])
    expect((await api.projects.get({ slug: f.slug })).stagedErrors).toBe(3)
  })
})

describe('turning a secret into a plain variable', () => {
  it('keeps the stored value when none is sent, and takes a new one', async () => {
    const f = fixture({ DB_PASSWORD: { value: 'old-secret', secret: true } })
    const upsert = (value: string | undefined) =>
      api.variables.upsert({ target: f.target, key: 'DB_PASSWORD', value, secret: false })
    // the edit dialog prefills the value, so an untouched one is left out and kept
    await upsert(undefined)
    expect(getService(app, f.serviceId)?.draft?.variables.DB_PASSWORD).toEqual({
      value: 'old-secret',
      secret: false,
      buildArg: false,
    })
    await upsert('now-visible')
    expect(getService(app, f.serviceId)?.draft?.variables.DB_PASSWORD).toEqual({
      value: 'now-visible',
      secret: false,
      buildArg: false,
    })
  })
})

describe('the raw editor', () => {
  it('refuses a save based on a snapshot that changed since', async () => {
    const f = fixture({ A: { value: '1' }, LOG_LEVEL: { value: 'info' } })
    const loaded = await api.variables.raw({ target: f.target })
    expect(loaded.text).toBe('A=1\nLOG_LEVEL=info\n')
    // another tab adds a variable and turns LOG_LEVEL into a secret
    await api.variables.upsert({ target: f.target, key: 'FEATURE_X', value: '1' })
    await api.variables.upsert({ target: f.target, key: 'LOG_LEVEL', value: 'NEW-SECRET', secret: true })

    await expect(
      api.variables.saveRaw({ target: f.target, base: loaded.base, text: 'A=2\nLOG_LEVEL=info\n' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    const vars = getService(app, f.serviceId)?.draft?.variables
    expect(vars?.FEATURE_X?.value).toBe('1')
    expect(vars?.LOG_LEVEL).toMatchObject({ value: 'NEW-SECRET', secret: true })

    const fresh = await api.variables.raw({ target: f.target })
    expect(fresh.base).not.toBe(loaded.base)
    expect(fresh.secrets).toEqual(['LOG_LEVEL'])
    await api.variables.saveRaw({ target: f.target, base: fresh.base, text: `${fresh.text}A=2\n` })
    expect(getService(app, f.serviceId)?.draft?.variables.A?.value).toBe('2')
  })

  it('gives a secret set in the text the new value and keeps it secret', async () => {
    const f = fixture({ DB_PASSWORD: { value: 'old', secret: true }, A: { value: '1' } })
    const { base, text, secrets } = await api.variables.raw({ target: f.target })
    expect(text).not.toContain('old')
    expect(secrets).toEqual(['DB_PASSWORD'])
    await api.variables.saveRaw({ target: f.target, base, text: `${text}DB_PASSWORD=new\n` })
    expect(getService(app, f.serviceId)?.draft?.variables.DB_PASSWORD).toEqual({
      value: 'new',
      secret: true,
      buildArg: false,
    })
  })

  it("makes a new name that looks like a secret's a secret, and keeps the flag of one that is there", async () => {
    const f = fixture({ API_TOKEN: { value: 'plain-on-purpose' }, PLAN: { value: 'gold', secret: true } })
    const save = async (target: Parameters<typeof api.variables.raw>[0]['target'], text: string) =>
      api.variables.saveRaw({ target, base: (await api.variables.raw({ target })).base, text })
    const flags = async (target: Parameters<typeof api.variables.raw>[0]['target']) =>
      Object.fromEntries((await api.variables.list({ target })).map((r) => [r.key, r.secret]))

    await save(f.target, 'API_TOKEN=plain-on-purpose\nDB_PASSWORD=hunter2\nLOG=1\n')
    expect(await flags(f.target)).toEqual({ API_TOKEN: false, DB_PASSWORD: true, LOG: false, PLAN: true })
    // the new secret left the text, and reaches the browser no more
    expect(await api.variables.raw({ target: f.target })).toMatchObject({
      text: 'API_TOKEN=plain-on-purpose\nLOG=1\n',
      secrets: ['DB_PASSWORD', 'PLAN'],
    })

    // deployed ones staged as removed and pasted again are what they were
    await save(f.target, 'LOG=1\n')
    await api.variables.remove({ target: f.target, key: 'PLAN' })
    await save(f.target, 'LOG=1\nAPI_TOKEN=x\nPLAN=silver\n')
    expect(await flags(f.target)).toMatchObject({ API_TOKEN: false, PLAN: true })

    const shared = { kind: 'shared' as const, projectId: f.projectId }
    await save(shared, 'SMTP_PASS=s\nTZ=UTC\n')
    expect(await flags(shared)).toEqual({ SMTP_PASS: true, TZ: false })
  })
})

describe('revealing a secret', () => {
  it('is audited with the project of its service, as two projects can have a service of the same slug', async () => {
    const f = fixture({ DB_PASSWORD: { value: 'hunter2', secret: true } })
    await api.variables.reveal({ target: f.target, key: 'DB_PASSWORD' })
    expect(
      db.get<{ target: string }>(
        "SELECT target FROM audit_log WHERE action = 'variables.reveal' ORDER BY id DESC LIMIT 1",
      )?.target,
    ).toBe(`${f.slug}/api:DB_PASSWORD`)
  })
})

describe('removing a variable and undoing it', () => {
  const state = async (target: { kind: 'service'; serviceId: string }, key: string) =>
    (await api.variables.list({ target })).find((r) => r.key === key)?.state

  it('are idempotent, so a double click never reverses itself', async () => {
    const f = fixture({ SECRET_KEY: { value: 's', secret: true }, OTHER: { value: '1' } })
    await api.variables.remove({ target: f.target, key: 'SECRET_KEY' })
    await api.variables.remove({ target: f.target, key: 'SECRET_KEY' })
    expect(await state(f.target, 'SECRET_KEY')).toBe('removed')
    expect(Object.keys(getService(app, f.serviceId)?.draft?.variables ?? {})).toEqual(['OTHER'])

    await api.variables.restore({ target: f.target, key: 'SECRET_KEY' })
    await api.variables.restore({ target: f.target, key: 'SECRET_KEY' })
    expect(await state(f.target, 'SECRET_KEY')).toBeNull()
    expect(getService(app, f.serviceId)?.draft).toBeNull()
  })

  it('restore leaves a staged edit, and a variable that was never deployed, as they are', async () => {
    const f = fixture({ A: { value: '1' } })
    await api.variables.upsert({ target: f.target, key: 'A', value: '2' })
    await api.variables.restore({ target: f.target, key: 'A' })
    expect(getService(app, f.serviceId)?.draft?.variables.A?.value).toBe('2')
    await api.variables.upsert({ target: f.target, key: 'NEW', value: 'x' })
    await api.variables.remove({ target: f.target, key: 'NEW' })
    await api.variables.restore({ target: f.target, key: 'NEW' })
    expect((await api.variables.list({ target: f.target })).map((r) => r.key)).toEqual(['A'])
  })

  it('a key staged for removal can be added again with a new value', async () => {
    const f = fixture({ DATABASE_URL: { value: 'old' } })
    await api.variables.remove({ target: f.target, key: 'DATABASE_URL' })
    await api.variables.upsert({ target: f.target, key: 'DATABASE_URL', value: 'new', secret: true })
    expect(await state(f.target, 'DATABASE_URL')).toBe('changed')
    expect(getService(app, f.serviceId)?.draft?.variables.DATABASE_URL).toEqual({
      value: 'new',
      secret: true,
      buildArg: false,
    })
  })
})

describe('a reference to a service staged for deletion', () => {
  it('says that the service is not there, not that the key is missing in this service', async () => {
    const f = fixture()
    const dbId = `svc_vv_db${String(n).padStart(4, '0')}`
    const t = Date.now()
    db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, created_at, updated_at)
       VALUES (:id, :p, 'db', 'db', :spec, :t, :t)`,
      {
        id: dbId,
        p: f.projectId,
        spec: storeSpec(box, defaultSpec({ type: 'image', image: 'postgres:18' })),
        t,
      },
    )
    await api.variables.upsert({
      target: f.target,
      key: 'DATABASE_URL',
      value: 'postgres://u@${{db.SPACE_STATION_PRIVATE_DOMAIN}}/app',
    })
    expect((await api.changes.summary({ projectId: f.projectId })).items[0]?.errors).toEqual([])
    await api.services.stageDelete({ id: dbId, confirm: 'db' })
    const summary = await api.changes.summary({ projectId: f.projectId })
    expect(summary.items.find((i) => i.serviceId === f.serviceId)?.errors).toEqual([
      'DATABASE_URL: ${{db.SPACE_STATION_PRIVATE_DOMAIN}}: there is no service named db (it may be deleted or staged for deletion)',
    ])
  })
})

describe('resolving references for the editor', () => {
  it('resolves as the next deploy would, and never sends what reaches a secret', async () => {
    const f = fixture({ PORT: { value: '8080' }, PASS: { value: 'pw', secret: true } })
    const shared = { kind: 'shared' as const, projectId: f.projectId }
    await api.variables.upsert({ target: shared, key: 'HOST', value: 'db.internal' })
    await api.variables.upsert({ target: shared, key: 'DSN', value: 'postgres://u:${{api.PASS}}@${{HOST}}' })
    // staged, not applied: what the next deploy gets
    await api.variables.upsert({ target: f.target, key: 'PORT', value: '9090' })
    const r = await api.variables.resolve({
      target: f.target,
      texts: ['${{PORT}}', '${{PASS}}', '${{shared.DSN}}', '${{shared.HOST}}', '${{NOPE}}', 'plain'],
    })
    expect(r).toEqual([
      { value: '9090', secret: false, errors: [] },
      { value: null, secret: true, errors: [] },
      // a plain shared value that embeds a secret, through another reference
      { value: null, secret: true, errors: [] },
      { value: 'db.internal', secret: false, errors: [] },
      { value: '', secret: false, errors: ['${{NOPE}} is not defined in this service'] },
      { value: 'plain', secret: false, errors: [] },
    ])
    // in the shared scope a plain name is a shared variable
    expect(await api.variables.resolve({ target: shared, texts: ['${{HOST}}:${{api.PORT}}'] })).toEqual([
      { value: 'db.internal:9090', secret: false, errors: [] },
    ])
  })

  it('resolves for a service the New service dialog has not staged yet, with its secrets by name', async () => {
    const f = fixture({ PORT: { value: '8080' } })
    const draft = {
      kind: 'draft' as const,
      projectId: f.projectId,
      slug: 'web',
      values: { UPSTREAM: 'http://api:${{api.PORT}}' },
      secrets: ['TOKEN'],
    }
    expect(
      await api.variables.resolve({
        target: draft,
        texts: ['${{UPSTREAM}}', '${{TOKEN}}', '${{SPACE_STATION_SERVICE}}'],
      }),
    ).toEqual([
      { value: 'http://api:8080', secret: false, errors: [] },
      { value: null, secret: true, errors: [] },
      { value: 'web', secret: false, errors: [] },
    ])
  })
})
