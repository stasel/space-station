import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getDeployment, getService } from '#/core/records.ts'
import { tailContainerLogs } from '#/docker/logs.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// Supplementary groups against the real Docker: a busybox container that runs as a user that is not root prints the
// groups it has, which must include the service's, by name and by number.

let h: Harness
let projectId = ''
let serviceId = ''
const project = `groups${Math.floor(Math.random() * 1e6)}`

beforeAll(async () => {
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Groups', slug: project })).id
  serviceId = (
    await h.api.services.create.mutate({
      projectId,
      name: 'groups',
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
        // prints its user and groups, then stops at once on SIGTERM
        command: ['sh', '-c', 'id; trap "exit 0" TERM; while true; do sleep 1; done'],
        user: '1000:1000',
        stopTimeoutSeconds: 1,
        healthcheck: { type: 'uptime', seconds: 1 },
        watchSeconds: 1,
      },
    },
  })
  await h.api.services.update.mutate({
    id: serviceId,
    change: {
      section: 'advanced',
      value: { ...effective.advanced, groupAdd: ['dialout', '110'] },
    },
  })
})

afterAll(async () => {
  await h?.close()
})

describe('supplementary groups', () => {
  it("run the container with the service's groups, by name from the image and by number", async () => {
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    const d = await waitForDeployment(h, deploymentIds[0] ?? '')
    expect(d.status, d.error ?? '').toBe('active')
    await h.panel.app.engine.whenDone(d.id)
    const row = getDeployment(h.panel.app, getService(h.panel.app, serviceId)?.activeDeploymentId ?? '')
    if (!row?.container_id) throw new Error('no container')
    const { docker } = h.panel.app.docker.get()
    expect((await docker.getContainer(row.container_id).inspect()).HostConfig.GroupAdd).toEqual([
      'dialout',
      '110',
    ])
    const lines = (await tailContainerLogs(docker, row.container_id, 20)).map((l) => l.m)
    const id = lines.find((l) => l.startsWith('uid=')) ?? lines.join('\n')
    // the name is looked up in the image's /etc/group (busybox numbers it 18)
    expect(id).toMatch(/^uid=1000 gid=1000 groups=.*\b\d+\(dialout\)/)
    expect(id).toMatch(/groups=.*\b110\b/)
  })
})
