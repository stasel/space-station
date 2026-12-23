import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { getDeployment, getService } from '#/core/records.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// Depends on against the local Docker: Start starts what a service needs first, once healthy, and Stop stops what
// needs a service first (engine/dependencies.ts). Busybox services that stop at once on SIGTERM, healthy after 1s.

/** Stops at once on SIGTERM, so stops are quick. */
const POLITE = ['sh', '-c', 'trap "exit 0" TERM; while true; do sleep 1; done']

describe('Depends on', () => {
  let h: Harness
  let projectId: string
  const project = `deps${Math.floor(Math.random() * 1e6)}`

  beforeAll(async () => {
    h = await bootPanel()
    projectId = (await h.api.projects.create.mutate({ name: 'Deps', slug: project })).id
  })
  afterAll(async () => {
    await h?.close()
  })

  async function addService(name: string): Promise<string> {
    const id = (
      await h.api.services.create.mutate({ projectId, name, source: { type: 'image', image: PROBE_IMAGE } })
    ).id
    const effective = (await h.api.services.get.query({ id })).effective
    if (!effective) throw new Error('no settings')
    await h.api.services.update.mutate({
      id,
      change: {
        section: 'deploy',
        value: {
          ...effective.deploy,
          command: POLITE,
          watchSeconds: 0,
          healthTimeoutSeconds: 60,
          stopTimeoutSeconds: 10,
          healthcheck: { type: 'uptime', seconds: 1 },
        },
      },
    })
    return id
  }

  async function running(serviceId: string): Promise<boolean> {
    const app = h.panel.app
    const container = getDeployment(app, getService(app, serviceId)?.activeDeploymentId ?? '')?.container_id
    if (!container) throw new Error('no container')
    const info = await app.docker.get().docker.getContainer(container).inspect()
    return info.State.Running
  }

  it('stops what depends on a service first, and starts what a service needs first', async () => {
    const db = await addService('db')
    const api = await addService('api')
    const web = await addService('web')
    await h.api.services.update.mutate({ id: api, change: { section: 'dependsOn', value: ['db'] } })
    await h.api.services.update.mutate({ id: web, change: { section: 'dependsOn', value: ['api'] } })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    for (const d of await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x))))
      expect(d.status, d.error ?? '').toBe('active')
    await Promise.all(deploymentIds.map((x) => h.panel.app.engine.whenDone(x)))

    // the review names what a stop of db takes with it, the top-most first
    expect((await h.api.services.cascade.query({ id: db, action: 'stop' })).map((s) => s.slug)).toEqual([
      'web',
      'api',
    ])
    await h.api.services.stop.mutate({ id: db })
    expect([await running(db), await running(api), await running(web)]).toEqual([false, false, false])
    for (const id of [db, api, web]) expect(getService(h.panel.app, id)?.desiredState).toBe('stopped')

    // starting web brings up api and db, each healthy before the next
    expect((await h.api.services.cascade.query({ id: web, action: 'start' })).map((s) => s.slug)).toEqual([
      'db',
      'api',
    ])
    await h.api.services.start.mutate({ id: web })
    expect([await running(db), await running(api), await running(web)]).toEqual([true, true, true])
    for (const id of [db, api, web]) expect(getService(h.panel.app, id)?.desiredState).toBe('running')

    // Restart acts on the one service
    await h.api.services.restart.mutate({ id: db })
    expect([await running(db), await running(api), await running(web)]).toEqual([true, true, true])

    // the audit says which start was part of which
    const audit = h.panel.app.db.all<{ action: string; target: string; detail: string }>(
      "SELECT action, target, detail FROM audit_log WHERE action IN ('service.start', 'service.stop') ORDER BY id",
    )
    expect(audit.map((a) => `${a.action} ${a.target} ${a.detail}`.trim())).toEqual([
      `service.stop ${project}/web via db`,
      `service.stop ${project}/api via db`,
      `service.stop ${project}/db`,
      `service.start ${project}/db via web`,
      `service.start ${project}/api via web`,
      `service.start ${project}/web`,
    ])
  })
})
