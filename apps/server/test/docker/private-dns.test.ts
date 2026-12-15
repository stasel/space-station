import type Docker from 'dockerode'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { projectNamesNetwork, sharedNamesNetwork } from '#/core/naming.ts'
import { execCollect } from '#/docker/exec.ts'
import { readDeploymentLog } from '#/engine/logger.ts'
import { NAMES_PRIORITY } from '#/engine/spec-to-container.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// The private names lead only to the active container: during a start-first deploy they move to the new container
// when it is activated, never before. A client in the project (short and full name) and a client of another project
// on a shared network (full name) ask for the api in a loop while a new version that is not ready yet, then one
// that never gets ready, is deployed.

let h: Harness
const tag = Math.floor(Math.random() * 1e6)
const project = `pdns${tag}`
const otherProject = `pdnsother${tag}`
const shared = `pdnsnet${tag}`
const fqdn = `api.${project}.internal`
let projectId = ''
let otherId = ''
let api = ''
let client = ''
let consumer = ''

/**
 * busybox httpd that answers `<VERSION>-starting` at once, and `<VERSION>` plus /ready (its health check) only after
 * READY_AFTER seconds. As PID 1 the shell ignores SIGTERM, so the server answers until Docker kills it.
 */
const SERVE = [
  'sh',
  '-c',
  'mkdir -p /www && echo "$VERSION-starting" > /www/index.html && httpd -p 80 -h /www && sleep "$READY_AFTER" && ' +
    'echo "$VERSION" > /www/index.html && echo ok > /www/ready && exec sleep 86400',
]

