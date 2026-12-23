import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type ServiceSpec } from '@space-station/shared'
import { afterAll, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { getProject, getService } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { serviceCard } from '#/trpc/views.ts'
import {
  redeployBlocked,
  type ServiceActionInput,
  type ServiceMenuInput,
  type ServiceMenuItem,
  serviceActionState,
  serviceMenu,
} from '../../../web/src/lib/service-actions.ts'

// The service card the project page and the service sheet show: its links carry the proxy's port when Caddy does
// not publish 80/443, its host ports are listed once each, it says whether there is an active deployment to
// start, stop or restart, and it names an image with references as it resolves (never with a secret's value). Also the web app's rule for which service actions apply, and the items of a card's context
// menu with why one cannot run (apps/web/src/lib/service-actions.ts). A throwaway database; no Docker.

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
    settings: { get: () => undefined },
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
    { domainId: 'dom_card00001', subdomain: 'app', containerPort: 80, bufferRequests: false, http3: true },
    { domainId: 'dom_card00002', subdomain: 'app', containerPort: 80, bufferRequests: false, http3: true },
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

  it('names an image with references as it resolves, and keeps the name as written for a hover', () => {
    const app = appWith(80, 443)
    const image = (written: string) =>
      db.run('UPDATE services SET spec = :spec WHERE id = :id', {
        id: 'svc_card00001',
        spec: storeSpec(box, { ...spec, source: { type: 'image', image: written } }),
      })
    db.run('UPDATE projects SET shared_vars = :v WHERE id = :id', {
      id: 'prj_card00001',
      v: storeVars(box, {
        TAG: { value: '1.27', secret: false, buildArg: false },
        TOKEN: { value: 'hunter2', secret: true, buildArg: false },
      }),
    })
    try {
      image('nginx:${{shared.TAG}}-alpine')
      expect(card(app)).toMatchObject({
        source: 'nginx:1.27-alpine',
        sourceTemplate: 'nginx:${{shared.TAG}}-alpine',
      })
      // a secret's value never reaches the browser here, nor does a name that does not resolve change
      for (const written of ['nginx:${{shared.TOKEN}}', 'nginx:${{shared.MISSING}}']) {
        image(written)
        expect(card(app)).toMatchObject({ source: written, sourceTemplate: null })
      }
      image('nginx:alpine')
      expect(card(app)).toMatchObject({ source: 'nginx:alpine', sourceTemplate: null })
    } finally {
      image('nginx:alpine')
    }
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
      canControl: true,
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

  it('controls only an active deployment', () => {
    const none = serviceActionState({ ...base, hasActiveDeployment: false })
    expect([none.running, none.canControl]).toEqual([false, false])
  })
})

describe('redeployBlocked (web app)', () => {
  const base: ServiceActionInput = {
    status: 'online',
    desiredState: 'running',
    hasActiveDeployment: true,
    isNew: false,
    pendingDelete: 0,
    sourceType: 'image',
  }

  it('says why a redeploy or an update cannot run, the same wherever it is offered', () => {
    expect(redeployBlocked(base)).toBeNull()
    // neither an active deployment nor a running container is needed
    expect(redeployBlocked({ ...base, hasActiveDeployment: false, status: 'missing' })).toBeNull()
    expect(redeployBlocked({ ...base, status: 'deploying' })).toBe('A deployment is under way')
    expect(redeployBlocked({ ...base, status: 'recovering' })).toBe(
      'Recovering after a Space station restart',
    )
    expect(redeployBlocked({ ...base, isNew: true, status: 'new' })).toBe(
      'Not deployed yet: deploy the staged changes first',
    )
  })

  it('names a staged deletion first, which still blocks once the deployment under way is done', () => {
    for (const status of ['online', 'deploying', 'recovering'] as const) {
      const s = { ...base, status, pendingDelete: 1 }
      expect(redeployBlocked(s), status).toBe('Deletion staged: keep the service first')
      const menu = serviceMenu({ ...s, staged: false, urls: [] }).flat()
      expect(menu.find((i) => i.action === 'redeploy')?.unavailable, status).toBe(redeployBlocked(s))
    }
  })
})

describe("serviceMenu (web app): a service card's context menu", () => {
  const base: ServiceMenuInput = {
    status: 'online',
    desiredState: 'running',
    hasActiveDeployment: true,
    isNew: false,
    pendingDelete: 0,
    sourceType: 'image',
    staged: false,
    urls: [],
  }
  /** The groups as "label" or "label (why it cannot run)". */
  const shown = (items: ServiceMenuItem[][]) =>
    items.map((group) => group.map((i) => (i.unavailable ? `${i.label} (${i.unavailable})` : i.label)))
  const item = (items: ServiceMenuItem[][], action: ServiceMenuItem['action']) =>
    items.flat().find((i) => i.action === action)

  it('offers the tabs, the controls, the private hostname and Delete for a running service', () => {
    expect(shown(serviceMenu(base))).toEqual([
      ['Open', 'Logs', 'Terminal', 'Deployments'],
      ['Stop', 'Restart', 'Pull and redeploy'],
      ['Copy private hostname'],
      ['Duplicate…', 'Delete…'],
    ])
  })

  it('has Start for a stopped service, Build and redeploy for a GitHub one, and Open URL with an address', () => {
    const items = serviceMenu({
      ...base,
      status: 'stopped',
      desiredState: 'stopped',
      sourceType: 'github',
      urls: ['https://app.example.com'],
    })
    expect(shown(items)[1]).toEqual(['Start', 'Restart', 'Build and redeploy'])
    expect(shown(items)[2]).toEqual(['Open URL', 'Copy private hostname'])
  })

  it('enables each control exactly when the service sheet does (serviceActionState, redeployBlocked)', () => {
    const cases: ServiceMenuInput[] = [
      base,
      { ...base, status: 'stopped', desiredState: 'stopped' },
      { ...base, hasActiveDeployment: false, status: 'missing' },
      { ...base, status: 'deploying' },
      { ...base, status: 'recovering' },
      { ...base, pendingDelete: 1 },
      { ...base, status: 'crashed' },
    ]
    for (const s of cases) {
      const state = serviceActionState(s)
      const items = serviceMenu(s)
      const label = JSON.stringify(s)
      expect(item(items, state.running ? 'stop' : 'start')?.unavailable === null, label).toBe(
        state.canControl,
      )
      expect(item(items, 'restart')?.unavailable === null, label).toBe(state.canControl)
      expect(item(items, 'redeploy')?.unavailable === null, label).toBe(redeployBlocked(s) === null)
    }
  })

  it('says why a control cannot run', () => {
    const none = serviceMenu({ ...base, hasActiveDeployment: false, status: 'missing' })
    expect(item(none, 'start')?.unavailable).toBe('No deployment is active')
    expect(item(none, 'restart')?.unavailable).toBe('No deployment is active')
    // the redeploy needs no active deployment
    expect(item(none, 'redeploy')?.unavailable).toBeNull()
    expect(item(serviceMenu({ ...base, status: 'deploying' }), 'redeploy')?.unavailable).toBe(
      'A deployment is under way',
    )
    expect(item(serviceMenu({ ...base, status: 'recovering' }), 'redeploy')?.unavailable).toBe(
      'Recovering after a Space station restart',
    )
    // a control the menu started holds the others until it is done
    expect(shown(serviceMenu(base, 'stop'))[1]).toEqual([
      'Stop (Stopping…)',
      'Restart (Stopping…)',
      'Pull and redeploy (Stopping…)',
    ])
  })

  it('says under the redeploy what it does beyond its name, as the sheet does, while it can run', () => {
    expect(item(serviceMenu(base), 'redeploy')?.note).toBeUndefined()
    const stopped = { ...base, status: 'stopped', desiredState: 'stopped' } as const
    expect(item(serviceMenu(stopped), 'redeploy')?.note).toBe('Starts the service too')
    expect(item(serviceMenu({ ...base, staged: true }), 'redeploy')?.note).toBe(
      'The staged changes wait for Review & deploy',
    )
    expect(item(serviceMenu({ ...stopped, staged: true }), 'redeploy')?.note).toBe(
      'Starts the service too. The staged changes wait for Review & deploy',
    )
    // a redeploy that cannot run says why instead
    expect(item(serviceMenu({ ...stopped, status: 'deploying' }), 'redeploy')?.note).toBeUndefined()
    expect(item(serviceMenu(stopped, 'start'), 'redeploy')?.note).toBeUndefined()
    // nothing else has one
    expect(
      serviceMenu({ ...stopped, staged: true, urls: ['https://app.example.com'] })
        .flat()
        .filter((i) => i.note !== undefined)
        .map((i) => i.action),
    ).toEqual(['redeploy'])
  })

  it('has nothing to control or show logs of for a service never deployed, and removes it with Delete…', () => {
    const items = serviceMenu({
      ...base,
      isNew: true,
      staged: true,
      hasActiveDeployment: false,
      status: 'new',
    })
    const why = 'Not deployed yet: deploy the staged changes first'
    expect(shown(items)).toEqual([
      ['Open', `Logs (${why})`, `Terminal (${why})`, 'Deployments'],
      [`Start (${why})`, `Restart (${why})`, `Pull and redeploy (${why})`],
      ['Copy private hostname'],
      // Discard would remove it too, without the typed confirmation of Delete…; a staged service can be duplicated
      ['Duplicate…', 'Delete…'],
    ])
  })

  it('offers Discard for staged settings, and Keep service in place of Delete for a staged deletion', () => {
    expect(shown(serviceMenu({ ...base, staged: true }))[3]).toEqual([
      'Duplicate…',
      'Discard staged changes…',
      'Delete…',
    ])
    const deleting = serviceMenu({ ...base, pendingDelete: 2 })
    // a service staged for deletion can still be copied: duplicate, then let the old one go
    expect(shown(deleting)[3]).toEqual(['Duplicate…', 'Keep service'])
    expect(item(deleting, 'redeploy')?.unavailable).toBe('Deletion staged: keep the service first')
    // Stop and Restart still act on the container that runs until the deletion is deployed, as in the sheet
    expect(item(deleting, 'stop')?.unavailable).toBeNull()
  })
})
