import type { ServiceSpec } from '@space-station/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootPanel, findFreePorts, type Harness, waitForDeployment } from './harness.ts'

let h: Harness
let projectId = ''
const project = `itest${Math.floor(Math.random() * 1e6)}`

beforeAll(async () => {
  // no service here is proxied, but should Caddy start it never takes the host's 80 and 443
  const caddy = await findFreePorts('http', 'https')
  h = await bootPanel({
    SPACE_STATION_CADDY_HTTP_PORT: String(caddy.http),
    SPACE_STATION_CADDY_HTTPS_PORT: String(caddy.https),
  })
  projectId = (await h.api.projects.create.mutate({ name: 'Health gate', slug: project })).id
})

afterAll(async () => {
  await h?.close()
})

/** A busybox service with these deploy settings, deployed; returns the deployment and how long it took. */
async function deployBusybox(name: string, deploy: Partial<ServiceSpec['deploy']>) {
  const id = (
    await h.api.services.create.mutate({ projectId, name, source: { type: 'image', image: 'busybox:1.37' } })
  ).id
  const current = (await h.api.services.get.query({ id })).effective
  if (!current) throw new Error('no settings')
  await h.api.services.update.mutate({
    id,
    change: {
      section: 'deploy',
      value: { ...current.deploy, stopTimeoutSeconds: 1, watchSeconds: 0, ...deploy },
    },
  })
  const started = Date.now()
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  const [d] = await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x)))
  return { deployment: d, seconds: (Date.now() - started) / 1000 }
}

describe('a command health check with an interval longer than the health timeout', () => {
  it('passes as soon as the command does, not one interval after the start', async () => {
    const { deployment, seconds } = await deployBusybox('Slow check', {
      command: ['sleep', '3600'],
      healthcheck: { type: 'command', command: ['true'], intervalSeconds: 60 },
      healthTimeoutSeconds: 30,
    })
    expect(deployment?.status, deployment?.error ?? '').toBe('active')
    // Docker would first probe after 60 s: the gate would have given up at 30 s
    expect(seconds).toBeLessThan(20)
  })

  it('says the command fails, though Docker reports "starting" for as long as the gate waits', async () => {
    const { deployment } = await deployBusybox('Failing check', {
      command: ['sleep', '3600'],
      healthcheck: { type: 'command', command: ['sh', '-c', 'echo no answer; exit 3'], intervalSeconds: 5 },
      healthTimeoutSeconds: 12,
    })
    expect(deployment?.status).toBe('failed')
    expect(deployment?.error).toContain(
      'Not healthy after 12s (Docker health status: starting; the last check exited with code 3: no answer)',
    )
  })
})

describe('a container that keeps failing under on-failure with a retry limit', () => {
  it('fails the deploy once Docker gives up, not at the health timeout', async () => {
    const { deployment, seconds } = await deployBusybox('Give up', {
      command: ['sh', '-c', 'exit 1'],
      restartPolicy: 'on-failure',
      maxRetries: 2,
      healthcheck: { type: 'uptime', seconds: 5 },
      healthTimeoutSeconds: 120,
    })
    expect(deployment?.status).toBe('failed')
    expect(deployment?.error).toContain(
      'The container exited with code 1 (Docker stopped restarting it after 2 restarts)',
    )
    expect(seconds).toBeLessThan(60)
  })
})
