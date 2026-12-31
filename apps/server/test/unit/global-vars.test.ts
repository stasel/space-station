import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type Mount } from '@space-station/shared'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import type { Change } from '#/bus.ts'
import { deploymentSecrets } from '#/core/env.ts'
import { globalSecrets, loadGlobalVars } from '#/core/global-vars.ts'
import {
  type DeploymentRow,
  deploymentSettings,
  deploymentSpec,
  getProject,
  getService,
  listServices,
} from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { derivedRedeploys } from '#/engine/apply.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// Server-wide variables (Settings → Variables, core/global-vars.ts): the editor's global target, where they are used,
// what references to them resolve to, and the redeploys and log redaction that follow a change. A throwaway
// database; no Docker.

const dir = mkdtempSync(join(tmpdir(), 'panel-global-vars-'))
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
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
const db = new Db(join(dir, 'space-station.db'))
const box = new SecretBox(randomBytes(32))
const changes: Change[] = []
const app = {
  cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443 },
  log: quiet,
  db,
  box,
  bus: { change: (c: Change) => changes.push(c) },
  settings: new Settings(db),
  docker: { conn: null },
  instanceId: 'global-vars',
  engine: { status: () => ({ status: 'online', active: null, container: null }) },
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
const GLOBAL = { kind: 'global' as const }

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

afterEach(() => {
  app.settings.set('globalVars', {})
  changes.length = 0
})

let n = 0
const plain = (vars: Record<string, string>) =>
  Object.fromEntries(Object.entries(vars).map(([k, value]) => [k, { value, secret: false, buildArg: false }]))

/**
 * A project with one service `api` whose applied settings have `variables`, deployed with `deployedEnv` when given,
 * and the project's shared variables.
 */
function fixture(
  variables: Record<string, string>,
  opts: {
    deployedEnv?: Record<string, string>
    /** How the deployment came about, and when (ms). */
    trigger?: 'apply' | 'rollback'
    deployedAt?: number
    shared?: Record<string, string>
    draft?: Record<string, string>
    /** The image name and mounts as written, and what the deployment resolved them to. */
    image?: string
    mounts?: Mount[]
    deployed?: { imageRef: string; mounts: Mount[]; repoDigest?: string }
  } = {},
) {
  n++
  const projectId = `prj_gv_${String(n).padStart(6, '0')}`
  const serviceId = `svc_gv_${String(n).padStart(6, '0')}`
  db.run(
    'INSERT INTO projects (id, slug, name, shared_vars, created_at, updated_at) VALUES (:id, :s, :s, :v, 1, 1)',
    { id: projectId, s: `gv${n}`, v: storeVars(box, plain(opts.shared ?? {})) },
  )
  const spec = {
    ...defaultSpec({ type: 'image', image: opts.image ?? 'nginx:1' }),
    variables: plain(variables),
    mounts: opts.mounts ?? [],
  }
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, draft, created_at, updated_at)
     VALUES (:id, :p, 'api', 'api', :spec, :draft, 1, 1)`,
    {
      id: serviceId,
      p: projectId,
      spec: storeSpec(box, spec),
      draft: opts.draft ? storeSpec(box, { ...spec, variables: plain(opts.draft) }) : null,
    },
  )
  if (opts.deployedEnv) {
    const deploymentId = `dep_gv_${String(n).padStart(6, '0')}`
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, image_ref, repo_digest, mounts,
         container_name, created_at)
       VALUES (:id, :s, 1, 'active', :trigger, :spec, :env, :ref, :digest, :mounts, 'c', :at)`,
      {
        id: deploymentId,
        ref: opts.deployed?.imageRef ?? 'nginx:1',
        digest: opts.deployed?.repoDigest ?? null,
        mounts: opts.deployed ? JSON.stringify(opts.deployed.mounts) : null,
        s: serviceId,
        trigger: opts.trigger ?? 'apply',
        at: opts.deployedAt ?? 1,
        spec: storeSpec(box, spec),
        env: box.seal(JSON.stringify(opts.deployedEnv)),
      },
    )
    db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: deploymentId, s: serviceId })
  }
  return { projectId, serviceId, slug: `gv${n}` }
}

