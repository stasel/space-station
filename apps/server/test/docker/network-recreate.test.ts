import { cidrContainsIp, splitSubnet } from '@space-station/shared'
import type Docker from 'dockerode'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Panel, startPanel } from '#/bootstrap.ts'
import { projectNamesNetwork, projectNetwork, sharedNamesNetwork, sharedNetwork } from '#/core/naming.ts'
import { listAudit } from '#/db/audit.ts'
import { execCollect } from '#/docker/exec.ts'
import { removeLocalFolder } from '#/docker/folder-helper.ts'
import { instanceFilter } from '#/docker/labels.ts'
import { NAMES_PRIORITY } from '#/engine/spec-to-container.ts'
import { fixedHostReader } from '#/metrics/host.ts'
import { freeBlock } from './free-block.ts'
import { bootPanel, findFreePort, type Harness, waitForDeployment } from './harness.ts'

// Recreating a project's networks with new settings against the real Docker (engine/network-recreate.ts): the same
// containers, not restarted (same ids, same start times), get addresses in the new halves; a private name still leads
// to the names network's address, now in the upper half, the default route goes through the project network's new
// gateway, and a published port still reaches its container. A service stopped meanwhile stays stopped and starts
// afterwards on the new networks. When Docker refuses the new block (another network takes it between the check and
// the create), the networks are put back with the old addresses and every container on them, and the settings still
// differ. A container on the network that Space station did not create (the test's own, with its own labels, removed
// afterwards) refuses the recreate, and nothing changes. A shared network (`s-<slug>` and its `_names` twin) that
// services of two projects use is recreated the same way: the same containers, new addresses in the new halves, each
// project's service still reaching the other's by its private name over it, their aliases and endpoint priorities as
// before, the way out still through each one's project network. A recreate that Docker's going away left neither done
// nor undone is finished when Space station starts again (bootstrap.ts runs resumeNetworkRecreates): a second panel
// on the same data dir. Only networks and containers of this test's own instances are created or changed (the harness, or the
// test itself, removes them), and the test's own helpers and blocker network, removed at once.

let h: Harness
const tag = Math.floor(Math.random() * 1e6)
const project = `nrec${tag}`
const net = projectNetwork(project)
const names = projectNamesNetwork(project)
/** The block the networks are created with, the one they are recreated with, and one Docker refuses. */
let blockOld = ''
let blockNew = ''
let blockRefused = ''
/** The shared network's blocks: the one it is created with, and the one it is recreated with. */
const sharedBlocks: string[] = []
let projectId = ''
const ids = { api: '', client: '', worker: '' }
/** The api's published port, where busybox's httpd answers. */
let hostPort = 0

const docker = () => h.panel.app.docker.get().docker

async function service(
  pid: string,
  name: string,
  o: {
    command?: string[]
    ports?: { containerPort: number; protocol: 'tcp'; hostPort: number; hostIp: string }[]
    /** Shared networks it joins. */
    shared?: string[]
  } = {},
  on: Harness = h,
): Promise<string> {
  const id = (
    await on.api.services.create.mutate({
      projectId: pid,
      name,
      source: { type: 'image', image: 'busybox:1.37' },
      ...(o.ports ? { ports: o.ports } : {}),
    })
  ).id
  const deploy = (await on.api.services.get.query({ id })).effective?.deploy
  if (!deploy) throw new Error('no deploy settings')
  await on.api.services.update.mutate({
    id,
    change: {
      section: 'deploy',
      value: {
        ...deploy,
        command: o.command ?? ['sleep', '86400'],
        watchSeconds: 1,
        stopTimeoutSeconds: 1,
        healthcheck: { type: 'uptime', seconds: 1 },
      },
    },
  })
  if (o.shared)
    await on.api.services.update.mutate({
      id,
      change: { section: 'networking', value: { mode: 'bridge', shared: o.shared } },
    })
  return id
}

