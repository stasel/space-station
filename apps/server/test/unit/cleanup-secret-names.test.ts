import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { cleanUpNow, cleanupPreview } from '#/engine/cleanup.ts'
import { recordSecretNames } from '#/engine/image-tracking.ts'
import { SecretBox } from '#/security/secretbox.ts'

// Clean up and an image whose name holds a secret variable's value: its list, what a run answers and the audit log
// name it as the settings do. The rest of the pass is tested in web-settings-system.test.ts, and what carries Space
// station's labels against Docker too (test/docker/cleanup-web-settings-system.test.ts).

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} } as never
const WRITTEN = 'quay.io/acme/app:${{shared.TAG}}'
const REAL = 'quay.io/acme/app:s3cr3t'

let dir: string
let app: App
/** Docker's images: id → tags. */
let images: Map<string, string[]>
/** What Docker answers a removal with; null removes the image. */
let refusal: Error | null

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'space-station-cleanup-names-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet)
  const db = new Db(file)
  const settings = new Settings(db)
  images = new Map()
  refusal = null
  const find = (ref: string) => [...images].find(([id, tags]) => id === ref || tags.includes(ref))
  const docker = {
    listImages: async () =>
      [...images].map(([Id, RepoTags]) => ({ Id, RepoTags, Size: 10, Created: 1, Labels: null })),
    listContainers: async () => [],
    listNetworks: async () => [],
    getImage: (ref: string) => ({
      async inspect() {
        const found = find(ref)
        if (!found) throw Object.assign(new Error(`No such image: ${ref}`), { statusCode: 404 })
        return { Id: found[0], RepoTags: found[1], Config: {} }
      },
      async remove() {
        if (refusal) throw refusal
        const found = find(ref)
        if (!found) return
        const left = found[1].filter((t) => t !== ref)
        if (left.length) images.set(found[0], left)
        else images.delete(found[0])
      },
    }),
  }
  app = {
    db,
    box: new SecretBox(randomBytes(32)),
    settings,
    log: quiet,
    bus: { change() {} },
    docker: { get: () => ({ docker }), conn: { docker } },
    engine: { exclusive: (_ids: string[], fn: () => Promise<unknown>) => fn() },
    instanceId: settings.get('instanceId'),
    daemonCleanup: false,
  } as unknown as App
  db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', 1, 1)`,
  )
})

afterEach(() => {
  app.db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

function shareTag(secret: boolean) {
  app.db.run("UPDATE projects SET shared_vars = :v WHERE id = 'prj_shop'", {
    v: storeVars(app.box, { TAG: { value: 's3cr3t', secret, buildArg: false } }),
  })
}

/** Image `id`, tagged `tag`, that Space station pulled; `written`: what a deployment recorded of its name. */
function pulled(id: string, tag: string | null, written: string | null = null) {
  images.set(id, tag ? [tag] : [])
  app.db.run(
    `INSERT INTO tracked_images (image_id, ref, kind, first_seen_at, written) VALUES (:id, :ref, 'pulled', 1, :written)`,
    { id, ref: tag ?? REAL, written },
  )
}

/**
 * Service web, which deployed image `id` under the name `image` once, and since then two others: neither the one that
 * runs nor the version before it, which the cleanup keeps, is that image.
 */
function deployedOnce(id: string, image: string) {
  const spec = storeSpec(app.box, defaultSpec({ type: 'image', image }))
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, active_deployment_id, created_at, updated_at)
     VALUES ('svc_web', 'prj_shop', 'web', 'Web', :spec, 'dep_3', 1, 1)`,
    { spec },
  )
  for (const [seq, imageId, status] of [
    [1, id, 'removed'],
    [2, 'sha256:previous', 'superseded'],
    [3, 'sha256:runs', 'active'],
  ] as const)
    app.db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, image_ref, image_id, repo_digest, created_at)
       VALUES (:dep, 'svc_web', :seq, :status, 'apply', :spec, :ref, :id, 'x@sha256:d', 1)`,
      { dep: `dep_${seq}`, seq, status, spec, ref: REAL, id: imageId },
    )
}