describe('the server-wide variables editor', () => {
  it('saves at once, sealed, with no staged state, and audits the names that changed but never a value', async () => {
    await api.variables.upsert({ target: GLOBAL, key: 'TZ', value: 'Europe/Amsterdam' })
    await api.variables.upsert({ target: GLOBAL, key: 'TOKEN', value: 's3cret-value', secret: true })
    expect(await api.variables.list({ target: GLOBAL })).toMatchObject([
      { key: 'TOKEN', value: null, secret: true, state: null },
      { key: 'TZ', value: 'Europe/Amsterdam', secret: false, state: null },
    ])
    expect(loadGlobalVars(app).TZ?.value).toBe('Europe/Amsterdam')
    // sealed in the settings, like every stored variable value
    const stored =
      db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'globalVars'")?.value ?? ''
    expect(stored).not.toContain('Europe/Amsterdam')
    expect(stored).not.toContain('s3cret-value')
    expect(changes).toContainEqual({ kind: 'variables' })

    expect(await api.variables.reveal({ target: GLOBAL, key: 'TOKEN' })).toEqual({ value: 's3cret-value' })
    // hovering a reference shows a plain value, never a secret one
    expect(await api.variables.resolve({ target: GLOBAL, texts: ['${{TZ}}', '${{global.TOKEN}}'] })).toEqual([
      { value: 'Europe/Amsterdam', secret: false, errors: [] },
      { value: null, secret: true, errors: [] },
    ])
    // copied without being shown, and prefilled in the edit dialog: recorded with what it was fetched for
    await api.variables.reveal({ target: GLOBAL, key: 'TOKEN', purpose: 'copy' })
    await api.variables.reveal({ target: GLOBAL, key: 'TOKEN', purpose: 'edit' })
    const audit = db.all<{ action: string; target: string; detail: string }>(
      "SELECT action, target, detail FROM audit_log WHERE action LIKE 'variables.%' ORDER BY id",
    )
    expect(audit.map((a) => [a.action, a.target, a.detail])).toEqual([
      ['variables.global.save', 'TZ', ''],
      ['variables.global.save', 'TOKEN', ''],
      ['variables.reveal', 'server-wide:TOKEN', 'reveal'],
      ['variables.reveal', 'server-wide:TOKEN', 'copy'],
      ['variables.reveal', 'server-wide:TOKEN', 'edit'],
    ])
    expect(JSON.stringify(db.all('SELECT * FROM audit_log'))).not.toContain('s3cret-value')

    await api.variables.remove({ target: GLOBAL, key: 'TOKEN' })
    expect((await api.variables.list({ target: GLOBAL })).map((r) => r.key)).toEqual(['TZ'])
  })

  it('writes down which images were deployed under a name one made secret, before it goes', async () => {
    await api.variables.upsert({ target: GLOBAL, key: 'TAG', value: 's3cr3t', secret: true })
    const written = 'quay.io/acme/app:${{global.TAG}}'
    const { serviceId } = fixture({}, { deployedEnv: {}, image: written })
    db.run("UPDATE deployments SET image_id = 'sha256:a' WHERE service_id = :s", { s: serviceId })
    db.run(
      `INSERT INTO tracked_images (image_id, ref, kind, first_seen_at)
       VALUES ('sha256:a', 'quay.io/acme/app:s3cr3t', 'pulled', 1)`,
    )
    // its settings name another image since, so nothing uses the variable any more
    db.run('UPDATE services SET spec = :spec WHERE id = :s', {
      s: serviceId,
      spec: storeSpec(box, defaultSpec({ type: 'image', image: 'nginx:1' })),
    })
    await api.variables.remove({ target: GLOBAL, key: 'TAG' })
    expect(loadGlobalVars(app)).toEqual({})
    expect(db.all('SELECT written FROM tracked_images')).toEqual([{ written }])
  })

  it('takes a pasted .env file, keeping secrets it leaves out', async () => {
    await api.variables.upsert({ target: GLOBAL, key: 'KEY', value: 'k', secret: true })
    const raw = await api.variables.raw({ target: GLOBAL })
    expect(raw).toMatchObject({ text: '', secrets: ['KEY'] })
    await api.variables.saveRaw({
      target: GLOBAL,
      text: 'TZ=Europe/Amsterdam\nPUID=1000\nPGID=1000\n',
      base: raw.base,
    })
    expect(Object.keys(loadGlobalVars(app)).sort()).toEqual(['KEY', 'PGID', 'PUID', 'TZ'])
  })

  it("refuses a reference to a project's shared variable, and saves nothing", async () => {
    await expect(
      api.variables.upsert({ target: GLOBAL, key: 'ZONE', value: '${{shared.TZ}}' }),
    ).rejects.toThrow("ZONE: ${{shared.TZ}} is a project's shared variable; use another server-wide one")
    expect(loadGlobalVars(app)).toEqual({})
  })

  it('suggests the server-wide names to every project, and only them in their own editor', async () => {
    const { projectId } = fixture({ X: '1' }, { shared: { REGION: 'eu' } })
    await api.variables.saveRaw({
      target: GLOBAL,
      text: 'TZ=Europe/Amsterdam\nPUID=1000\n',
      base: (await api.variables.raw({ target: GLOBAL })).base,
    })
    expect(await api.variables.suggestions({ projectId })).toMatchObject({
      global: ['PUID', 'TZ'],
      shared: ['REGION'],
      services: [{ slug: 'api' }],
    })
    expect(await api.variables.suggestions({})).toMatchObject({
      global: ['PUID', 'TZ'],
      shared: [],
      services: [],
    })
  })
})