async function containerOf(serviceId: string, on: Harness = h): Promise<Docker.Container> {
  const name = (await on.api.services.get.query({ id: serviceId })).activeDeployment?.containerName
  if (!name) throw new Error('no active container')
  return on.panel.app.docker.get().docker.getContainer(name)
}

interface NetworkInfo {
  Id: string
  Internal: boolean
  IPAM: { Config: { Subnet?: string; Gateway?: string }[] | null }
}
const inspect = async (name: string) => (await docker().getNetwork(name).inspect()) as NetworkInfo

/** What a recreate must keep (id, start time, running or not) and what it changes (the addresses). */
async function snapshot(c: Docker.Container) {
  const i = await c.inspect()
  return {
    id: i.Id,
    startedAt: i.State.StartedAt,
    running: i.State.Running,
    ip: i.NetworkSettings.Networks[net]?.IPAddress ?? null,
    namesIp: i.NetworkSettings.Networks[names]?.IPAddress ?? null,
    networks: Object.keys(i.NetworkSettings.Networks).sort(),
  }
}

/**
 * What the api's published port answers in Docker's own network namespace (busybox's httpd: a 404 is an answer): from
 * a helper container on the host network, the test's own, removed at once. Not from this process: on Docker Desktop
 * the Mac's own forward of a port goes on to the container's old address until the container restarts, while Docker
 * itself maps it to the new one (server-setup.md says so).
 */
async function published(): Promise<string> {
  const helper = await docker().createContainer({
    Image: 'busybox:1.37',
    Cmd: ['wget', '-T', '5', '-qO-', '-S', `http://127.0.0.1:${hostPort}/`],
    Labels: { 'space-station-test.helper': String(tag) },
    HostConfig: { NetworkMode: 'host' },
  })
  try {
    await helper.start()
    await helper.wait()
    const out = (await helper.logs({ stdout: true, stderr: true })).toString()
    return /HTTP\/1\.[01] (\d+)/.exec(out)?.[1] ?? out
  } finally {
    await helper.remove({ force: true })
  }
}

/** The IPv4 addresses Docker's DNS gives a container for `name` (busybox nslookup; the server's own line left out). */
async function resolve(c: Docker.Container, name: string): Promise<string[]> {
  const r = await execCollect(docker(), c, ['nslookup', '-type=a', name])
  return [...r.stdout.matchAll(/^Address:\s*([\d.]+)$/gm)].map((m) => m[1] ?? '')
}

/** The status line busybox's httpd answers `name` with from inside `c` (a 404 is an answer), or what went wrong. */
async function reach(c: Docker.Container, name: string): Promise<string> {
  const r = await execCollect(docker(), c, ['wget', '-T', '5', '-qO-', '-S', `http://${name}/`])
  return /HTTP\/1\.[01] (\d+)/.exec(r.stderr)?.[1] ?? `${r.stdout}${r.stderr}`.trim()
}

const defaultVia = async (c: Docker.Container) =>
  /^default via (\S+)/m.exec(
    (await execCollect(docker(), c, ['ip', 'route', 'show', 'default'])).stdout,
  )?.[1] ?? ''

beforeAll(async () => {
  h = await bootPanel()
  blockOld = await freeBlock(h, [])
  blockNew = await freeBlock(h, [blockOld])
  blockRefused = await freeBlock(h, [blockOld, blockNew])

  projectId = (await h.api.projects.create.mutate({ name: 'Net recreate', slug: project })).id
  await h.api.projects.setNetwork.mutate({ id: projectId, settings: { subnet: blockOld } })
  hostPort = await findFreePort()
  ids.api = await service(projectId, 'api', {
    command: ['httpd', '-f', '-p', '80', '-h', '/tmp'],
    ports: [{ containerPort: 80, protocol: 'tcp', hostPort, hostIp: '127.0.0.1' }],
  })
  ids.client = await service(projectId, 'client')
  ids.worker = await service(projectId, 'worker')
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  for (const d of await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x, 120_000))))
    expect(d.status, d.error ?? '').toBe('active')
  // active as soon as it is activated; the engine joins the names networks after that
  await Promise.all(deploymentIds.map((x) => h.panel.app.engine.whenDone(x)))
  await h.api.services.stop.mutate({ id: ids.worker })
})

