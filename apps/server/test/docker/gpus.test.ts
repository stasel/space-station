import { type Gpus, offersGpus } from '@space-station/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getDeployment, getService } from '#/core/records.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// GPUs against the real Docker, on a server without the one a service asks for: the deploy fails with Docker's reason
// and what to fix, and the previous container runs again. No test runs a container with a GPU: that needs one.

let h: Harness
let projectId = ''
let serviceId = ''
/** The container that runs before each GPU is asked for. */
let previous = ''
const project = `gpus${Math.floor(Math.random() * 1e6)}`

async function deploy() {
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  const d = await waitForDeployment(h, deploymentIds[0] ?? '')
  await h.panel.app.engine.whenDone(d.id)
  return d
}

async function stageGpus(gpus: Gpus) {
  const effective = (await h.api.services.get.query({ id: serviceId })).effective
  if (!effective) throw new Error('no settings')
  await h.api.services.update.mutate({
    id: serviceId,
    change: { section: 'advanced', value: { ...effective.advanced, gpus } },
  })
}

beforeAll(async () => {
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'GPUs', slug: project })).id
  serviceId = (
    await h.api.services.create.mutate({
      projectId,
      name: 'model',
      source: { type: 'image', image: 'busybox:1.37' },
    })
  ).id
  const effective = (await h.api.services.get.query({ id: serviceId })).effective
  if (!effective) throw new Error('no settings')
  await h.api.services.update.mutate({
    id: serviceId,
    change: {
      section: 'deploy',
      value: {
        ...effective.deploy,
        command: ['sh', '-c', 'trap "exit 0" TERM; while true; do sleep 1; done'],
        stopTimeoutSeconds: 1,
        healthcheck: { type: 'uptime', seconds: 1 },
        watchSeconds: 1,
      },
    },
  })
  const first = await deploy()
  expect(first.status, first.error ?? '').toBe('active')
  const row = getDeployment(h.panel.app, getService(h.panel.app, serviceId)?.activeDeploymentId ?? '')
  if (!row?.container_id) throw new Error('no container')
  previous = row.container_id
})

afterAll(async () => {
  await h?.close()
})

/** The deploy failed starting its container, and the service runs on as it did before. */
async function expectRolledBack(d: Awaited<ReturnType<typeof deploy>>) {
  expect(d.status).toBe('failed')
  // not start-first: the old container could hold the GPU
  expect(d.strategy).toBe('recreate')
  const steps = (await h.api.deployments.get.query({ id: d.id })).steps
  expect(steps.at(-1)).toMatchObject({ step: 'start', status: 'failed' })
  const active = getDeployment(h.panel.app, getService(h.panel.app, serviceId)?.activeDeploymentId ?? '')
  expect(active?.container_id).toBe(previous)
  const { docker } = h.panel.app.docker.get()
  expect((await docker.getContainer(previous).inspect()).State.Running).toBe(true)
}

describe('a deploy that asks for a GPU the server does not have', () => {
  it('fails with what to install, after a warning in the review, and brings the old container back', async (ctx) => {
    // on a server that has one, this deploy would work
    const host = await h.api.system.gpus.query()
    if (!host) throw new Error('Docker did not say which GPUs it has')
    ctx.skip(offersGpus(host), 'this Docker offers a GPU')
    await stageGpus({ type: 'all' })
    const [item] = (await h.api.changes.summary.query({ projectId })).items
    expect(item?.warnings.map((w) => w.path)).toContain('advanced.gpus')
    const d = await deploy()
    // the first up to Engine 29.2, the second since
    expect(d.error).toMatch(/could not select device driver|failed to discover GPU vendor/)
    expect(d.error).toMatch(/GPU.* on this server|This server has an? \w+ GPU/)
    await expectRolledBack(d)
  })

  it('fails with where to choose another for a CDI device that is not there', async () => {
    await stageGpus({ type: 'ids', ids: ['space-station.test/gpu=missing'] })
    const d = await deploy()
    expect(d.error).toContain('space-station.test/gpu=missing')
    expect(d.error).toContain("on the service's Advanced tab")
    await expectRolledBack(d)
  })
})
