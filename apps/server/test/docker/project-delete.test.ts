import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { projectNamesNetwork, projectNetwork } from '#/core/naming.ts'
import { isOurs, LABEL } from '#/docker/labels.ts'
import { removeProjectNetworks } from '#/engine/infra.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// Deleting a project removes its networks, so a project created again with the same slug deploys onto new ones;
// a same-named network the panel did not create survives the delete and still stops a deploy.

let h: Harness
const tag = Math.floor(Math.random() * 1e6)
const project = `pdel${tag}`
const foreign = `pdelforeign${tag}`
/** The test's own networks and containers (not the panel's), removed at the end. */
const own = { networks: [] as string[], containers: [] as string[] }

beforeAll(async () => {
  h = await bootPanel()
})

afterAll(async () => {
  if (!h) return
  const { docker } = h.panel.app.docker.get()
  for (const id of own.containers)
    await docker
      .getContainer(id)
      .remove({ force: true })
      .catch(() => {})
  for (const name of own.networks)
    await docker
      .getNetwork(name)
      .remove()
      .catch(() => {})
  await h.close()
})

async function network(name: string) {
  const { docker } = h.panel.app.docker.get()
  const nets = await docker.listNetworks({ filters: { name: [name] } })
  return nets.find((n) => n.Name === name)
}

/** The network, once it exists: a deployment is active just before its container joins the names network. */
async function networkSoon(name: string) {
  for (let until = Date.now() + 10_000; Date.now() < until; ) {
    const net = await network(name)
    if (net) return net
    await new Promise((r) => setTimeout(r, 200))
  }
  return undefined
}

/** A busybox service that is up after a second, staged in the project. */
async function stageService(projectId: string, name: string): Promise<string> {
  const id = (
    await h.api.services.create.mutate({
      projectId,
      name,
      source: { type: 'image', image: 'busybox:1.37' },
      ports: [],
      variables: [],
    })
  ).id
  const deploy = (await h.api.services.get.query({ id })).effective?.deploy
  if (!deploy) throw new Error('no deploy settings')
  await h.api.services.update.mutate({
    id,
    change: {
      section: 'deploy',
      value: {
        ...deploy,
        command: ['sleep', '3600'],
        watchSeconds: 1,
        stopTimeoutSeconds: 1,
        healthcheck: { type: 'uptime', seconds: 1 },
      },
    },
  })
  return id
}

async function deploy(projectId: string) {
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  return Promise.all(deploymentIds.map((id) => waitForDeployment(h, id, 120_000)))
}

async function deleteService(projectId: string, serviceId: string, slug: string) {
  await h.api.services.stageDelete.mutate({ id: serviceId, confirm: slug, withVolumes: false })
  const { deleteErrors } = await h.api.changes.deploy.mutate({ projectId })
  expect(deleteErrors).toEqual([])
}

describe('deleting a project', () => {
  const nets = [projectNetwork(project), projectNamesNetwork(project)]

  it('removes the networks Space station created for it once its services are gone', async () => {
    const { id: projectId } = await h.api.projects.create.mutate({ name: 'Delete me', slug: project })
    const serviceId = await stageService(projectId, 'app')
    const [d] = await deploy(projectId)
    expect(d?.status, d?.error ?? '').toBe('active')
    for (const name of nets) expect(await networkSoon(name), name).toBeDefined()

    await expect(h.api.projects.delete.mutate({ id: projectId })).rejects.toThrow(/services of this project/)
    await deleteService(projectId, serviceId, 'app')
    await h.api.projects.delete.mutate({ id: projectId })
    for (const name of nets) expect(await network(name), name).toBeUndefined()
  })

  it('lets a new project with the same slug deploy onto new networks', async () => {
    const { id: projectId } = await h.api.projects.create.mutate({ name: 'Again', slug: project })
    const serviceId = await stageService(projectId, 'app')
    const [d] = await deploy(projectId)
    expect(d?.status, d?.error ?? '').toBe('active')
    for (const name of nets) {
      const labels = (await networkSoon(name))?.Labels
      expect(isOurs(labels, h.panel.app.instanceId), name).toBe(true)
      expect(labels?.[LABEL.project]).toBe(project)
    }

    // a stopped container on the project network would fail to start without it: the network stays
    const { docker } = h.panel.app.docker.get()
    await deleteService(projectId, serviceId, 'app')
    const stray = await docker.createContainer({
      Image: 'busybox:1.37',
      Cmd: ['true'],
      Labels: { review: 'true' },
      HostConfig: { NetworkMode: projectNetwork(project) },
    })
    own.containers.push(stray.id)
    await h.api.projects.delete.mutate({ id: projectId })
    expect(await network(projectNetwork(project))).toBeDefined()
    expect(await network(projectNamesNetwork(project))).toBeUndefined()

    await stray.remove({ force: true })
    await removeProjectNetworks(h.panel.app, { slug: project })
    expect(await network(projectNetwork(project))).toBeUndefined()
  })

  it('keeps same-named networks Space station did not create, which still stop a deploy', async () => {
    const { docker } = h.panel.app.docker.get()
    const names = [projectNetwork(foreign), projectNamesNetwork(foreign)]
    for (const name of names) {
      await docker.createNetwork({ Name: name, Driver: 'bridge', Labels: { review: 'true' } })
      own.networks.push(name)
    }
    const { id: projectId } = await h.api.projects.create.mutate({ name: 'Foreign', slug: foreign })
    const serviceId = await stageService(projectId, 'app')
    const [d] = await deploy(projectId)
    expect(d?.status).toBe('failed')
    expect(d?.error).toMatch(/already exists and was not created by this Space station/)

    await deleteService(projectId, serviceId, 'app')
    await h.api.projects.delete.mutate({ id: projectId })
    expect(await h.api.projects.list.query()).not.toContainEqual(expect.objectContaining({ slug: foreign }))
    for (const name of names) expect((await network(name))?.Labels, name).toEqual({ review: 'true' })
  })
})
