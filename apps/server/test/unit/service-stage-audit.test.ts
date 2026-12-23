import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec } from '@space-station/shared'
import { afterAll, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { getProject, getService, saveDraft, saveSharedDraft } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// A service's staging steps are audited, as the user's actions they are (a service card's menu and the service sheet
// both run them): discarding its staged changes, staging its deletion and taking that back, and removing a service
// that was never deployed. A refused step writes nothing. So is the review's Discard of the staged shared variables,
// next to the services' own. Saving a service's name, icon and icon colour (services.rename) is audited too, by
// what changed, and a save that changes nothing writes nothing. A throwaway database; no Docker.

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
const dir = mkdtempSync(join(tmpdir(), 'panel-service-stage-audit-'))
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
const db = new Db(join(dir, 'space-station.db'))
const box = new SecretBox(randomBytes(32))
/** Services whose delete runs (Engine.deleting). */
const deleting = new Set<string>()
const app = {
  cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443 },
  log: quiet,
  db,
  box,
  bus: { change() {} },
  settings: { get: () => null },
  docker: { conn: null },
  instanceId: 'service-stage-audit',
  engine: {
    status: () => ({ status: 'online', active: null, container: null }),
    deleting: (id: string) => deleting.has(id),
  },
} as unknown as App
const api = appRouter.createCaller({
  app,
  user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
  token: 't',
  ip: '192.168.1.20',
  userAgent: 'test',
  secure: false,
  reply: {} as never,
})

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

