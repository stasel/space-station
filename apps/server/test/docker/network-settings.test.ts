import { cidrContainsIp, splitSubnet } from '@space-station/shared'
import type Docker from 'dockerode'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { projectNamesNetwork, projectNetwork, sharedNamesNetwork, sharedNetwork } from '#/core/naming.ts'
import { execCollect } from '#/docker/exec.ts'
import { freeBlock as freeBlockOf } from './free-block.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// A network's address settings against the real Docker (engine/networks.ts): a subnet saved before the first deploy
// gives the project network the lower half of the block and its private names network the upper half; a container
// gets an address in the lower half and its private name leads to its address in the upper half. A shared network
// with Internal and a gateway across two projects: internal in Docker, which keeps the gateway (the UI says Internal
// means no route out, not no gateway), while each container still goes out through its project network. Both read
// "in sync"; a change once the networks exist is stored, pending, and Docker keeps their addresses until the user
// recreates the networks (network-recreate.test.ts). Only networks of this test's own instance are created or changed
// (the harness removes them).
//
// services.addresses and networks.projects give the addresses Docker inspects. The blocks are free 10.x.y.0/24 blocks
// (free-block.ts), never networks.suggest's: the test must not depend on what it checks.

let h: Harness
const tag = Math.floor(Math.random() * 1e6)
const project = `nset${tag}`
const otherProject = `nsetother${tag}`
const shared = `nsetnet${tag}`
let blockA = ''
let blockB = ''
/** Saved once A's networks exist: stored, never applied. */
let blockC = ''
const freeBlock = (taken: string[]) => freeBlockOf(h, taken)

async function service(pid: string, name: string, shared: string[] = []): Promise<string> {
  const id = (
    await h.api.services.create.mutate({
      projectId: pid,
      name,
      source: { type: 'image', image: 'busybox:1.37' },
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
        command: ['sleep', '86400'],
        watchSeconds: 1,
        stopTimeoutSeconds: 1,
        healthcheck: { type: 'uptime', seconds: 1 },
      },
    },
  })
  if (shared.length)
    await h.api.services.update.mutate({
      id,
      change: { section: 'networking', value: { mode: 'bridge', shared } },
    })
  return id
}

async function deployAll(pid: string) {
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId: pid })
  for (const d of await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x, 120_000))))
    expect(d.status, d.error ?? '').toBe('active')
  // active as soon as it is activated; the engine joins the names networks after that
  await Promise.all(deploymentIds.map((x) => h.panel.app.engine.whenDone(x)))
}

async function containerOf(serviceId: string): Promise<Docker.Container> {
  const name = (await h.api.services.get.query({ id: serviceId })).activeDeployment?.containerName
  if (!name) throw new Error('no active container')
  return h.panel.app.docker.get().docker.getContainer(name)
}

interface NetworkInfo {
  Internal: boolean
  Labels: Record<string, string>
  IPAM: { Config: { Subnet?: string; Gateway?: string }[] | null }
}
const inspect = async (name: string) =>
  (await h.panel.app.docker.get().docker.getNetwork(name).inspect()) as NetworkInfo
const ipOf = async (c: Docker.Container, network: string) =>
  (await c.inspect()).NetworkSettings.Networks[network]?.IPAddress ?? ''

/** The IPv4 addresses Docker's DNS gives a container for `name` (busybox nslookup; the server's own line left out). */
async function resolve(c: Docker.Container, name: string): Promise<string[]> {
  const r = await execCollect(h.panel.app.docker.get().docker, c, ['nslookup', '-type=a', name])
  return [...r.stdout.matchAll(/^Address:\s*([\d.]+)$/gm)].map((m) => m[1] ?? '')
}

beforeAll(async () => {
  h = await bootPanel()
  blockA = await freeBlock([])
  blockB = await freeBlock([blockA])
  blockC = await freeBlock([blockA, blockB])
})

afterAll(async () => {
  await h?.close()
})