describe('server-wide variables in use', () => {
  it('lists the services and shared variables that reference each one, staged edits included', async () => {
    const a = fixture({ TZ: '${{global.TZ}}', OWNER: '${{global.PUID}}:${{global.PGID}}' })
    const b = fixture(
      { X: '1' },
      { shared: { ZONE: 'tz=${{global.TZ}}' }, draft: { X: '1', ID: '${{global.PUID}}' } },
    )
    const uses = await api.variables.globalUses()
    expect(uses.TZ).toEqual([
      {
        projectId: a.projectId,
        projectSlug: a.slug,
        serviceId: a.serviceId,
        serviceSlug: 'api',
        keys: ['TZ'],
      },
      { projectId: b.projectId, projectSlug: b.slug, serviceId: null, serviceSlug: null, keys: ['ZONE'] },
    ])
    expect(uses.PUID?.map((u) => [u.projectSlug, u.serviceSlug, u.keys])).toEqual([
      [a.slug, 'api', ['OWNER']],
      [b.slug, 'api', ['ID']],
    ])
    expect(uses.PGID).toHaveLength(1)
  })

  it('marks a deployed service for a redeploy once a server-wide value it references changes', async () => {
    app.settings.set('globalVars', {})
    await api.variables.upsert({ target: GLOBAL, key: 'TZ', value: 'Europe/Amsterdam' })
    const { projectId, serviceId } = fixture(
      { TZ: '${{global.TZ}}' },
      { deployedEnv: { TZ: 'Europe/Amsterdam', SPACE_STATION_PROJECT: 'x' } },
    )
    const project = getProject(app, projectId)
    if (!project) throw new Error('no project')
    const redeploys = () => derivedRedeploys(app, project, listServices(app, projectId))
    // the built-ins differ from the fixture's, so compare only what the server-wide value changes
    const tz = () =>
      redeploys()
        .get(serviceId)
        ?.some((c) => c.label === 'TZ') ?? false
    expect(tz()).toBe(false)
    await api.variables.upsert({ target: GLOBAL, key: 'TZ', value: 'UTC' })
    expect(tz()).toBe(true)
  })

  it('marks a service for a redeploy once a server-wide value its image name or a mount uses changes', async () => {
    await api.variables.upsert({ target: GLOBAL, key: 'NGINX_VERSION', value: '1.27' })
    await api.variables.upsert({ target: GLOBAL, key: 'STORAGE_ROOT', value: '/storage' })
    const mounts: Mount[] = [
      { type: 'bind', source: '${{global.STORAGE_ROOT}}/media', target: '/media', readOnly: false },
    ]
    const { projectId, serviceId } = fixture(
      {},
      {
        deployedEnv: {},
        image: 'nginx:${{global.NGINX_VERSION}}',
        mounts,
        deployed: {
          imageRef: 'nginx:1.27',
          mounts: [{ type: 'bind', source: '/storage/media', target: '/media', readOnly: false }],
        },
      },
    )
    const project = getProject(app, projectId)
    if (!project) throw new Error('no project')
    const changes = () =>
      (derivedRedeploys(app, project, listServices(app, projectId)).get(serviceId) ?? []).filter(
        (c) => c.section !== 'variables',
      )
    expect(changes()).toEqual([])
    await api.variables.upsert({ target: GLOBAL, key: 'NGINX_VERSION', value: '1.28' })
    await api.variables.upsert({ target: GLOBAL, key: 'STORAGE_ROOT', value: '/mnt/big' })
    expect(changes()).toEqual([
      {
        section: 'source',
        label: 'Image',
        kind: 'changed',
        before: 'nginx:1.27',
        after: 'nginx:1.28',
        impact: 'restart',
      },
      {
        section: 'mounts',
        label: 'Host folder at /media',
        kind: 'changed',
        before: '/storage/media → /media',
        after: '/mnt/big/media → /media',
        impact: 'restart',
      },
    ])
    // used there, it counts as used: it cannot be removed while the settings name it
    const uses = await api.variables.globalUses()
    expect(uses.NGINX_VERSION?.map((u) => u.keys)).toEqual([['Image']])
    expect(uses.STORAGE_ROOT?.map((u) => u.keys)).toEqual([['Host folder at /media']])

    // the deployment runs what it resolved to, whatever the variables say now; its settings stay as written
    const svc = getService(app, serviceId)
    const dep = db.get<DeploymentRow>('SELECT * FROM deployments WHERE id = :id', {
      id: svc?.activeDeploymentId ?? '',
    })
    if (!dep) throw new Error('no deployment')
    expect(deploymentSpec(app, dep)).toMatchObject({
      source: { type: 'image', image: 'nginx:1.27' },
      mounts: [{ type: 'bind', source: '/storage/media', target: '/media' }],
    })
    expect(deploymentSettings(app, dep)).toMatchObject({
      source: { type: 'image', image: 'nginx:${{global.NGINX_VERSION}}' },
      mounts,
    })
  })

  it("runs a deployment of an earlier build with its spec's image and mounts: it stored no resolved ones", () => {
    const mounts: Mount[] = [{ type: 'volume', volume: 'data', target: '/data', readOnly: false }]
    const { serviceId } = fixture({}, { deployedEnv: {}, image: 'nginx:1', mounts })
    const svc = getService(app, serviceId)
    const dep = db.get<DeploymentRow>('SELECT * FROM deployments WHERE id = :id', {
      id: svc?.activeDeploymentId ?? '',
    })
    if (!dep) throw new Error('no deployment')
    expect(dep.mounts).toBeNull()
    expect(deploymentSpec(app, dep)).toMatchObject({ source: { image: 'nginx:1' }, mounts })
  })

  it('redeploys a rolled-back service once a server-wide value it reaches changes after the rollback', async () => {
    await api.variables.upsert({ target: GLOBAL, key: 'ZONE', value: 'Europe/Amsterdam' })
    await api.variables.upsert({ target: GLOBAL, key: 'TZ', value: '${{ZONE}}' })
    await api.variables.upsert({ target: GLOBAL, key: 'OTHER', value: 'x' })
    // a rollback that ran after those saves, with older values on purpose (a stale built-in)
    const { projectId, serviceId } = fixture(
      { TZ: '${{global.TZ}}' },
      {
        deployedEnv: { TZ: 'Europe/Amsterdam', SPACE_STATION_PROJECT: 'old' },
        trigger: 'rollback',
        deployedAt: Date.now() + 1,
      },
    )
    const project = getProject(app, projectId)
    if (!project) throw new Error('no project')
    const redeploys = () => derivedRedeploys(app, project, listServices(app, projectId)).get(serviceId)
    expect(redeploys()).toBeUndefined()
    await new Promise((r) => setTimeout(r, 5))
    // a global it does not reach changes nothing
    await api.variables.upsert({ target: GLOBAL, key: 'OTHER', value: 'y' })
    expect(redeploys()).toBeUndefined()
    // one it reaches through another global does
    await api.variables.upsert({ target: GLOBAL, key: 'ZONE', value: 'UTC' })
    expect(redeploys()?.map((c) => c.label)).toEqual(expect.arrayContaining(['TZ']))
  })

  it('refuses to remove or rename one that is still referenced, however it is removed', async () => {
    await api.variables.saveRaw({
      target: GLOBAL,
      text: 'HOME_TZ=UTC\nFREE=1\n',
      base: (await api.variables.raw({ target: GLOBAL })).base,
    })
    const { slug } = fixture({ X: '1' }, { shared: { ZONE: '${{global.HOME_TZ}}' } })
    const used = `HOME_TZ is used by ${slug}/shared\nRemove those references first.`
    await expect(api.variables.remove({ target: GLOBAL, key: 'HOME_TZ' })).rejects.toThrow(used)
    await expect(
      api.variables.upsert({ target: GLOBAL, key: 'TIMEZONE', previousKey: 'HOME_TZ', value: 'UTC' }),
    ).rejects.toThrow(used)
    await expect(
      api.variables.saveRaw({
        target: GLOBAL,
        text: 'FREE=1\n',
        base: (await api.variables.raw({ target: GLOBAL })).base,
      }),
    ).rejects.toThrow(used)
    expect(Object.keys(loadGlobalVars(app)).sort()).toEqual(['FREE', 'HOME_TZ'])
    // one nothing references goes
    await api.variables.remove({ target: GLOBAL, key: 'FREE' })
    expect(Object.keys(loadGlobalVars(app))).toEqual(['HOME_TZ'])
  })

  it('refuses to remove or rename one that another server-wide variable references', async () => {
    const save = async (text: string) =>
      api.variables.saveRaw({
        target: GLOBAL,
        text,
        base: (await api.variables.raw({ target: GLOBAL })).base,
      })
    await save(
      'HOST=example.com\nA.PORT=80\nURL=https://${{HOST}}:${{global.A.PORT}}/${{HOST}}\nLINK=${{URL}}\n',
    )
    const { slug } = fixture({ BASE: '${{global.URL}}' })
    const used = 'HOST is used by server-wide URL\nRemove those references first.'
    await expect(api.variables.remove({ target: GLOBAL, key: 'HOST' })).rejects.toThrow(used)
    await expect(
      api.variables.upsert({ target: GLOBAL, key: 'DOMAIN', previousKey: 'HOST', value: 'example.com' }),
    ).rejects.toThrow(used)
    await expect(
      save('A.PORT=80\nURL=https://${{HOST}}:${{global.A.PORT}}/\nLINK=${{URL}}\n'),
    ).rejects.toThrow(used)
    // a name with a dot, and one that both a project and another server-wide variable use
    await expect(api.variables.remove({ target: GLOBAL, key: 'A.PORT' })).rejects.toThrow(
      'A.PORT is used by server-wide URL',
    )
    await expect(api.variables.remove({ target: GLOBAL, key: 'URL' })).rejects.toThrow(
      `URL is used by ${slug}/api, server-wide LINK`,
    )
    expect(Object.keys(loadGlobalVars(app)).sort()).toEqual(['A.PORT', 'HOST', 'LINK', 'URL'])
    // renamed with its reference in one save, and removed with it, nothing breaks
    await save('DOMAIN=example.com\nURL=https://${{DOMAIN}}/\n')
    expect(Object.keys(loadGlobalVars(app)).sort()).toEqual(['DOMAIN', 'URL'])
  })

  it("never shows what a secret in an image name or a mount resolves to, in the review or a deployment's image", async () => {
    await api.variables.upsert({ target: GLOBAL, key: 'TAG', value: 'sekret-1', secret: true })
    await api.variables.upsert({ target: GLOBAL, key: 'ROOT', value: '/srv/hidden-old', secret: true })
    // a plain one that has the secret's value in it
    await api.variables.upsert({ target: GLOBAL, key: 'MEDIA', value: '${{ROOT}}/media' })
    const written: Mount[] = [
      { type: 'bind', source: '${{global.MEDIA}}', target: '/media', readOnly: false },
      { type: 'bind', source: '${{global.OPEN}}', target: '/open', readOnly: false },
    ]
    await api.variables.upsert({ target: GLOBAL, key: 'OPEN', value: '/srv/open-1' })
    const { projectId, serviceId } = fixture(
      {},
      {
        deployedEnv: {},
        image: 'nginx:${{global.TAG}}',
        mounts: written,
        deployed: {
          imageRef: 'nginx:sekret-1',
          mounts: [
            { type: 'bind', source: '/srv/hidden-old/media', target: '/media', readOnly: false },
            { type: 'bind', source: '/srv/open-1', target: '/open', readOnly: false },
          ],
        },
      },
    )
    await api.variables.upsert({ target: GLOBAL, key: 'TAG', value: 'sekret-2', secret: true })
    await api.variables.upsert({ target: GLOBAL, key: 'ROOT', value: '/srv/hidden-new', secret: true })
    await api.variables.upsert({ target: GLOBAL, key: 'OPEN', value: '/srv/open-2' })
    const summary = await api.changes.summary({ projectId })
    expect(JSON.stringify(summary)).not.toMatch(/sekret|hidden/)
    const masked = { kind: 'changed', before: null, after: 'resolved value changes', secret: true }
    expect(summary.items[0]?.changes.filter((c) => c.section !== 'variables')).toEqual([
      { section: 'source', label: 'Image', impact: 'restart', ...masked },
      { section: 'mounts', label: 'Host folder at /media', impact: 'restart', ...masked },
      {
        section: 'mounts',
        label: 'Host folder at /open',
        kind: 'changed',
        before: '/srv/open-1 → /open',
        after: '/srv/open-2 → /open',
        impact: 'restart',
      },
    ])

    // its deployments and its page name the image as written
    const [dep] = await api.deployments.list({ serviceId })
    expect(dep).toMatchObject({ imageRef: null, source: 'nginx:${{global.TAG}}' })
    expect((await api.deployments.get({ id: dep?.id ?? '' })).imageRef).toBeNull()
    expect((await api.services.get({ id: serviceId })).activeDeployment?.imageRef).toBeNull()
    // made plain, it is no secret any more
    await api.variables.upsert({ target: GLOBAL, key: 'TAG', value: 'sekret-2' })
    expect((await api.deployments.list({ serviceId }))[0]?.imageRef).toBe('nginx:sekret-1')
  })

  it('sends only the digest of a pulled image whose repository has a secret in its name', async () => {
    await api.variables.upsert({ target: GLOBAL, key: 'REG', value: 'registry.hidden', secret: true })
    const digest = `@sha256:${'a'.repeat(64)}`
    const { serviceId } = fixture(
      {},
      {
        deployedEnv: {},
        image: '${{global.REG}}/app:1',
        deployed: {
          imageRef: 'registry.hidden/app:1',
          repoDigest: `registry.hidden/app${digest}`,
          mounts: [],
        },
      },
    )
    const read = async () => {
      const [dep] = await api.deployments.list({ serviceId })
      return [
        dep,
        await api.deployments.get({ id: dep?.id ?? '' }),
        (await api.services.get({ id: serviceId })).activeDeployment,
      ]
    }
    const hidden = await read()
    expect(JSON.stringify(hidden)).not.toContain('registry.hidden')
    expect(hidden.map((d) => d?.repoDigest)).toEqual([digest, digest, digest])
    // made plain, it is no secret any more
    await api.variables.upsert({ target: GLOBAL, key: 'REG', value: 'registry.hidden' })
    expect((await read()).map((d) => d?.repoDigest)).toEqual(Array(3).fill(`registry.hidden/app${digest}`))
  })

  it('hides what a mount had from a secret that a staged edit makes plain', async () => {
    const { projectId } = fixture(
      {},
      {
        deployedEnv: {},
        mounts: [{ type: 'bind', source: '${{shared.ROOT}}', target: '/data', readOnly: false }],
        deployed: {
          imageRef: 'nginx:1',
          mounts: [{ type: 'bind', source: '/srv/hidden', target: '/data', readOnly: false }],
        },
      },
    )
    db.run('UPDATE projects SET shared_vars = :v WHERE id = :id', {
      v: storeVars(box, { ROOT: { value: '/srv/hidden', secret: true, buildArg: false } }),
      id: projectId,
    })
    await api.variables.upsert({ target: { kind: 'shared', projectId }, key: 'ROOT', value: '/srv/open' })
    const summary = await api.changes.summary({ projectId })
    expect(JSON.stringify(summary)).not.toContain('hidden')
    expect(summary.items[0]?.changes.filter((c) => c.section === 'mounts')).toMatchObject([
      { before: null, after: 'resolved value changes', secret: true },
    ])
  })

  it('warns about a mount that reaches a secret by its text as written', async () => {
    await api.variables.upsert({ target: GLOBAL, key: 'CONF', value: '/etc/hidden', secret: true })
    await api.variables.upsert({ target: GLOBAL, key: 'RUN', value: '/srv/hidden-run', secret: true })
    // a plain one that has the secret's value in it
    await api.variables.upsert({ target: GLOBAL, key: 'SOCKET', value: '${{RUN}}/docker.sock' })
    await api.variables.upsert({ target: GLOBAL, key: 'DATA', value: 'hidden-data', secret: true })
    await api.variables.upsert({ target: GLOBAL, key: 'OPEN', value: '/etc/open' })
    const bind = (source: string, target: string): Mount => ({
      type: 'bind',
      source,
      target,
      readOnly: false,
    })
    const data: Mount = { type: 'volume', volume: '${{global.DATA}}', target: '/data', readOnly: false }
    const { projectId } = fixture(
      {},
      { mounts: [bind('${{global.CONF}}', '/conf'), data], draft: { A: '1' } },
    )
    await api.services.create({
      projectId,
      name: 'web',
      source: { type: 'image', image: 'nginx:1' },
      mounts: [
        bind('${{global.CONF}}/app', '/conf'),
        bind('${{global.SOCKET}}', '/docker.sock'),
        bind('${{global.OPEN}}', '/open'),
        data,
      ],
    })
    const summary = await api.changes.summary({ projectId })
    expect(JSON.stringify(summary)).not.toContain('hidden')
    const warnings = (slug: string) =>
      summary.items.find((i) => i.slug === slug)?.warnings.map((w) => w.message)
    expect(warnings('web')).toEqual([
      '${{global.CONF}}/app is a sensitive host path',
      '${{global.SOCKET}} is the Docker socket: the container can control Docker and is root-equivalent on the host',
      // one that reaches no secret, as it resolves
      '/etc/open is a sensitive host path',
      'Volume ${{global.DATA}} is also mounted by api: they read and write the same files',
    ])
    // what its applied settings had is not warned about again, only that web shares the volume now
    expect(warnings('api')).toEqual([
      'Volume ${{global.DATA}} is also mounted by web: they read and write the same files',
    ])
  })

  it('names no secret value in the error of a path or an image name it does not fit', async () => {
    await api.variables.upsert({ target: GLOBAL, key: 'PASS', value: 'hunter2-secret', secret: true })
    const { projectId } = fixture(
      {},
      {
        deployedEnv: {},
        mounts: [{ type: 'bind', source: '${{global.PASS}}', target: '/data', readOnly: false }],
      },
    )
    const summary = await api.changes.summary({ projectId })
    expect(JSON.stringify(summary)).not.toContain('hunter2')
    expect(JSON.stringify(summary)).toContain(
      '${{global.PASS}} resolves to a secret value: Use an absolute path starting with /',
    )
  })

  it('keeps a secret server-wide value out of every deployment log, as written and as resolved', async () => {
    await api.variables.upsert({ target: GLOBAL, key: 'PASS', value: 'hunter2-long', secret: true })
    await api.variables.upsert({ target: GLOBAL, key: 'URL', value: 'db://u:${{PASS}}@db', secret: true })
    expect(globalSecrets(app).sort()).toEqual([
      'db://u:${{PASS}}@db',
      'db://u:hunter2-long@db',
      'hunter2-long',
    ])
    const { projectId } = fixture({ X: '1' })
    const project = getProject(app, projectId)
    if (!project) throw new Error('no project')
    const services = listServices(app, projectId)
    const spec = services[0]?.spec
    if (!spec) throw new Error('no spec')
    expect(deploymentSecrets(app, project, services[0]?.slug ?? '', services, spec, {})).toEqual(
      expect.arrayContaining(['hunter2-long', 'db://u:hunter2-long@db']),
    )
  })
})