afterAll(async () => {
  await h?.close()
})

describe('recreating a network', () => {
  it('reconnects the same containers in place with addresses in the new halves, nothing restarted', async () => {
    const halves = splitSubnet(blockNew)
    if (!halves) throw new Error('no halves')
    const gateway = blockNew.replace(/0\/24$/, '1')
    const api = await containerOf(ids.api)
    const client = await containerOf(ids.client)
    const worker = await containerOf(ids.worker)
    const before = await Promise.all([api, client, worker].map(snapshot))
    expect(before.map((b) => b.running)).toEqual([true, true, false])
    expect(await published()).toBe('404')
    const oldIds = { net: (await inspect(net)).Id, names: (await inspect(names)).Id }

    const saved = await h.api.projects.setNetwork.mutate({
      id: projectId,
      settings: { subnet: blockNew, gateway },
    })
    expect(saved).toMatchObject({ outcome: 'pending', state: { state: 'differs' } })
    const preview = await h.api.networks.recreatePreview.query({ kind: 'project', id: projectId })
    expect(preview.refusals).toEqual([])
    expect(preview.halves).toEqual(halves)
    expect(preview.containers.map((c) => c.service).sort()).toEqual(
      [`${project}/api`, `${project}/client`, `${project}/worker`].sort(),
    )

    const result = await h.api.networks.recreate.mutate({ kind: 'project', id: projectId })
    expect(result.state).toMatchObject({ state: 'in-sync', differences: [] })
    expect(result.containers).toHaveLength(3)

    // new networks with the new halves
    const after = { net: await inspect(net), names: await inspect(names) }
    expect(after.net.Id).not.toBe(oldIds.net)
    expect(after.names.Id).not.toBe(oldIds.names)
    expect(after.net.IPAM.Config?.[0]).toMatchObject({ Subnet: halves.containers, Gateway: gateway })
    expect(after.names).toMatchObject({ Internal: true, IPAM: { Config: [{ Subnet: halves.names }] } })

    // the same containers, not restarted, on the same networks, with new addresses
    const now = await Promise.all([api, client, worker].map(snapshot))
    expect(now.map((n) => [n.id, n.startedAt, n.running, n.networks])).toEqual(
      before.map((b) => [b.id, b.startedAt, b.running, b.networks]),
    )
    for (const n of now.slice(0, 2)) {
      expect(cidrContainsIp(halves.containers, n.ip ?? ''), n.ip ?? '').toBe(true)
      expect(cidrContainsIp(halves.names, n.namesIp ?? ''), n.namesIp ?? '').toBe(true)
    }
    // the private names lead to the api's address on the new names network
    expect(await resolve(client, 'api')).toEqual([now[0]?.namesIp])
    expect(await resolve(client, `api.${project}.internal`)).toEqual([now[0]?.namesIp])
    // and the way out is the project network's new gateway, never the internal names network
    expect(await defaultVia(client)).toBe(gateway)
    // the published port still reaches the api: Docker maps it to the container's new address
    expect(await published()).toBe('404')

    const report = await h.api.projects.network.query({ id: projectId })
    expect(report.state.state).toBe('in-sync')
    expect(report.members.find((m) => m.serviceSlug === 'api')).toMatchObject({
      ip: now[0]?.ip,
      namesIp: now[0]?.namesIp,
    })

    // the stopped worker starts on the new networks
    await h.api.services.start.mutate({ id: ids.worker })
    const started = await snapshot(worker)
    expect(started.running).toBe(true)
    expect(cidrContainsIp(halves.containers, started.ip ?? ''), started.ip ?? '').toBe(true)
    expect(cidrContainsIp(halves.names, started.namesIp ?? ''), started.namesIp ?? '').toBe(true)
    expect(await resolve(client, 'worker')).toEqual([started.namesIp])
  })

  it('puts the networks back as they were when Docker refuses the new block', async () => {
    const halves = splitSubnet(blockRefused)
    if (!halves) throw new Error('no halves')
    const api = await containerOf(ids.api)
    const client = await containerOf(ids.client)
    const before = await Promise.all([api, client].map(snapshot))
    await h.api.projects.setNetwork.mutate({ id: projectId, settings: { subnet: blockRefused } })
    expect((await h.api.networks.recreatePreview.query({ kind: 'project', id: projectId })).refusals).toEqual(
      [],
    )

    // another network takes the upper half after the check, right before Docker is asked for the names network: the
    // test's own, with its own labels, removed below
    const d = docker()
    const create = d.createNetwork.bind(d)
    const blocker = `nrecblocker${tag}`
    d.createNetwork = (async (o: Docker.NetworkCreateOptions) => {
      if (o.Name === names && !(await d.listNetworks({ filters: { name: [blocker] } })).length)
        await create({
          Name: blocker,
          Driver: 'bridge',
          IPAM: { Driver: 'default', Config: [{ Subnet: halves.names }] },
          Labels: { 'space-station-test.blocker': String(tag) },
        })
      return create(o)
    }) as typeof d.createNetwork
    try {
      await expect(h.api.networks.recreate.mutate({ kind: 'project', id: projectId })).rejects.toThrow(
        /Could not recreate the networks: Docker refused to create .*_names with the addresses [\d./]+: [\s\S]*put back as Docker had them/,
      )
    } finally {
      d.createNetwork = create
      const left = await d.listNetworks({ filters: { label: [`space-station-test.blocker=${tag}`] } })
      for (const n of left) await d.getNetwork(n.Id).remove()
    }

    // the old addresses, the same containers, nothing restarted, the private names working
    const old = splitSubnet(blockNew)
    expect((await inspect(net)).IPAM.Config?.[0]?.Subnet).toBe(old?.containers)
    expect((await inspect(names)).IPAM.Config?.[0]?.Subnet).toBe(old?.names)
    const now = await Promise.all([api, client].map(snapshot))
    expect(now.map((n) => [n.id, n.startedAt, n.running, n.networks])).toEqual(
      before.map((b) => [b.id, b.startedAt, b.running, b.networks]),
    )
    expect(await resolve(client, 'api')).toEqual([now[0]?.namesIp])
    expect(await defaultVia(client)).toBe(blockNew.replace(/0\/24$/, '1'))
    expect(await published()).toBe('404')
    // the settings stay saved, and still differ from Docker
    const report = await h.api.projects.network.query({ id: projectId })
    expect(report.settings).toEqual({ subnet: blockRefused })
    expect(report.state.state).toBe('differs')
    expect(report.unfinishedRecreate).toBeNull()
  })

  it('is refused while a container Space station did not create is on the network, and changes nothing', async () => {
    const d = docker()
    const before = { net: (await inspect(net)).Id, names: (await inspect(names)).Id }
    // the test's own container, with its own labels and none of Space station's, removed below
    const foreign = await d.createContainer({
      name: `nrecforeign${tag}`,
      Image: 'busybox:1.37',
      Cmd: ['sleep', '600'],
      Labels: { 'space-station-test.foreign': String(tag) },
      HostConfig: { NetworkMode: net },
    })
    try {
      await foreign.start()
      const preview = await h.api.networks.recreatePreview.query({ kind: 'project', id: projectId })
      expect(preview.refusals).toEqual([
        `The container nrecforeign${tag} is on the network and was not created by Space station, which never disconnects it: take it off the network outside Space station first`,
      ])
      await expect(h.api.networks.recreate.mutate({ kind: 'project', id: projectId })).rejects.toThrow(
        /was not created by Space station/,
      )
      expect((await inspect(net)).Id).toBe(before.net)
      expect((await inspect(names)).Id).toBe(before.names)
      expect((await foreign.inspect()).State.Running).toBe(true)
    } finally {
      await foreign.remove({ force: true })
    }
  })
})