describe('network settings', () => {
  it('a subnet saved before the first deploy: both networks get their halves, and names lead to the upper one', async () => {
    const halves = splitSubnet(blockA)
    if (!halves) throw new Error('no halves')
    const gateway = blockA.replace(/0\/24$/, '1')
    const id = (await h.api.projects.create.mutate({ name: 'Net settings', slug: project })).id
    const saved = await h.api.projects.setNetwork.mutate({ id, settings: { subnet: blockA, gateway } })
    expect(saved).toMatchObject({ outcome: 'saved', state: { state: 'not-created' } })
    const api = await service(id, 'api')
    const client = await service(id, 'client')
    await deployAll(id)

    const net = await inspect(projectNetwork(project))
    expect(net.Internal).toBe(false)
    expect(net.IPAM.Config?.[0]).toMatchObject({ Subnet: halves.containers, Gateway: gateway })
    const names = await inspect(projectNamesNetwork(project))
    expect(names.Internal).toBe(true)
    expect(names.IPAM.Config?.[0]).toMatchObject({ Subnet: halves.names })

    const apiC = await containerOf(api)
    const ip = await ipOf(apiC, projectNetwork(project))
    const namesIp = await ipOf(apiC, projectNamesNetwork(project))
    expect(cidrContainsIp(halves.containers, ip), ip).toBe(true)
    expect(cidrContainsIp(halves.names, namesIp), namesIp).toBe(true)
    // the private names lead to the api's address on the names network, short and full
    const clientC = await containerOf(client)
    expect(await resolve(clientC, 'api')).toEqual([namesIp])
    expect(await resolve(clientC, `api.${project}.internal`)).toEqual([namesIp])
    // and the client's way out is the project network's gateway
    const route = await execCollect(h.panel.app.docker.get().docker, clientC, [
      'ip',
      'route',
      'show',
      'default',
    ])
    expect(route.stdout).toMatch(new RegExp(`^default via ${gateway.replaceAll('.', '\\.')} `))

    const report = await h.api.projects.network.query({ id })
    expect(report.state).toMatchObject({ state: 'in-sync', differences: [] })
    expect(report.members.map((m) => [m.serviceSlug, m.status, m.ip, m.namesIp])).toEqual([
      ['api', 'online', ip, namesIp],
      [
        'client',
        'online',
        await ipOf(clientC, projectNetwork(project)),
        await ipOf(clientC, projectNamesNetwork(project)),
      ],
    ])
    expect(report.others).toEqual([])
    // the service sheet's addresses are the inspected ones, on the project network alone (not the proxy's)
    expect(await h.api.services.addresses.query({ id: api })).toEqual({
      unavailable: null,
      networks: [{ network: projectNetwork(project), kind: 'project', slug: project, ip, namesIp }],
    })
    // and the Networks page's row of the project has the same report
    expect((await h.api.networks.projects.query()).find((p) => p.slug === project)).toMatchObject({
      id,
      unreadable: null,
      settings: { subnet: blockA, gateway },
      state: { state: 'in-sync', docker: { network: { subnet: halves.containers, gateway, ours: true } } },
      members: report.members,
    })

    // once the networks exist, a change is stored but Docker keeps their addresses: nothing is recreated
    const moved = await h.api.projects.setNetwork.mutate({ id, settings: { subnet: blockC } })
    expect(moved.outcome).toBe('pending')
    expect(moved.state.state).toBe('differs')
    expect(moved.state.differences).toHaveLength(2)
    expect((await inspect(projectNetwork(project))).IPAM.Config?.[0]?.Subnet).toBe(halves.containers)
    expect(await ipOf(apiC, projectNetwork(project))).toBe(ip)
    expect((await h.api.projects.network.query({ id })).settings).toEqual({ subnet: blockC })
  })

  it('an internal shared network across two projects: internal in Docker, the way out through the project network', async () => {
    const halves = splitSubnet(blockB)
    if (!halves) throw new Error('no halves')
    const gateway = blockB.replace(/0\/24$/, '5')
    const created = await h.api.networks.create.mutate({
      slug: shared,
      description: 'internal',
      settings: { subnet: blockB, gateway, internal: true },
    })
    expect(created.warnings).toEqual([])
    const a = (await h.api.projects.create.mutate({ name: 'Net settings A', slug: `${otherProject}a` })).id
    const b = (await h.api.projects.create.mutate({ name: 'Net settings B', slug: `${otherProject}b` })).id
    const db = await service(a, 'db', [shared])
    const web = await service(b, 'web', [shared])
    await deployAll(a)
    await deployAll(b)

    const net = await inspect(sharedNetwork(shared))
    expect(net.Internal).toBe(true)
    // Docker keeps the gateway of an internal network: Internal means no route out, not no gateway
    expect(net.IPAM.Config?.[0]).toMatchObject({ Subnet: halves.containers, Gateway: gateway })
    const names = await inspect(sharedNamesNetwork(shared))
    expect(names.Internal).toBe(true)
    expect(names.IPAM.Config?.[0]?.Subnet).toBe(halves.names)

    const dbC = await containerOf(db)
    const webC = await containerOf(web)
    const dbNamesIp = await ipOf(dbC, sharedNamesNetwork(shared))
    expect(cidrContainsIp(halves.containers, await ipOf(dbC, sharedNetwork(shared)))).toBe(true)
    expect(cidrContainsIp(halves.names, dbNamesIp)).toBe(true)
    // the web of the other project reaches the db by its full private name, over the shared names network
    expect(await resolve(webC, `db.${otherProject}a.internal`)).toEqual([dbNamesIp])
    // Internal leaves the way out alone: the default route goes through the project network's gateway, never the
    // shared network
    const route = await execCollect(h.panel.app.docker.get().docker, webC, ['ip', 'route', 'show', 'default'])
    const projectGateway =
      (await inspect(projectNetwork(`${otherProject}b`))).IPAM.Config?.[0]?.Gateway ?? '?'
    expect(route.stdout).toMatch(new RegExp(`^default via ${projectGateway.replaceAll('.', '\\.')} `))
    // (busybox prints the whole table: its default line is the one that counts)
    const via = /^default via (\S+)/m.exec(route.stdout)?.[1] ?? ''
    expect(cidrContainsIp(blockB, via), route.stdout).toBe(false)

    // the db's addresses: its project's network first, then the shared one, as Docker has them
    const dbProject = `${otherProject}a`
    expect(await h.api.services.addresses.query({ id: db })).toEqual({
      unavailable: null,
      networks: [
        {
          network: projectNetwork(dbProject),
          kind: 'project',
          slug: dbProject,
          ip: await ipOf(dbC, projectNetwork(dbProject)),
          namesIp: await ipOf(dbC, projectNamesNetwork(dbProject)),
        },
        {
          network: sharedNetwork(shared),
          kind: 'shared',
          slug: shared,
          ip: await ipOf(dbC, sharedNetwork(shared)),
          namesIp: dbNamesIp,
        },
      ],
    })

    const listed = (await h.api.networks.list.query()).find((n) => n.slug === shared)
    expect(listed).toMatchObject({
      created: true,
      settings: { subnet: blockB, gateway, internal: true },
      state: {
        state: 'in-sync',
        differences: [],
        docker: { network: { subnet: halves.containers, gateway, internal: true, ours: true } },
      },
    })
    expect(listed?.members.map((m) => [m.label, m.ip !== null, m.namesIp])).toEqual([
      [`${otherProject}a/db`, true, dbNamesIp],
      [`${otherProject}b/web`, true, await ipOf(webC, sharedNamesNetwork(shared))],
    ])
  })
})