const names = async () => (await cleanupPreview(app)).images.map((i) => i.tags)
const run = () => cleanUpNow(app, { untagged: [], buildCache: false }, { actor: 'admin' })
const audited = () => listAudit(app.db, 10).find((a) => a.action === 'system.cleanup')?.detail

describe('an image whose name reaches a secret', () => {
  it('is listed, removed and audited by its name as written, also once its service is gone', async () => {
    pulled('sha256:a', REAL, WRITTEN)
    expect(await names()).toEqual([[WRITTEN]])
    const out = await run()
    expect(out).toMatchObject({ images: 1, removed: [WRITTEN], kept: [] })
    expect(images.size).toBe(0)
    expect(audited()).toContain(WRITTEN)
    expect(JSON.stringify(listAudit(app.db, 10))).not.toContain('s3cr3t')
  })

  it('is told from its deployments when nothing was recorded with it', async () => {
    shareTag(true)
    pulled('sha256:a', REAL)
    deployedOnce('sha256:a', WRITTEN)
    expect(await names()).toEqual([[WRITTEN]])
    // the variable is no secret any more: neither is the name
    shareTag(false)
    expect(await names()).toEqual([[REAL]])
  })

  it('is recorded when its service goes, for an image from before names were', async () => {
    shareTag(true)
    pulled('sha256:a', REAL)
    deployedOnce('sha256:a', WRITTEN)
    recordSecretNames(app)
    app.db.run("DELETE FROM services WHERE id = 'svc_web'")
    expect(await names()).toEqual([[WRITTEN]])
  })

  it('does not come out in what Docker says when it keeps the image', async () => {
    pulled('sha256:a', REAL, WRITTEN)
    pulled('sha256:b', 'nginx:1.29')
    refusal = Object.assign(new Error(`cannot remove ${REAL}: disk error`), {
      statusCode: 500,
      json: { message: `cannot remove ${REAL}: disk error` },
    })
    const { removed, kept } = await run()
    expect(removed).toEqual([])
    expect(kept).toContain(`${WRITTEN}: Docker did not remove it`)
    // another image's reason stays Docker's
    expect(kept.find((k) => k.startsWith('nginx:1.29: '))).toContain('disk error')
  })

  it('counts as one when the variables cannot be read, which stops neither the list nor a record', async () => {
    app.db.run("UPDATE projects SET shared_vars = :v WHERE id = 'prj_shop'", {
      v: storeVars(new SecretBox(randomBytes(32)), { TAG: { value: 'x', secret: false, buildArg: false } }),
    })
    pulled('sha256:a', REAL)
    deployedOnce('sha256:a', WRITTEN)
    expect(await names()).toEqual([[WRITTEN]])
    recordSecretNames(app)
    expect(app.db.all('SELECT written FROM tracked_images')).toEqual([{ written: WRITTEN }])
  })

  it('reads a project once, however many of its images have a reference in their name', async () => {
    shareTag(false)
    const prepare = vi.spyOn(app.db, 'get')
    const reads = () => prepare.mock.calls.filter(([sql]) => sql.includes('FROM projects')).length
    pulled('sha256:a', REAL)
    deployedOnce('sha256:a', WRITTEN)
    recordSecretNames(app)
    const one = reads()
    expect(one).toBeGreaterThan(0)
    prepare.mockClear()
    pulled('sha256:previous', REAL)
    pulled('sha256:runs', REAL)
    recordSecretNames(app)
    expect(reads()).toBe(one)
  })

  it('stays untagged when Docker has it without a tag', async () => {
    pulled('sha256:a', null, WRITTEN)
    expect(await names()).toEqual([[]])
  })
})

it('lists any other image by its tags', async () => {
  pulled('sha256:a', 'nginx:1.29')
  deployedOnce('sha256:a', 'nginx:1.29')
  expect(await names()).toEqual([['nginx:1.29']])
})