describe('recreating a shared network', () => {
  it('reconnects the containers of two projects in place: new addresses, the private names and the way out kept', async () => {
    const slug = `nrecnet${tag}`
    const snet = sharedNetwork(slug)
    const snames = sharedNamesNetwork(slug)
    const projects = { a: `nrecsa${tag}`, b: `nrecsb${tag}` }
    const taken = [blockOld, blockNew, blockRefused]
    sharedBlocks.push(await freeBlock(h, taken))
    sharedBlocks.push(await freeBlock(h, [...taken, ...sharedBlocks]))
    const [from = '', to = ''] = sharedBlocks
    const halves = splitSubnet(to)
    if (!halves) throw new Error('no halves')
    const { id } = await h.api.networks.create.mutate({ slug, settings: { subnet: from } })
    const pa = (await h.api.projects.create.mutate({ name: 'Net shared A', slug: projects.a })).id
    const pb = (await h.api.projects.create.mutate({ name: 'Net shared B', slug: projects.b })).id
    const httpd = ['httpd', '-f', '-p', '80', '-h', '/tmp']
    const one = await service(pa, 'one', { command: httpd, shared: [slug] })
    const two = await service(pb, 'two', { command: httpd, shared: [slug] })
    for (const pid of [pa, pb]) {
      const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId: pid })
      for (const d of await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x, 120_000))))
        expect(d.status, d.error ?? '').toBe('active')
      await Promise.all(deploymentIds.map((x) => h.panel.app.engine.whenDone(x)))
    }
    const fqdn = { one: `one.${projects.a}.internal`, two: `two.${projects.b}.internal` }
    const containers = { one: await containerOf(one), two: await containerOf(two) }

    /** What a recreate must keep (id, start time, the project network, aliases, priorities) and what it changes. */
    const look = async (c: Docker.Container, project: string) => {
      const i = await c.inspect()
      const nets = i.NetworkSettings.Networks as Record<
        string,
        { IPAddress?: string; Aliases?: string[] | null; GwPriority?: number } | undefined
      >
      return {
        id: i.Id,
        startedAt: i.State.StartedAt,
        running: i.State.Running,
        networks: Object.keys(nets).sort(),
        projectIp: nets[projectNetwork(project)]?.IPAddress ?? null,
        ip: nets[snet]?.IPAddress ?? '',
        namesIp: nets[snames]?.IPAddress ?? '',
        aliases: [...(nets[snet]?.Aliases ?? [])].sort(),
        namesAliases: [...(nets[snames]?.Aliases ?? [])].sort(),
        priorities: [nets[snet]?.GwPriority ?? 0, nets[snames]?.GwPriority ?? 0],
        via: await defaultVia(c),
      }
    }
    const before = {
      one: await look(containers.one, projects.a),
      two: await look(containers.two, projects.b),
    }
    expect(before.one.networks).toEqual(
      [projectNetwork(projects.a), projectNamesNetwork(projects.a), snet, snames].sort(),
    )
    expect(before.one.aliases).toContain(fqdn.one)
    expect(before.one.namesAliases).toEqual([fqdn.one])
    expect(before.one.priorities).toEqual([0, NAMES_PRIORITY])
    // each reaches the other by its private name, over the shared names network
    expect(await resolve(containers.one, fqdn.two)).toEqual([before.two.namesIp])
    expect(await reach(containers.one, fqdn.two)).toBe('404')
    expect(await reach(containers.two, fqdn.one)).toBe('404')
    // the way out is each one's project network
    for (const [c, project] of [
      [before.one, projects.a],
      [before.two, projects.b],
    ] as const) {
      const gateway = ((await docker().getNetwork(projectNetwork(project)).inspect()) as NetworkInfo).IPAM
        .Config?.[0]?.Gateway
      expect(c.via).toBe(gateway)
    }
    const oldIds = { net: (await inspect(snet)).Id, names: (await inspect(snames)).Id }

    // a new block: stored, pending until the recreate
    const saved = await h.api.networks.update.mutate({ id, settings: { subnet: to } })
    expect(saved.saved).toMatchObject({ outcome: 'pending', state: { state: 'differs' } })
    const preview = await h.api.networks.recreatePreview.query({ kind: 'shared', id })
    expect(preview.refusals).toEqual([])
    expect(preview.containers.map((c) => c.service).sort()).toEqual([
      `${projects.a}/one`,
      `${projects.b}/two`,
    ])

    const result = await h.api.networks.recreate.mutate({ kind: 'shared', id })
    expect(result.state).toMatchObject({ state: 'in-sync', differences: [] })
    expect(result.containers).toHaveLength(2)
    const now = { net: await inspect(snet), names: await inspect(snames) }
    expect(now.net.Id).not.toBe(oldIds.net)
    expect(now.names.Id).not.toBe(oldIds.names)
    expect(now.net).toMatchObject({ Internal: false, IPAM: { Config: [{ Subnet: halves.containers }] } })
    expect(now.names).toMatchObject({ Internal: true, IPAM: { Config: [{ Subnet: halves.names }] } })

    const after = { one: await look(containers.one, projects.a), two: await look(containers.two, projects.b) }
    for (const k of ['one', 'two'] as const) {
      const [b, a] = [before[k], after[k]]
      // the same container, never restarted, on the same networks, with the same aliases and priorities, its project
      // network untouched and its way out where it was
      expect([a.id, a.startedAt, a.running, a.networks, a.projectIp]).toEqual([
        b.id,
        b.startedAt,
        true,
        b.networks,
        b.projectIp,
      ])
      expect([a.aliases, a.namesAliases, a.priorities]).toEqual([b.aliases, b.namesAliases, b.priorities])
      expect(a.via).toBe(b.via)
      // new addresses, in the new halves
      expect(cidrContainsIp(halves.containers, a.ip), a.ip).toBe(true)
      expect(cidrContainsIp(halves.names, a.namesIp), a.namesIp).toBe(true)
    }
    // each still reaches the other by its private name, at its new address on the shared names network
    expect(await resolve(containers.one, fqdn.two)).toEqual([after.two.namesIp])
    expect(await resolve(containers.two, fqdn.one)).toEqual([after.one.namesIp])
    expect(await reach(containers.one, fqdn.two)).toBe('404')
    expect(await reach(containers.two, fqdn.one)).toBe('404')

    const listed = (await h.api.networks.list.query()).find((n) => n.slug === slug)
    expect(listed?.state.state).toBe('in-sync')
    expect(listed?.members.map((m) => [m.label, m.ip, m.namesIp])).toEqual([
      [`${projects.a}/one`, after.one.ip, after.one.namesIp],
      [`${projects.b}/two`, after.two.ip, after.two.namesIp],
    ])
  })
})

