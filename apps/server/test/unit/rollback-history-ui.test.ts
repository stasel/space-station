import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, SECRET_MASK, type ServiceSpec, type Variables } from '@space-station/shared'
import { afterAll, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// The deployment history as the browser sees it: a deployment's settings diff hides the variables that are secret
// now, and a rollback preview says how the rollback replaces the container. A throwaway database, no Docker: the
// engine only knows the container states the tests set.

const dir = mkdtempSync(join(tmpdir(), 'panel-rollback-history-ui-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => quiet }
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
const db = new Db(join(dir, 'space-station.db'))
afterAll(() => db.close())
const box = new SecretBox(randomBytes(32))
/** Container id → its state, as the engine's ContainerStates knows it. */
const states = new Map<string, string>()
const app = {
  cfg: { dataDir: dir },
  log: quiet,
  db,
  box,
  bus: { change() {} },
  settings: { get: () => null },
  docker: { get: () => ({ docker: null }) },
  instanceId: 'rollback-history-ui',
  engine: {
    states: {
      get: (id: string | null | undefined) => {
        const state = id ? states.get(id) : undefined
        return state ? { id, state } : null
      },
    },
  },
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

const vars = (v: Record<string, { value: string; secret?: boolean }>): Variables =>
  Object.fromEntries(
    Object.entries(v).map(([k, x]) => [k, { value: x.value, secret: !!x.secret, buildArg: false }]),
  )
const base = defaultSpec({ type: 'image', image: 'nginx:1' })
const withVars = (
  v: Record<string, { value: string; secret?: boolean }>,
  more: Partial<ServiceSpec> = {},
) => ({
  ...base,
  ...more,
  variables: vars(v),
})

let n = 0
/** A service with its applied settings (`spec`), staged ones (`draft`) and the project's shared variables. */
function service(spec: ServiceSpec, opts: { draft?: ServiceSpec; shared?: Variables } = {}) {
  n++
  const projectId = `prj_rhu_${String(n).padStart(6, '0')}`
  const serviceId = `svc_rhu_${String(n).padStart(6, '0')}`
  const t = Date.now()
  db.run(
    'INSERT INTO projects (id, slug, name, shared_vars, created_at, updated_at) VALUES (:id, :slug, :slug, :sv, :t, :t)',
    { id: projectId, slug: `rhu${n}`, sv: storeVars(box, opts.shared ?? {}), t },
  )
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, draft, created_at, updated_at)
     VALUES (:id, :p, 'api', 'api', :spec, :draft, :t, :t)`,
    {
      id: serviceId,
      p: projectId,
      spec: storeSpec(box, spec),
      draft: opts.draft ? storeSpec(box, opts.draft) : null,
      t,
    },
  )
  return serviceId
}
function deployment(
  serviceId: string,
  seq: number,
  fields: { status: string; spec: ServiceSpec; env?: Record<string, string>; container_id?: string },
) {
  const id = `dep_rhu_${String(n).padStart(4, '0')}_${seq}`
  const row: Record<string, unknown> = {
    id,
    service_id: serviceId,
    seq,
    trigger: 'apply',
    spec: storeSpec(box, fields.spec),
    env: box.seal(JSON.stringify(fields.env ?? {})),
    status: fields.status,
    container_id: fields.container_id ?? null,
    created_at: Date.now(),
  }
  const keys = Object.keys(row)
  db.run(
    `INSERT INTO deployments (${keys.join(', ')}) VALUES (${keys.map((k) => `:${k}`).join(', ')})`,
    row as never,
  )
  if (fields.status === 'active')
    db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: id, s: serviceId })
  return id
}

describe('deployments.get: the changes of an earlier deployment', () => {
  it('hides the value of a variable made secret since, also inside other variables', async () => {
    // #2 added DB_PASSWORD as a plain variable; it was then made secret with its value kept, and deployed as #3
    const plain = withVars({
      GREETING: { value: 'hello' },
      DB_PASSWORD: { value: 'hunter2-plain-then' },
      DATABASE_URL: { value: 'postgres://u:hunter2-plain-then@db/app' },
    })
    const secret = withVars({
      GREETING: { value: 'hello' },
      DB_PASSWORD: { value: 'hunter2-plain-then', secret: true },
      DATABASE_URL: { value: 'postgres://u:hunter2-plain-then@db/app' },
    })
    const svc = service(secret)
    deployment(svc, 1, { status: 'superseded', spec: base })
    const two = deployment(svc, 2, { status: 'superseded', spec: plain })
    const three = deployment(svc, 3, { status: 'active', spec: secret })

    const got = await api.deployments.get({ id: two })
    expect(JSON.stringify(got)).not.toContain('hunter2-plain-then')
    const byLabel = new Map(got.changes.map((c) => [c.label, c]))
    expect(byLabel.get('DB_PASSWORD')).toMatchObject({ kind: 'added', after: SECRET_MASK, secret: true })
    expect(byLabel.get('DATABASE_URL')?.after).toMatch(/^postgres:\/\/u:•+@db\/app$/)
    // a plain variable still shows its value
    expect(byLabel.get('GREETING')).toMatchObject({ kind: 'added', after: 'hello' })

    // only the flag changed in #3: the change names the flags, not the value
    const flags = (await api.deployments.get({ id: three })).changes.find((c) => c.label === 'DB_PASSWORD')
    expect(flags).toMatchObject({ kind: 'changed', before: 'plain', after: 'secret', secret: true })
  })

  it('hides a variable that is secret in the staged settings only, and a changed value of one', async () => {
    const v1 = withVars({ API_TOKEN: { value: 'tok-first-value' } })
    const v2 = withVars({ API_TOKEN: { value: 'tok-second-value' } })
    const staged = withVars({ API_TOKEN: { value: 'tok-second-value', secret: true } })
    const svc = service(v2, { draft: staged })
    deployment(svc, 1, { status: 'superseded', spec: base })
    const two = deployment(svc, 2, { status: 'superseded', spec: v1 })
    const three = deployment(svc, 3, { status: 'active', spec: v2 })

    const added = (await api.deployments.get({ id: two })).changes.find((c) => c.label === 'API_TOKEN')
    expect(added).toMatchObject({ kind: 'added', before: null, after: SECRET_MASK, secret: true })
    const changed = (await api.deployments.get({ id: three })).changes.find((c) => c.label === 'API_TOKEN')
    expect(changed).toMatchObject({ kind: 'changed', before: SECRET_MASK, after: 'new value', secret: true })
    for (const id of [two, three])
      expect(JSON.stringify(await api.deployments.get({ id }))).not.toMatch(/tok-/)
  })

  it('hides a shared secret of today written into a setting of an older deployment', async () => {
    const cmd = (c: string) => withVars({}, { deploy: { ...base.deploy, command: ['sh', '-c', c] } })
    const svc = service(cmd('serve'), {
      shared: vars({ TOKEN: { value: 'shared-secret-now', secret: true } }),
    })
    deployment(svc, 1, { status: 'superseded', spec: cmd('serve') })
    const two = deployment(svc, 2, { status: 'active', spec: cmd('serve --token shared-secret-now') })
    const got = await api.deployments.get({ id: two })
    expect(got.changes).toHaveLength(1)
    expect(JSON.stringify(got)).not.toContain('shared-secret-now')
  })

  it('hides a password that is typed into the command too, the one before and the one after', async () => {
    const typed = (value: string) =>
      withVars(
        { PW: { value, secret: true } },
        { deploy: { ...base.deploy, command: ['redis-server', '--requirepass', value] } },
      )
    const svc = service(typed('new-swordfish'))
    deployment(svc, 1, { status: 'active', spec: typed('old-hunter2') })
    const two = deployment(svc, 2, { status: 'failed', spec: typed('new-swordfish') })
    const { changes } = await api.deployments.get({ id: two })
    expect(changes.find((c) => c.section === 'deploy')).toMatchObject({
      before: 'redis-server --requirepass ••••••',
      after: 'redis-server --requirepass ••••••',
    })
  })
})

describe('deployments.rollbackPreview: how the rollback replaces the container', () => {
  it('starts the new container first when the current one runs and the snapshot allows it', async () => {
    const spec = withVars({ GREETING: { value: 'hello' } })
    const svc = service(withVars({ GREETING: { value: 'bonjour' } }))
    const target = deployment(svc, 1, { status: 'superseded', spec })
    deployment(svc, 2, { status: 'active', spec: { ...spec }, container_id: 'c-rhu-start-first' })
    states.set('c-rhu-start-first', 'running')
    const preview = await api.deployments.rollbackPreview({ deploymentId: target })
    expect(preview).toMatchObject({ strategy: 'start-first', running: true })
  })

  it('recreates when the current container holds devices, as the engine does', async () => {
    const spec = withVars({ GREETING: { value: 'hello' } })
    const current: ServiceSpec = {
      ...spec,
      advanced: {
        ...spec.advanced,
        devices: [{ hostPath: '/dev/ttyUSB0', containerPath: '/dev/ttyUSB0', permissions: 'rwm' }],
      },
    }
    const svc = service(current)
    const target = deployment(svc, 1, { status: 'superseded', spec })
    deployment(svc, 2, { status: 'active', spec: current, container_id: 'c-rhu-devices' })
    states.set('c-rhu-devices', 'running')
    const preview = await api.deployments.rollbackPreview({ deploymentId: target })
    expect(preview).toMatchObject({ strategy: 'recreate', running: true })
  })

  it('recreates when the snapshot mounts a volume or publishes a host port, even for changes that apply live', async () => {
    const current = withVars({}, { deploy: { ...base.deploy, restartPolicy: 'always' } })
    const withMount: ServiceSpec = {
      ...base,
      mounts: [{ type: 'volume', volume: 'data', target: '/data', readOnly: false }],
    }
    const svc = service(current)
    const target = deployment(svc, 1, { status: 'superseded', spec: withMount })
    deployment(svc, 2, { status: 'active', spec: current, container_id: 'c-rhu-recreate' })
    states.set('c-rhu-recreate', 'running')
    const preview = await api.deployments.rollbackPreview({ deploymentId: target })
    expect(preview).toMatchObject({ strategy: 'recreate', running: true })
    // the restart policy would apply live in an apply; a rollback replaces the container
    expect(preview.changes.map((c) => c.label)).toContain('Restart policy')
  })

  it('recreates, with nothing to stop, when the current container does not run', async () => {
    const spec = withVars({ GREETING: { value: 'hello' } })
    const svc = service(spec)
    const target = deployment(svc, 1, { status: 'superseded', spec })
    deployment(svc, 2, { status: 'active', spec, container_id: 'c-rhu-exited' })
    states.set('c-rhu-exited', 'exited')
    expect(await api.deployments.rollbackPreview({ deploymentId: target })).toMatchObject({
      strategy: 'recreate',
      running: false,
    })
  })

  it("hides the snapshot's value of a variable that is secret now", async () => {
    const svc = service(withVars({ DB_PASSWORD: { value: 'rotated-secret-now', secret: true } }))
    const target = deployment(svc, 1, {
      status: 'superseded',
      spec: withVars({ DB_PASSWORD: { value: 'plain-value-back-then' } }),
    })
    const preview = await api.deployments.rollbackPreview({ deploymentId: target })
    expect(preview.changes.find((c) => c.label === 'DB_PASSWORD')).toMatchObject({
      kind: 'changed',
      before: SECRET_MASK,
      after: 'new value',
      secret: true,
    })
    const text = JSON.stringify(preview)
    for (const v of ['rotated-secret-now', 'plain-value-back-then']) expect(text).not.toContain(v)
  })
})
