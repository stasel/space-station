import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type ServiceSpec } from '@space-station/shared'
import { afterAll, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { getProject, getService } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { serviceCard } from '#/trpc/views.ts'
import { type ServiceActionInput, serviceActionState } from '../../../web/src/lib/service-actions.ts'

// The service card the project page and the service sheet show: its links carry the proxy's port when Caddy does
// not publish 80/443, its host ports are listed once each, and it says whether there is an active deployment to
// start, stop or restart. Also the web
// app's rule for which service actions apply (apps/web/src/lib/service-actions.ts). A throwaway database; no Docker.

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
const dir = mkdtempSync(join(tmpdir(), 'panel-service-card-'))
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
const db = new Db(join(dir, 'space-station.db'))
const box = new SecretBox(randomBytes(32))
let active: { id: string } | null = null
const appWith = (caddyHttpPort: number, caddyHttpsPort: number) =>
  ({
    cfg: { port: 3000, caddyHttpPort, caddyHttpsPort },
    log: quiet,
    db,
    box,
    engine: { status: () => ({ status: 'online', active, container: null, drift: null }) },
  }) as unknown as App

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

const t = Date.now()
db.run(
  `INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES
   ('dom_card00001', 'example.com', 'internal', 1, 1), ('dom_card00002', 'home.lan', 'http', 1, 1)`,
)
db.run(
  "INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_card00001', 'shop', 'Shop', :t, :t)",
  {
    t,
  },
)
const spec: ServiceSpec = {
  ...defaultSpec({ type: 'image', image: 'nginx:alpine' }),
  routes: [
    { domainId: 'dom_card00001', subdomain: 'app', containerPort: 80 },
    { domainId: 'dom_card00002', subdomain: 'app', containerPort: 80 },
  ],
  // one host port on the LAN IP and on loopback, and the same number for UDP
  ports: [
    { containerPort: 5432, protocol: 'tcp', hostPort: 15432, hostIp: '' },
    { containerPort: 5432, protocol: 'tcp', hostPort: 15432, hostIp: '127.0.0.1' },
    { containerPort: 5433, protocol: 'udp', hostPort: 15432, hostIp: '' },
  ],
}
db.run(
  `INSERT INTO services (id, project_id, slug, name, spec, created_at, updated_at)
   VALUES ('svc_card00001', 'prj_card00001', 'web', 'web', :spec, :t, :t)`,
  { spec: storeSpec(box, spec), t },
)
const card = (app: App) => {
  const svc = getService(app, 'svc_card00001')
  const project = getProject(app, 'prj_card00001')
  if (!svc || !project) throw new Error('fixture missing')
  return serviceCard(app, svc, project)
}

describe('service card', () => {
  it('links without a port when the proxy publishes 80 and 443', () => {
    expect(card(appWith(80, 443)).urls).toEqual(['https://app.example.com', 'http://app.home.lan'])
  })

  it("links with the proxy's ports when they are not the standard ones", () => {
    expect(card(appWith(8080, 8443)).urls).toEqual([
      'https://app.example.com:8443',
      'http://app.home.lan:8080',
    ])
  })

  it('lists each host port once, whatever addresses it is published on', () => {
    expect(card(appWith(80, 443)).hostPorts).toEqual([
      { port: 15432, protocol: 'tcp' },
      { port: 15432, protocol: 'udp' },
    ])
  })

  it('says whether there is an active deployment', () => {
    active = null
    expect(card(appWith(80, 443)).hasActiveDeployment).toBe(false)
    active = { id: 'dep_card00001' }
    expect(card(appWith(80, 443)).hasActiveDeployment).toBe(true)
    active = null
  })
})

describe('serviceActionState (web app)', () => {
  const base: ServiceActionInput = {
    status: 'online',
    desiredState: 'running',
    hasActiveDeployment: true,
    isNew: false,
    pendingDelete: 0,
    sourceType: 'image',
  }

  it('offers Stop for a running service, and everything else', () => {
    expect(serviceActionState(base)).toEqual({
      running: true,
      busy: false,
      canControl: true,
      canRedeploy: true,
      redeployLabel: 'Pull and redeploy',
    })
    expect(serviceActionState({ ...base, sourceType: 'github' }).redeployLabel).toBe('Build and redeploy')
  })

  it('offers Start for a stopped one, or one whose container should run but is stopped', () => {
    expect(serviceActionState({ ...base, desiredState: 'stopped', status: 'stopped' }).running).toBe(false)
    expect(serviceActionState({ ...base, status: 'stopped' }).running).toBe(false)
    // a crashed container should still run: Stop is what stops it for good
    expect(serviceActionState({ ...base, status: 'crashed' }).running).toBe(true)
  })

  it('controls only an active deployment, and redeploys only an applied service with no deploy under way', () => {
    const none = serviceActionState({ ...base, hasActiveDeployment: false })
    expect([none.running, none.canControl]).toEqual([false, false])
    expect(serviceActionState({ ...base, isNew: true }).canRedeploy).toBe(false)
    expect(serviceActionState({ ...base, pendingDelete: 1 }).canRedeploy).toBe(false)
    for (const status of ['deploying', 'recovering'] as const) {
      const busy = serviceActionState({ ...base, status })
      expect([busy.busy, busy.canRedeploy], status).toEqual([true, false])
    }
  })
})
