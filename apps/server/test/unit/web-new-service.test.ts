import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_PORTS } from '@space-station/shared'
import { afterAll, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { listServices } from '#/core/records.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// A throwaway panel database: no Docker, no HTTP, only the routers and records.
const dir = mkdtempSync(join(tmpdir(), 'panel-web-new-service-'))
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
const app = {
  cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443 },
  log,
  db,
  box: new SecretBox(randomBytes(32)),
  bus: { change() {} },
  settings: { get: () => null },
  docker: { conn: null },
  instanceId: 'web-new-service',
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

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

let n = 0
function project(): string {
  n++
  const id = `prj_wns_${String(n).padStart(6, '0')}`
  const t = Date.now()
  db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, :t, :t)', {
    id,
    slug: `wns${n}`,
    t,
  })
  return id
}

const source = { type: 'image' as const, image: 'redis:8-alpine' }

describe('creating a service', () => {
  it('refuses the slug "shared", which ${{shared.KEY}} references would never reach', async () => {
    const projectId = project()
    await expect(api.services.create({ projectId, name: 'Shared', source })).rejects.toThrow(
      '"shared" is reserved',
    )
    await expect(api.services.create({ projectId, name: 'Cache', slug: 'shared', source })).rejects.toThrow(
      '"shared" is reserved',
    )
    expect(listServices(app, projectId)).toEqual([])
    const r = await api.services.create({ projectId, name: 'Shared cache', source })
    expect(r.slug).toBe('shared-cache')
  })

  it(`accepts at most ${MAX_PORTS} ports`, async () => {
    const projectId = project()
    const ports = (count: number) => Array.from({ length: count }, (_, i) => ({ containerPort: 1000 + i }))
    await expect(
      api.services.create({ projectId, name: 'Too many', source, ports: ports(MAX_PORTS + 1) }),
    ).rejects.toThrow()
    const r = await api.services.create({ projectId, name: 'Many', source, ports: ports(MAX_PORTS) })
    expect(r.slug).toBe('many')
  })
})
