import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { projectNamesNetwork, projectNetwork, volumeName } from '#/core/naming.ts'
import { isOurs, LABEL } from '#/docker/labels.ts'
import { removeProjectNetworks } from '#/engine/infra.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// Deleting a project removes its networks, so a project created again with the same slug deploys onto new ones;
// a same-named network the panel did not create survives the delete and still stops a deploy. Deleting it with its
// services removes their containers too, and with their volumes the volumes only they mount, while a volume a service
// of another project mounts stays. Volume names carry this run's tag: the Docker test files share one Docker prefix.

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

/** A busybox service that is up after a second, staged in the project, with these volumes mounted. */
async function stageService(projectId: string, name: string, volumes: string[] = []): Promise<string> {
  const id = (
    await h.api.services.create.mutate({
      projectId,
      name,
      source: { type: 'image', image: 'busybox:1.37' },
      ports: [],
      variables: [],
      mounts: volumes.map((volume) => ({ type: 'volume', volume, target: `/${volume}`, readOnly: false })),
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

    await expect(h.api.projects.delete.mutate({ id: projectId, confirm: project })).rejects.toThrow(
      /services of this project/,
    )
    await deleteService(projectId, serviceId, 'app')
    await h.api.projects.delete.mutate({ id: projectId, confirm: project })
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
    await h.api.projects.delete.mutate({ id: projectId, confirm: project })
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
    await h.api.projects.delete.mutate({ id: projectId, confirm: foreign })
    expect(await h.api.projects.list.query()).not.toContainEqual(expect.objectContaining({ slug: foreign }))
    for (const name of names) expect((await network(name))?.Labels, name).toEqual({ review: 'true' })
  })
})

describe('deleting a project with its services', () => {
  const cascade = `pdelcascade${tag}`
  const other = `pdelother${tag}`
  const vol = { shared: `pdel${tag}-shared`, other: `pdel${tag}-other` }
  const folder = (volume: string) => join(h.panel.app.cfg.dataDir, 'volumes', volume)

  /** The containers Space station created for the service, by its id. */
  async function containersOf(serviceId: string) {
    const { docker } = h.panel.app.docker.get()
    return docker.listContainers({ all: true, filters: { label: [`${LABEL.serviceId}=${serviceId}`] } })
  }
  async function volumeExists(volume: string) {
    const { docker } = h.panel.app.docker.get()
    return docker
      .getVolume(volumeName(volume))
      .inspect()
      .then(
        () => true,
        () => false,
      )
  }

  it('removes their containers, its networks and the volumes only they mount; keeps one another project mounts', async () => {
    const { id: otherId } = await h.api.projects.create.mutate({ name: 'Other', slug: other })
    const { id: projectId } = await h.api.projects.create.mutate({ name: 'Cascade', slug: cascade })
    // two services of the project on one volume, and a volume a service of another project mounts too
    const one = await stageService(projectId, 'one', [vol.shared, vol.other])
    const two = await stageService(projectId, 'two', [vol.shared])
    const keep = await stageService(otherId, 'keep', [vol.other])
    for (const d of [...(await deploy(projectId)), ...(await deploy(otherId))])
      expect(d?.status, d?.error ?? '').toBe('active')
    for (const name of [projectNetwork(cascade), projectNamesNetwork(cascade)])
      expect(await networkSoon(name), name).toBeDefined()
    for (const id of [one, two]) expect(await containersOf(id)).not.toEqual([])
    for (const v of [vol.shared, vol.other]) expect(existsSync(folder(v)), v).toBe(true)

    // what the dialog shows beforehand, by the same rules
    const preview = await h.api.projects.deletePreview.query({ id: projectId })
    expect(preview.services.map((s) => s.slug)).toEqual(['one', 'two'])
    expect(preview.volumes).toEqual([
      { volume: vol.shared, keptBecause: null },
      { volume: vol.other, keptBecause: `used by ${other}/keep` },
    ])

    const result = await h.api.projects.delete.mutate({
      id: projectId,
      deleteServices: true,
      withVolumes: true,
      confirm: cascade,
    })
    expect(result).toMatchObject({
      services: ['one', 'two'],
      removedVolumes: [vol.shared],
      keptVolumes: [`${vol.other} (used by ${other}/keep)`],
      failedVolumes: [],
    })
    expect(await h.api.projects.list.query()).not.toContainEqual(expect.objectContaining({ slug: cascade }))
    for (const id of [one, two]) expect(await containersOf(id), id).toEqual([])
    for (const name of [projectNetwork(cascade), projectNamesNetwork(cascade)])
      expect(await network(name), name).toBeUndefined()
    expect(await volumeExists(vol.shared)).toBe(false)
    expect(existsSync(folder(vol.shared))).toBe(false)
    // the other project's service still runs on its volume
    expect(await volumeExists(vol.other)).toBe(true)
    expect(existsSync(folder(vol.other))).toBe(true)
    expect((await containersOf(keep)).map((c) => c.State)).toEqual(['running'])

    // and once that project goes with its volumes, the last one goes too
    await h.api.projects.delete.mutate({
      id: otherId,
      deleteServices: true,
      withVolumes: true,
      confirm: other,
    })
    expect(await volumeExists(vol.other)).toBe(false)
    expect(existsSync(folder(vol.other))).toBe(false)
  })
})
