import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getService } from '#/core/records.ts'
import { readDeploymentLog } from '#/engine/logger.ts'
import { bootPanel, findFreePort, type Harness, waitForDeployment } from './harness.ts'

// The deploy pipeline against the real Docker: what a failed deploy leaves behind for a service that was stopped.

let h: Harness
let projectId = ''
const project = `itest${Math.floor(Math.random() * 1e6)}`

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

async function deployStaged() {
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  return Promise.all(deploymentIds.map((id) => waitForDeployment(h, id)))
}

beforeAll(async () => {
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Deploy run', slug: project })).id
})

afterAll(async () => {
  await h?.close()
})

describe('a failed deploy of a stopped service', () => {
  it('leaves the previous container stopped with restart policy no, and fails on the health step', async () => {
    const serviceId = (
      await h.api.services.create.mutate({
        projectId,
        name: 'Web',
        source: { type: 'image', image: 'nginx:alpine' },
        ports: [
          {
            containerPort: 80,
            protocol: 'tcp',
            name: 'http',
            proxy: [],
            host: { hostPort: await findFreePort(), hostIp: '127.0.0.1' },
          },
        ],
        variables: [],
      })
    ).id
    await h.api.services.update.mutate({
      id: serviceId,
      change: { section: 'deploy', value: deploySettings },
    })
    const [first] = await deployStaged()
    expect(first?.status, first?.error ?? '').toBe('active')
    const name = first?.containerName
    if (!name) throw new Error('no container')
    const { docker } = h.panel.app.docker.get()
    const previous = docker.getContainer(name)

    await h.api.services.stop.mutate({ id: serviceId })
    expect((await previous.inspect()).State.Running).toBe(false)

    // a new container is needed (the host port moves it to recreate), and it exits at once
    await h.api.services.update.mutate({
      id: serviceId,
      change: {
        section: 'deploy',
        value: { ...deploySettings, entrypoint: ['sh', '-c', 'exit 3'], restartPolicy: 'no' },
      },
    })
    const [d] = await deployStaged()
    expect(d?.status).toBe('failed')
    expect(d?.strategy).toBe('recreate')
    expect(d?.error).toMatch(/exited with code 3/)
    const steps = (await h.api.deployments.get.query({ id: d?.id ?? '' })).steps
    expect(steps.map((s) => [s.step, s.status])).toEqual([
      ['source', 'done'],
      ['infrastructure', 'done'],
      ['stop-previous', 'done'],
      ['create', 'done'],
      ['start', 'done'],
      ['health', 'failed'],
    ])

    const info = await previous.inspect()
    expect(info.State.Running).toBe(false)
    expect(info.HostConfig.RestartPolicy?.Name).toBe('no')
    expect(getService(h.panel.app, serviceId)?.desiredState).toBe('stopped')
    expect(readDeploymentLog(h.panel.app, d?.id ?? '').map((l) => l.m)).toContain(
      'The previous deployment stays stopped, as the service was before this deployment',
    )
  })
})
