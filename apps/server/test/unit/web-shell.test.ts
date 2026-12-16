import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec } from '@space-station/shared'
import { afterAll, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import type { Service } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// projects.allServices (the command palette's list) against a throwaway database: no Docker, no HTTP.
const dir = mkdtempSync(join(tmpdir(), 'panel-web-shell-'))
const log = {
  info() {},
  warn() {},
  debug() {},
  trace() {},
  fatal() {},
  error() {},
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
  instanceId: 'web-shell',
  // applied services run, staged-only ones are not deployed yet
  engine: {
    status: (s: Service) => ({ status: s.spec ? 'online' : 'new', active: null, container: null }),
  },
} as unknown as App
const context = {
  app,
  token: 't',
  ip: '127.0.0.1',
  userAgent: 'test',
  secure: false,
  // an HTTP request (queries and mutations never go over the WebSocket)
  reply: {} as never,
}
const api = appRouter.createCaller({ ...context, user: { userId: 'u1', username: 'admin', tokenHash: 'x' } })

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

let n = 0
function project(slug: string, name: string): string {
  const id = `prj_ws_${String(++n).padStart(6, '0')}`
  db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :name, 1, 1)', {
    id,
    slug,
    name,
  })
  return id
}
function service(projectId: string, slug: string, position: number, applied: boolean): string {
  const id = `svc_ws_${String(++n).padStart(6, '0')}`
  db.run(
    `INSERT INTO services (id, project_id, slug, name, icon, spec, position, created_at, updated_at)
     VALUES (:id, :p, :slug, :name, 'postgres', :spec, :pos, 1, 1)`,
    {
      id,
      p: projectId,
      slug,
      name: slug.toUpperCase(),
      spec: applied ? storeSpec(box, defaultSpec({ type: 'image', image: 'nginx:1' })) : null,
      pos: position,
    },
  )
  return id
}

describe('projects.allServices', () => {
  it('lists every service of every project, not only the first six, by project name and position', async () => {
    const zeta = project('zeta', 'Zeta')
    const alpha = project('alpha', 'alpha')
    service(zeta, 'web', 1, true)
    // more than projects.list shows of a project (its first six), and created out of order
    const slugs = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8']
    for (const [i, slug] of [...slugs].reverse().entries())
      service(alpha, slug, slugs.length - i, i % 2 === 0)

    const all = await api.projects.allServices()

    // projects by name whatever the case (alpha before Zeta), each project's services in their page's order
    expect(all.map((s) => `${s.projectSlug}/${s.slug}`)).toEqual([
      ...slugs.map((s) => `alpha/${s}`),
      'zeta/web',
    ])
    const seventh = all.find((s) => s.slug === 's7')
    expect(seventh).toEqual({
      id: expect.stringMatching(/^svc_ws_/),
      slug: 's7',
      name: 'S7',
      icon: 'postgres',
      iconColor: '',
      status: 'new',
      projectId: alpha,
      projectSlug: 'alpha',
      projectName: 'alpha',
    })
    expect(all.find((s) => s.slug === 'web')?.status).toBe('online')
    // what projects.list carries of the same project: the palette had only this for projects not open
    const listed = (await api.projects.list()).find((p) => p.slug === 'alpha')
    expect(listed?.icons).toHaveLength(6)
    // with the slug, which seeds an Auto colour as on the service cards, and the colour chosen
    expect(listed?.icons[0]).toEqual({
      id: expect.stringMatching(/^svc_ws_/),
      slug: 's1',
      name: 'S1',
      icon: 'postgres',
      iconColor: '',
    })
  })

  it('needs a session', async () => {
    const anonymous = appRouter.createCaller({ ...context, user: null })
    await expect(anonymous.projects.allServices()).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })
})