const t = Date.now()
db.run(
  "INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_audit0001', 'shop', 'Shop', :t, :t)",
  {
    t,
  },
)
const spec = defaultSpec({ type: 'image', image: 'nginx:alpine' })
/** A service of the project: deployed (a spec) or never (a draft only). */
function service(id: string, slug: string, deployed: boolean): string {
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, created_at, updated_at)
     VALUES (:id, 'prj_audit0001', :slug, :slug, :spec, :t, :t)`,
    { id, slug, spec: deployed ? storeSpec(box, spec) : null, t },
  )
  if (!deployed) saveDraft(app, id, spec)
  return id
}

/** The newest audit entry, without its id and time. */
const last = () => {
  const [row] = listAudit(db, 1)
  if (!row) return undefined
  const { id: _id, at: _at, ...rest } = row
  return rest
}
const entry = (action: string, target: string, detail = '') => ({
  actor: 'admin',
  action,
  target,
  detail,
  ip: '192.168.1.20',
})

describe("a service's staging steps", () => {
  it('audits staging a deletion, with its volumes or not, and taking it back', async () => {
    const id = service('svc_audit0001', 'web', true)
    await api.services.stageDelete({ id, withVolumes: true, confirm: 'web' })
    expect(last()).toEqual(entry('service.stage_delete', 'shop/web', 'with its volumes'))
    await api.services.unstageDelete({ id })
    expect(last()).toEqual(entry('service.unstage_delete', 'shop/web'))
    await api.services.stageDelete({ id, withVolumes: false, confirm: 'web' })
    expect(last()).toEqual(entry('service.stage_delete', 'shop/web'))
    expect(getService(app, id)?.pendingDelete).toBe(1)
  })

  it('audits discarding staged changes', async () => {
    const id = service('svc_audit0002', 'api', true)
    saveDraft(app, id, { ...spec, source: { type: 'image', image: 'nginx:1.27' } })
    await api.services.discard({ id })
    expect(last()).toEqual(entry('service.discard', 'shop/api'))
    expect(getService(app, id)?.draft).toBeNull()
  })

  it('audits the removal of a service never deployed, by Delete… or by Discard', async () => {
    const deleted = service('svc_audit0003', 'cache', false)
    await api.services.stageDelete({ id: deleted, withVolumes: false, confirm: 'cache' })
    expect(last()).toEqual(entry('service.remove', 'shop/cache'))
    expect(getService(app, deleted)).toBeNull()

    const discarded = service('svc_audit0004', 'queue', false)
    await api.services.discard({ id: discarded })
    expect(last()).toEqual(entry('service.remove', 'shop/queue'))
    expect(getService(app, discarded)).toBeNull()
  })

  it('writes nothing for a deletion refused for its confirmation', async () => {
    const id = service('svc_audit0005', 'worker', true)
    const before = listAudit(db, 1)[0]?.id
    await expect(api.services.stageDelete({ id, withVolumes: false, confirm: 'wrong' })).rejects.toThrow(
      'Type worker to confirm',
    )
    expect(listAudit(db, 1)[0]?.id).toBe(before)
  })
})

describe('a service whose delete runs already', () => {
  it('refuses to take the deletion back, or to change it, and writes nothing', async () => {
    const id = service('svc_audit0010', 'old', true)
    await api.services.stageDelete({ id, withVolumes: true, confirm: 'old' })
    const before = listAudit(db, 1)[0]?.id
    deleting.add(id)
    const refused = 'This service is being deleted'
    await expect(api.services.unstageDelete({ id })).rejects.toThrow(refused)
    await expect(api.services.discard({ id })).rejects.toThrow(refused)
    await expect(api.services.stageDelete({ id, withVolumes: false, confirm: 'old' })).rejects.toThrow(
      refused,
    )
    expect(getService(app, id)?.pendingDelete).toBe(2)
    expect(listAudit(db, 1)[0]?.id).toBe(before)
    // a delete that failed leaves the service staged: it can be kept again
    deleting.delete(id)
    await api.services.unstageDelete({ id })
    expect(getService(app, id)?.pendingDelete).toBe(0)
  })

  it('is left alone when all staged changes are discarded', async () => {
    const going = service('svc_audit0011', 'going', true)
    const waiting = service('svc_audit0012', 'waiting', true)
    const fresh = service('svc_audit0013', 'fresh', false)
    await api.services.stageDelete({ id: going, withVolumes: false, confirm: 'going' })
    await api.services.stageDelete({ id: waiting, withVolumes: false, confirm: 'waiting' })
    deleting.add(going)
    await api.changes.discard({ projectId: 'prj_audit0001' })
    deleting.delete(going)
    expect(getService(app, going)?.pendingDelete).toBe(1)
    expect(getService(app, waiting)?.pendingDelete).toBe(0)
    expect(getService(app, fresh)).toBeNull()
  })
})

describe("a service's name, icon and icon colour", () => {
  it('saves them at once and audits what changed', async () => {
    const id = service('svc_audit0006', 'db', true)
    await api.services.rename({ id, name: 'Main DB', icon: 'database', iconColor: 'indigo' })
    expect(getService(app, id)).toMatchObject({ name: 'Main DB', icon: 'database', iconColor: 'indigo' })
    expect(last()).toEqual(
      entry('service.rename', 'shop/db', 'name "db" → "Main DB"; icon none → database; colour auto → indigo'),
    )
    // only the colour, back to Auto; the icon left out stays as it is
    await api.services.rename({ id, name: 'Main DB', iconColor: '' })
    expect(getService(app, id)).toMatchObject({ icon: 'database', iconColor: '' })
    expect(last()).toEqual(entry('service.rename', 'shop/db', 'colour indigo → auto'))
  })

  it('writes and audits nothing when nothing changed', async () => {
    const id = service('svc_audit0007', 'mq', true)
    await api.services.rename({ id, name: 'MQ', icon: 'queue', iconColor: 'pink' })
    const before = listAudit(db, 1)[0]?.id
    const updated = getService(app, id)?.updatedAt
    await api.services.rename({ id, name: 'MQ', icon: 'queue', iconColor: 'pink' })
    await api.services.rename({ id, name: 'MQ' })
    expect(listAudit(db, 1)[0]?.id).toBe(before)
    expect(getService(app, id)?.updatedAt).toBe(updated)
  })

  it('refuses a colour it does not know', async () => {
    const id = service('svc_audit0008', 'cache', true)
    await expect(api.services.rename({ id, name: 'cache', iconColor: 'mauve' as never })).rejects.toThrow()
    expect(getService(app, id)?.iconColor).toBe('')
  })
})

describe("the review's discards", () => {
  it('audits discarding the staged shared variables, without their names or values', async () => {
    saveSharedDraft(app, 'prj_audit0001', {
      API_TOKEN: { value: 'tok-not-in-the-log', secret: true, buildArg: false },
    })
    await api.changes.discardShared({ projectId: 'prj_audit0001' })
    expect(last()).toEqual(entry('changes.discard_shared', 'shop'))
    expect(getProject(app, 'prj_audit0001')?.sharedDraft).toBeNull()
  })
})
