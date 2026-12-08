import type { ServiceSpecInput, Ulimit } from '@space-station/shared'
import type Docker from 'dockerode'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getDeployment, getService } from '#/core/records.ts'
import { tailContainerLogs } from '#/docker/logs.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// Ulimits against the real Docker: a busybox container prints its own limits, which must be the service's.

let h: Harness
let projectId = ''
let serviceId = ''
const project = `ulimits${Math.floor(Math.random() * 1e6)}`

beforeAll(async () => {
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Ulimits', slug: project })).id
  serviceId = (
    await h.api.services.create.mutate({
      projectId,
      name: 'limits',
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
        // prints the limits it runs with, then stops at once on SIGTERM
        command: ['sh', '-c', 'cat /proc/self/limits; trap "exit 0" TERM; while true; do sleep 1; done'],
        stopTimeoutSeconds: 1,
        healthcheck: { type: 'uptime', seconds: 1 },
        watchSeconds: 1,
      },
    },
  })
})

afterAll(async () => {
  await h?.close()
})

/** Stages these resources, applies the project and returns the new deployment once it is active. */
async function deploy(resources: NonNullable<ServiceSpecInput['resources']>) {
  await h.api.services.update.mutate({ id: serviceId, change: { section: 'resources', value: resources } })
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  expect(deploymentIds).toHaveLength(1)
  const d = await waitForDeployment(h, deploymentIds[0] ?? '')
  expect(d.status, d.error ?? '').toBe('active')
  await h.panel.app.engine.whenDone(d.id)
  const row = getDeployment(h.panel.app, getService(h.panel.app, serviceId)?.activeDeploymentId ?? '')
  if (!row?.container_id) throw new Error('no container')
  return row
}

/** The soft and hard limit of one /proc/self/limits row ("Max processes"), as the container printed them. */
async function printed(containerId: string): Promise<(row: string) => string[]> {
  const { docker } = h.panel.app.docker.get()
  const lines = (await tailContainerLogs(docker, containerId, 100)).map((l) => l.m)
  return (row) => {
    const line = lines.find((l) => l.startsWith(row))
    if (!line) throw new Error(`${row} not in ${lines.join('\n')}`)
    return line.slice(row.length).trim().split(/\s+/).slice(0, 2)
  }
}

async function ulimitsOf(containerId: string): Promise<Docker.Ulimit[]> {
  const { docker } = h.panel.app.docker.get()
  return (await docker.getContainer(containerId).inspect()).HostConfig.Ulimits ?? []
}

describe('ulimits', () => {
  it('run the container with the soft and hard limits of the service, -1 as unlimited', async () => {
    const effective = (await h.api.services.get.query({ id: serviceId })).effective
    if (!effective) throw new Error('no settings')
    const ulimits: Ulimit[] = [
      { name: 'nproc', soft: 512, hard: 1024 },
      { name: 'nofile', soft: 4096, hard: 8192 },
      { name: 'core', soft: -1, hard: -1 },
    ]
    const d = await deploy({ ...effective.resources, ulimits })
    const limit = await printed(d.container_id ?? '')
    expect(limit('Max processes')).toEqual(['512', '1024'])
    expect(limit('Max open files')).toEqual(['4096', '8192'])
    expect(limit('Max core file size')).toEqual(['unlimited', 'unlimited'])
    expect(await ulimitsOf(d.container_id ?? '')).toEqual(
      expect.arrayContaining([
        { Name: 'nproc', Soft: 512, Hard: 1024 },
        { Name: 'nofile', Soft: 4096, Hard: 8192 },
        { Name: 'core', Soft: -1, Hard: -1 },
      ]),
    )
    // Docker reports them as the panel set them: no drift
    expect(await h.api.services.checkDrift.mutate({ id: serviceId })).toEqual({ checked: true, drift: null })

    // a changed ulimit needs a new container
    const before = d.container_id
    const next = await deploy({ ...effective.resources, ulimits: [{ ...ulimits[0], hard: 2048 } as Ulimit] })
    expect(next.strategy).not.toBe('live')
    expect(next.container_id).not.toBe(before)
    const changed = await printed(next.container_id ?? '')
    expect(changed('Max processes')).toEqual(['512', '2048'])
  })

  it('take the open-files limit as clients from before ulimits send it', async () => {
    const d = await deploy({
      cpus: null,
      memoryMb: null,
      memoryReservationMb: null,
      allowSwap: false,
      pidsLimit: null,
      nofile: 2048,
      shmSizeMb: null,
    })
    expect((await h.api.services.get.query({ id: serviceId })).effective?.resources.ulimits).toEqual([
      { name: 'nofile', soft: 2048, hard: 2048 },
    ])
    expect((await printed(d.container_id ?? ''))('Max open files')).toEqual(['2048', '2048'])
  })
})