async function service(
  pid: string,
  name: string,
  opts: { command: string[]; http?: boolean; shared?: string[]; variables?: Record<string, string> },
): Promise<string> {
  const id = (
    await h.api.services.create.mutate({
      projectId: pid,
      name,
      source: { type: 'image', image: 'busybox:1.37' },
      variables: Object.entries(opts.variables ?? {}).map(([key, value]) => ({ key, value, secret: false })),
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
        command: opts.command,
        watchSeconds: 1,
        healthTimeoutSeconds: 14,
        stopTimeoutSeconds: 1,
        healthcheck: opts.http ? { type: 'http', port: 80, path: '/ready' } : { type: 'uptime', seconds: 1 },
      },
    },
  })
  if (opts.shared)
    await h.api.services.update.mutate({
      id,
      change: { section: 'networking', value: { mode: 'bridge', shared: opts.shared } },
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

type Endpoints = Record<
  string,
  { Aliases?: string[] | null; GwPriority?: number; IPAddress?: string } | undefined
>
const endpoints = async (c: Docker.Container) => (await c.inspect()).NetworkSettings.Networks as Endpoints

interface Probe {
  from: string
  name: string
  start: number
  end: number
  /** The body (the api's version), or what went wrong. */
  out: string
}

/** Asks for the api by name from inside the clients, one request after the other, until stopped. */
function probeLoop(targets: { from: string; container: Docker.Container; name: string }[]) {
  const { docker } = h.panel.app.docker.get()
  const results: Probe[] = []
  let stopped = false
  const running = (async () => {
    while (!stopped)
      for (const t of targets) {
        const start = Date.now()
        // not quiet, so a failure says which address it tried: "Connecting to api (172.18.0.3:80)"
        const r = await execCollect(docker, t.container, ['wget', '-O-', '-T', '3', `http://${t.name}/`])
        const out = r.code === 0 ? r.stdout.trim() : `failed: ${r.stderr.trim().replace(/\s+/g, ' ')}`
        results.push({ from: t.from, name: t.name, start, end: Date.now(), out })
      }
  })()
  return {
    results,
    async stop() {
      stopped = true
      await running
    },
  }
}

/** Stages new variables for the api, deploys them, and probes the api by name all along (and for a while after). */
async function redeployWhileProbing(variables: Record<string, string>) {
  for (const [key, value] of Object.entries(variables))
    await h.api.variables.upsert.mutate({ target: { kind: 'service', serviceId: api }, key, value })
  const old = await containerOf(api)
  // its addresses go with it once it has stopped
  const oldIps = Object.values(await endpoints(old)).flatMap((n) => (n?.IPAddress ? [n.IPAddress] : []))
  const targets = [
    { from: 'client', container: await containerOf(client), name: 'api' },
    { from: 'client', container: await containerOf(client), name: fqdn },
    { from: 'consumer', container: await containerOf(consumer), name: fqdn },
  ]
  const loop = probeLoop(targets)
  // a few rounds against the running version first
  await new Promise((r) => setTimeout(r, 1500))
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  expect(deploymentIds).toHaveLength(1)
  const id = deploymentIds[0] ?? ''
  const d = await waitForDeployment(h, id, 120_000)
  // active as soon as it is activated; the engine then drains and stops the old container
  await h.panel.app.engine.whenDone(id)
  const ended = Date.now()
  // 3 s more, and at least 6 requests begun after the end, the last of each client and name answered (a client
  // retries until it reaches the new version): one that ran into the stopping old container can take a whole wget
  // timeout (3 s) of that time. At most 20 s: the assertions say what is missing then.
  await new Promise((r) => setTimeout(r, 3000))
  const settled = () => {
    const after = loop.results.filter((p) => p.start > ended)
    return (
      after.length >= 6 &&
      targets.every((t) => {
        const last = after.findLast((p) => p.from === t.from && p.name === t.name)
        return last && !last.out.startsWith('failed:')
      })
    )
  }
  while (!settled() && Date.now() < ended + 20_000) await new Promise((r) => setTimeout(r, 250))
  await loop.stop()
  const log = readDeploymentLog(h.panel.app, id)
  return { d, old, oldIps, probes: loop.results, log }
}

const summary = (probes: Probe[]) => {
  const counts = new Map<string, number>()
  for (const p of probes)
    counts.set(`${p.from} ${p.name}: ${p.out}`, (counts.get(`${p.from} ${p.name}: ${p.out}`) ?? 0) + 1)
  return [...counts].map(([k, n]) => `${n}× ${k}`).join('\n')
}

beforeAll(async () => {
  h = await bootPanel()
  await h.api.networks.create.mutate({ slug: shared })
  projectId = (await h.api.projects.create.mutate({ name: 'Names', slug: project })).id
  otherId = (await h.api.projects.create.mutate({ name: 'Other', slug: otherProject })).id
  api = await service(projectId, 'api', {
    command: SERVE,
    http: true,
    shared: [shared],
    variables: { VERSION: 'v1', READY_AFTER: '0' },
  })
  client = await service(projectId, 'client', { command: ['sleep', '86400'] })
  consumer = await service(otherId, 'consumer', { command: ['sleep', '86400'], shared: [shared] })
  await deployAll(projectId)
  await deployAll(otherId)
})

afterAll(async () => {
  await h?.close()
})

describe('names networks', () => {
  it('carry the private names of the active containers, and Space station puts older containers on them', async () => {
    const { docker } = h.panel.app.docker.get()
    const names = projectNamesNetwork(project)
    const sharedNames = sharedNamesNetwork(shared)
    const apiC = await containerOf(api)
    let eps = await endpoints(apiC)
    expect(eps[names]).toMatchObject({ Aliases: ['api', fqdn], GwPriority: NAMES_PRIORITY })
    expect(eps[sharedNames]).toMatchObject({ Aliases: [fqdn], GwPriority: NAMES_PRIORITY })
    for (const net of [names, sharedNames]) {
      const info = (await docker.getNetwork(net).inspect()) as {
        Internal: boolean
        Labels: Record<string, string>
      }
      expect(info.Internal).toBe(true)
      expect(info.Labels).toMatchObject({
        'space-station.managed': 'true',
        'space-station.instance': h.panel.app.instanceId,
      })
    }
    // the outside traffic still leaves through the project network
    const route = await execCollect(docker, await containerOf(client), ['ip', 'route', 'show', 'default'])
    expect(route.stdout).toMatch(/^default via/)

    // containers off their names networks: the names still resolve (through the project and shared networks)
    for (const [id, nets] of [
      [api, [names, sharedNames]],
      [client, [names]],
      [consumer, [projectNamesNetwork(otherProject), sharedNames]],
    ] as const)
      for (const net of nets)
        await docker.getNetwork(net).disconnect({ Container: (await containerOf(id)).id, Force: false })
    const c = await containerOf(client)
    expect((await execCollect(docker, c, ['wget', '-q', '-O-', `http://api/`])).stdout.trim()).toBe('v1')
    // and the panel's next start puts them on the names networks
    await h.panel.app.engine.recoverInterrupted()
    eps = await endpoints(apiC)
    expect(eps[names]).toMatchObject({ Aliases: ['api', fqdn], GwPriority: NAMES_PRIORITY })
    expect(eps[sharedNames]).toMatchObject({ Aliases: [fqdn], GwPriority: NAMES_PRIORITY })
    expect((await endpoints(c))[names]).toMatchObject({ Aliases: ['client', `client.${project}.internal`] })
    expect((await endpoints(await containerOf(consumer)))[sharedNames]).toBeTruthy()
  })

  it('lead to a new version only once it is healthy and active (start-first)', async () => {
    const { d, old, oldIps, probes, log } = await redeployWhileProbing({ VERSION: 'v2', READY_AFTER: '6' })
    expect(d.status, d.error ?? '').toBe('active')
    expect(d.strategy).toBe('start-first')
    const activated = d.steps.find((s) => s.step === 'activate')?.started_at ?? 0
    const stopping = log.find((l) => l.m.startsWith('Stopping the previous container'))?.t ?? 0
    const stopped = log.find((l) => l.m.startsWith('The previous container left'))?.t ?? 0
    expect(activated && stopping && stopped, log.map((l) => l.m).join('\n')).toBeTruthy()
    const all = summary(probes)
    expect(probes.filter((p) => p.end < activated).length, all).toBeGreaterThan(10)

    // never the version that was not ready, and every name always resolved
    expect(
      probes.filter((p) => p.out.includes('starting')),
      all,
    ).toEqual([])
    expect(
      probes.filter((p) => /bad address/.test(p.out)),
      all,
    ).toEqual([])
    // the new version only once it was activated; until then the old one, without a failed request
    expect(
      probes.filter((p) => p.out === 'v2' && p.end < activated),
      all,
    ).toEqual([])
    expect(
      probes.filter((p) => p.start < stopping && p.out !== 'v1' && p.out !== 'v2'),
      all,
    ).toEqual([])
    // Docker's DNS lists a container until a moment after its process ended, so a request to the old one can be
    // refused while it stops (the docs say so); never before it was told to stop, nor once it left the names networks.
    expect(
      probes.filter((p) => p.start > stopped && p.out !== 'v2'),
      all,
    ).toEqual([])
    expect(probes.filter((p) => p.start > stopped).length, all).toBeGreaterThan(5)
    // so the only failures are new connections to the stopping old container: refused, reset when it accepted one
    // just as it was killed at the end of its stop timeout (this shell ignores SIGTERM), or unanswered when they came
    // just as Docker took its address away (the docs say so). Nothing ever failed on the new one.
    expect(oldIps.length).toBeGreaterThan(0)
    expect(
      probes.filter(
        (p) =>
          p.out !== 'v1' &&
          p.out !== 'v2' &&
          !(
            /Connection refused|Connection reset by peer|download timed out|Host is unreachable|No route to host/.test(
              p.out,
            ) && oldIps.some((ip) => p.out.includes(`(${ip}:80)`))
          ),
      ),
      all,
    ).toEqual([])
    // the old container stopped and left the names networks (the log lines above); retention then removes it
    const gone = () =>
      old.inspect().then(
        () => false,
        (err: { statusCode?: number }) => err.statusCode === 404,
      )
    const until = Date.now() + 20_000
    while (!(await gone()) && Date.now() < until) await new Promise((r) => setTimeout(r, 250))
    expect(await gone()).toBe(true)
  })

  it('stay with the running version while a broken one fails its deploy', async () => {
    const { d, probes } = await redeployWhileProbing({ VERSION: 'v3', READY_AFTER: '86400' })
    expect(d.status).toBe('failed')
    expect(d.strategy).toBe('start-first')
    const all = summary(probes)
    expect(probes.length).toBeGreaterThan(30)
    // only the running version answered, every time
    expect(
      probes.filter((p) => p.out !== 'v2'),
      all,
    ).toEqual([])
    const apiC = await containerOf(api)
    expect((await endpoints(apiC))[projectNamesNetwork(project)]).toBeTruthy()
  })
})
