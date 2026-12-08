import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getService } from '#/core/records.ts'
import { bootPanel, findFreePorts, type Harness, waitForDeployment } from './harness.ts'

// The host-port check against the real Docker: a port held by a running service of another project is refused
// before anything is applied, also while that project has a staged edit moving the port away, or a staged delete.

let h: Harness
const suffix = Math.floor(Math.random() * 1e6)

const deploySettings = {
  command: null,
  entrypoint: null,
  user: '',
  workingDir: '',
  restartPolicy: 'unless-stopped' as const,
  maxRetries: 0,
  stopTimeoutSeconds: 2,
  stopSignal: '',
  init: false,
  healthcheck: { type: 'uptime' as const, seconds: 1 },
  healthTimeoutSeconds: 30,
  watchSeconds: 1,
}

const published = (hostPort: number) => [
  {
    containerPort: 80,
    protocol: 'tcp' as const,
    name: 'http',
    proxy: [],
    host: { hostPort, hostIp: '127.0.0.1' },
  },
]

async function deployed(projectId: string, name: string, hostPort: number): Promise<string> {
  const id = (
    await h.api.services.create.mutate({
      projectId,
      name,
      source: { type: 'image', image: 'nginx:alpine' },
      ports: published(hostPort),
    })
  ).id
  await h.api.services.update.mutate({ id, change: { section: 'deploy', value: deploySettings } })
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  const [d] = await Promise.all(deploymentIds.map((dep) => waitForDeployment(h, dep)))
  expect(d?.status, d?.error ?? '').toBe('active')
  return id
}

/** Deploying the project is refused, and the service keeps its applied spec, its draft and its running deployment. */
async function expectRefused(projectId: string, serviceId: string) {
  const before = getService(h.panel.app, serviceId)
  await expect(h.api.changes.deploy.mutate({ projectId })).rejects.toThrow(/already used by service x/)
  const after = getService(h.panel.app, serviceId)
  expect(after?.spec).toEqual(before?.spec)
  expect(after?.draft).toEqual(before?.draft)
  expect(after?.activeDeploymentId).toBe(before?.activeDeploymentId)
}

beforeAll(async () => {
  h = await bootPanel()
})

afterAll(async () => {
  await h?.close()
})

describe('a host port held by a running service of another project', () => {
  let held = 0
  let moved = 0
  let own = 0
  let projectA = ''
  let projectB = ''
  let x = ''
  let y = ''

  beforeAll(async () => {
    const ports = await findFreePorts('held', 'moved', 'own')
    held = ports.held
    moved = ports.moved
    own = ports.own
  })

  it('deploys x in project b and y in project a', async () => {
    projectB = (await h.api.projects.create.mutate({ name: 'Holder', slug: `hpb${suffix}` })).id
    projectA = (await h.api.projects.create.mutate({ name: 'Claimer', slug: `hpa${suffix}` })).id
    x = await deployed(projectB, 'X', held)
    y = await deployed(projectA, 'Y', own)
  })

  it('is refused while a staged edit of x (not deployed) moves the port away', async () => {
    await h.api.services.update.mutate({ id: x, change: { section: 'ports', value: published(moved) } })
    await h.api.services.update.mutate({ id: y, change: { section: 'ports', value: published(held) } })
    await expectRefused(projectA, y)
    expect(getService(h.panel.app, y)?.spec?.ports[0]?.host?.hostPort).toBe(own)
  })

  it('is refused while x is staged for deletion', async () => {
    await h.api.services.discard.mutate({ id: x })
    await h.api.services.stageDelete.mutate({ id: x, confirm: 'x' })
    await expectRefused(projectA, y)
    expect((await fetch(`http://127.0.0.1:${own}/`)).status).toBe(200)
  })
})
