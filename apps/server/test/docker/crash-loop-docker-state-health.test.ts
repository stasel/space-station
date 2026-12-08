import type { ServiceSpec } from '@space-station/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

let h: Harness
let projectId = ''
const project = `itest${Math.floor(Math.random() * 1e6)}`

beforeAll(async () => {
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Crash loops', slug: project })).id
})

afterAll(async () => {
  await h?.close()
})

/** A busybox service with these deploy settings (and limits), deployed; returns its id and the deployment. */
async function deployBusybox(
  name: string,
  deploy: Partial<ServiceSpec['deploy']>,
  resources: Partial<ServiceSpec['resources']> = {},
) {
  const id = (
    await h.api.services.create.mutate({ projectId, name, source: { type: 'image', image: 'busybox:1.37' } })
  ).id
  const svc = await h.api.services.get.query({ id })
  const current = svc.effective
  if (!current) throw new Error('no settings')
  await h.api.services.update.mutate({
    id,
    change: {
      section: 'deploy',
      value: { ...current.deploy, restartPolicy: 'unless-stopped', stopTimeoutSeconds: 1, ...deploy },
    },
  })
  if (Object.keys(resources).length)
    await h.api.services.update.mutate({
      id,
      change: { section: 'resources', value: { ...current.resources, ...resources } },
    })
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  const [d] = await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x)))
  return { id, deployment: d }
}

/** Polls the service's status (as the UI gets it) until it is `want`; returns every status seen. */
async function waitForStatus(id: string, want: string, timeoutMs: number) {
  const seen: string[] = []
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const { status } = await h.api.services.get.query({ id })
    if (seen.at(-1) !== status) seen.push(status)
    if (status === want) break
    await new Promise((r) => setTimeout(r, 250))
  }
  return seen
}

// Docker restarts a container that ran 10 s or more after only 100 ms: die and start reach the panel together
describe('a service that crashes after 11 s and is restarted by its restart policy', () => {
  it('shows as crashing, not online', async () => {
    const { id, deployment } = await deployBusybox('Loop', {
      command: ['sh', '-c', 'sleep 11; exit 1'],
      healthcheck: { type: 'uptime', seconds: 1 },
      healthTimeoutSeconds: 30,
      watchSeconds: 2,
    })
    expect(deployment?.status, deployment?.error ?? '').toBe('active')
    const seen = await waitForStatus(id, 'crashing', 60_000)
    expect(seen).toEqual(['online', 'crashing'])
  })

  it('shows as out of memory when the kernel killed it', async () => {
    const { id, deployment } = await deployBusybox(
      'Leak',
      {
        // after 11 s, sort holds a 100 MB line in a 32 MB container
        command: ['sh', '-c', 'sleep 11; head -c 100m /dev/zero | sort; exit 1'],
        healthcheck: { type: 'uptime', seconds: 1 },
        healthTimeoutSeconds: 30,
        watchSeconds: 2,
      },
      { memoryMb: 32 },
    )
    expect(deployment?.status, deployment?.error ?? '').toBe('active')
    const seen = await waitForStatus(id, 'oom', 60_000)
    expect(seen).toEqual(['online', 'oom'])
  })
})

describe('the health gate on a container that exits right after each start', () => {
  it('does not count the restart backoff as uptime', async () => {
    // Docker's backoff doubles to 12.8 s by the 8th crash, about 20 s in; the old gate counted it as uptime and passed
    const { deployment } = await deployBusybox('Flap', {
      command: ['sh', '-c', 'sleep 0.5; exit 1'],
      healthcheck: { type: 'uptime', seconds: 8 },
      healthTimeoutSeconds: 30,
      watchSeconds: 0,
    })
    expect(deployment?.status).toBe('failed')
    expect(deployment?.error).toMatch(
      /Not healthy after 30s \(The container exited with code 1; Docker is restarting it\)/,
    )
  })
})