/** Removes what a test panel of `instanceId` created, once it is closed (as Harness.close does for an open one). */
async function removeInstance(d: Docker, instanceId: string): Promise<void> {
  const filters = instanceFilter(instanceId)
  for (const c of await d.listContainers({ all: true, filters }))
    await d
      .getContainer(c.Id)
      .remove({ force: true })
      .catch(() => {})
  for (const n of await d.listNetworks({ filters }))
    await d
      .getNetwork(n.Id)
      .remove()
      .catch(() => {})
}

describe('a recreate that did not finish', () => {
  it('is finished when Space station starts again: the same container, on new networks with the new halves', async () => {
    const first = await bootPanel()
    const app = first.panel.app
    const { cfg, instanceId } = app
    const d = app.docker.get().docker
    const slug = `nresume${tag}`
    const pnet = projectNetwork(slug)
    const pnames = projectNamesNetwork(slug)
    let firstOpen = true
    let second: Panel | null = null
    try {
      const taken = [blockOld, blockNew, blockRefused, ...sharedBlocks].filter(Boolean)
      const from = await freeBlock(first, taken)
      const to = await freeBlock(first, [...taken, from])
      const halves = splitSubnet(to)
      if (!halves) throw new Error('no halves')
      const pid = (await first.api.projects.create.mutate({ name: 'Net resume', slug })).id
      await first.api.projects.setNetwork.mutate({ id: pid, settings: { subnet: from } })
      const sid = await service(pid, 'app', {}, first)
      const { deploymentIds } = await first.api.changes.deploy.mutate({ projectId: pid })
      for (const x of await Promise.all(deploymentIds.map((y) => waitForDeployment(first, y, 120_000))))
        expect(x.status, x.error ?? '').toBe('active')
      await Promise.all(deploymentIds.map((x) => app.engine.whenDone(x)))
      const c = await containerOf(sid, first)
      const before = await c.inspect()
      expect(Object.keys(before.NetworkSettings.Networks).sort()).toEqual([pnet, pnames])
      await first.api.projects.setNetwork.mutate({ id: pid, settings: { subnet: to } })

      // Docker goes away for this panel once both networks are removed and the container is off them: neither the new
      // networks nor the old ones can be created, so the recreate is neither done nor undone, and its marker stays
      const create = d.createNetwork.bind(d)
      d.createNetwork = (async () => {
        throw Object.assign(new Error('connect ECONNREFUSED /var/run/docker.sock'), { code: 'ECONNREFUSED' })
      }) as typeof d.createNetwork
      try {
        await expect(first.api.networks.recreate.mutate({ kind: 'project', id: pid })).rejects.toThrow(
          /neither recreated nor as they were/,
        )
      } finally {
        d.createNetwork = create
      }
      expect(app.db.get('SELECT network, phase FROM network_recreates')).toMatchObject({
        network: pnet,
        phase: 'forward',
      })
      expect((await first.api.projects.network.query({ id: pid })).unfinishedRecreate).not.toBeNull()
      const named = async (n: string) =>
        (await d.listNetworks({ filters: { name: [n] } })).filter((x) => x.Name === n)
      expect(await named(pnet)).toEqual([])
      expect(await named(pnames)).toEqual([])
      expect(Object.keys((await c.inspect()).NetworkSettings.Networks)).toEqual([])

      // stopped without removing anything: the next start, on the same database and Docker objects, finishes it
      await first.panel.close()
      firstOpen = false
      second = await startPanel(cfg, {
        retryDocker: false,
        daemonCleanup: false,
        autoCleanup: false,
        updateSchedule: false,
        hostReader: fixedHostReader(),
      })
      const panel = second
      const until = Date.now() + 60_000
      while (panel.app.db.get('SELECT network FROM network_recreates')) {
        if (Date.now() > until) throw new Error('the recreate was not finished in time')
        await new Promise((r) => setTimeout(r, 250))
      }
      const net = (await d.getNetwork(pnet).inspect()) as { IPAM: { Config: { Subnet?: string }[] } }
      const names = (await d.getNetwork(pnames).inspect()) as {
        Internal: boolean
        IPAM: { Config: { Subnet?: string }[] }
      }
      expect(net.IPAM.Config[0]?.Subnet).toBe(halves.containers)
      expect(names).toMatchObject({ Internal: true, IPAM: { Config: [{ Subnet: halves.names }] } })
      // the same container, never restarted, back on both with addresses in the new halves
      const after = await c.inspect()
      expect([after.Id, after.State.StartedAt, after.State.Running]).toEqual([
        before.Id,
        before.State.StartedAt,
        true,
      ])
      const ip = after.NetworkSettings.Networks[pnet]?.IPAddress ?? ''
      const namesIp = after.NetworkSettings.Networks[pnames]?.IPAddress ?? ''
      expect(cidrContainsIp(halves.containers, ip), ip).toBe(true)
      expect(cidrContainsIp(halves.names, namesIp), namesIp).toBe(true)
      expect(listAudit(panel.app.db, 5).find((e) => e.target === slug)).toMatchObject({
        action: 'network.recreate',
        detail: expect.stringContaining('finished at the next start'),
      })
    } finally {
      if (firstOpen) await first.close()
      else {
        // the closed panel's Docker client still works
        await removeInstance(d, instanceId)
        await second?.close()
        await removeLocalFolder(d, instanceId, cfg.dataDir)
      }
    }
  })
})
