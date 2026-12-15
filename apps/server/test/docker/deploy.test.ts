import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execCollect } from '#/docker/exec.ts'
import { ensureNetwork } from '#/engine/infra.ts'
import { bootPanel, findFreePorts, type Harness, waitForDeployment } from './harness.ts'

let h: Harness
let projectId = ''
const project = `itest${Math.floor(Math.random() * 1e6)}`

const fastDeploy = { watchSeconds: 2, healthTimeoutSeconds: 60 }

async function containerOf(serviceId: string) {
  const svc = await h.api.services.get.query({ id: serviceId })
  const name = svc.activeDeployment?.containerName
  if (!name) throw new Error('no active container')
  const { docker } = h.panel.app.docker.get()
  return docker.getContainer(name)
}

async function deployStaged() {
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  return Promise.all(deploymentIds.map((id) => waitForDeployment(h, id)))
}

beforeAll(async () => {
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Integration', slug: project })).id
})

afterAll(async () => {
  await h?.close()
})

describe('image service lifecycle', () => {
  let hostPort = 0
  let secondPort = 0
  let serviceId = ''

  beforeAll(async () => {
    ;({ hostPort, secondPort } = await findFreePorts('hostPort', 'secondPort'))
  })

  it('creates, stages and deploys nginx with an HTTP health check and two host ports', async () => {
    serviceId = (
      await h.api.services.create.mutate({
        projectId,
        name: 'Web',
        source: { type: 'image', image: 'nginx:alpine' },
        // two port mappings of one container port
        ports: [
          { containerPort: 80, protocol: 'tcp', hostPort, hostIp: '127.0.0.1' },
          { containerPort: 80, protocol: 'tcp', hostPort: secondPort, hostIp: '127.0.0.1' },
        ],
        variables: [
          { key: 'FOO', value: 'bar', secret: false },
          { key: 'TOKEN', value: 's3cr3t-value', secret: true },
        ],
      })
    ).id
    await h.api.services.update.mutate({
      id: serviceId,
      change: {
        section: 'deploy',
        value: {
          command: null,
          entrypoint: null,
          user: '',
          workingDir: '',
          restartPolicy: 'unless-stopped',
          maxRetries: 0,
          stopTimeoutSeconds: 5,
          stopSignal: '',
          init: false,
          healthcheck: { type: 'http', port: 80, path: '/' },
          ...fastDeploy,
        },
      },
    })
    const summary = await h.api.changes.summary.query({ projectId })
    expect(summary.items).toHaveLength(1)
    expect(summary.items[0]?.kind).toBe('create')

    const [d] = await deployStaged()
    expect(d?.status, d?.error ?? '').toBe('active')
    for (const port of [hostPort, secondPort])
      expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200)

    const info = await (await containerOf(serviceId)).inspect()
    expect(info.HostConfig.PortBindings).toEqual({
      '80/tcp': [
        { HostIp: '127.0.0.1', HostPort: String(hostPort) },
        { HostIp: '127.0.0.1', HostPort: String(secondPort) },
      ],
    })
    expect(info.Config.Env).toContain('FOO=bar')
    expect(info.Config.Env).toContain(`SPACE_STATION_PRIVATE_DOMAIN=web.${project}.internal`)
    expect(info.HostConfig.LogConfig?.Type).toBe('local')

    // secrets never leave the server through list/raw
    const vars = await h.api.variables.list.query({ target: { kind: 'service', serviceId } })
    expect(vars.find((v) => v.key === 'TOKEN')?.value).toBeNull()
    const raw = await h.api.variables.raw.query({ target: { kind: 'service', serviceId } })
    expect(raw.text).not.toContain('s3cr3t-value')
  })

  it('recreates the container when a variable changes', async () => {
    const before = (await containerOf(serviceId)).id
    await h.api.variables.upsert.mutate({
      target: { kind: 'service', serviceId },
      key: 'FOO',
      value: 'baz',
      secret: false,
      buildArg: false,
    })
    const [d] = await deployStaged()
    expect(d?.status, d?.error ?? '').toBe('active')
    expect(d?.strategy).toBe('recreate')
    const c = await containerOf(serviceId)
    expect(c.id).not.toBe(before)
    expect((await c.inspect()).Config.Env).toContain('FOO=baz')
  })

  it('applies a CPU limit live, without a new container', async () => {
    const before = (await containerOf(serviceId)).id
    const svc = await h.api.services.get.query({ id: serviceId })
    const resources = svc.effective?.resources
    if (!resources) throw new Error('no resources')
    await h.api.services.update.mutate({
      id: serviceId,
      change: { section: 'resources', value: { ...resources, cpus: 0.5 } },
    })
    const [d] = await deployStaged()
    expect(d?.status, d?.error ?? '').toBe('active')
    expect(d?.strategy).toBe('live')
    const c = await containerOf(serviceId)
    expect(c.id).toBe(before)
    expect((await c.inspect()).HostConfig.NanoCpus).toBe(5e8)
  })

  it('rolls back to the first deployment snapshot', async () => {
    const list = await h.api.deployments.list.query({ serviceId })
    const first = list.at(-1)
    if (!first?.id) throw new Error('no first deployment')
    const { deploymentId } = await h.api.services.rollback.mutate({ deploymentId: first.id })
    const d = await waitForDeployment(h, deploymentId)
    expect(d.status, d.error ?? '').toBe('active')
    expect((await (await containerOf(serviceId)).inspect()).Config.Env).toContain('FOO=bar')
  })

  it('keeps the old deployment running when the new one crashes', async () => {
    const before = await containerOf(serviceId)
    const svc = await h.api.services.get.query({ id: serviceId })
    const deploy = svc.effective?.deploy
    if (!deploy) throw new Error('no deploy settings')
    await h.api.services.update.mutate({
      id: serviceId,
      change: {
        section: 'deploy',
        value: { ...deploy, entrypoint: ['sh', '-c', 'echo boom; exit 3'], restartPolicy: 'no' },
      },
    })
    const [d] = await deployStaged()
    expect(d?.status).toBe('failed')
    expect(d?.error).toMatch(/exited with code 3/)
    const info = await before.inspect()
    expect(info.State.Running).toBe(true)
    expect((await fetch(`http://127.0.0.1:${hostPort}/`)).status).toBe(200)
    // the failed config stays the service's config; fixing it is a new staged change
    const after = await h.api.services.get.query({ id: serviceId })
    expect(after.status).toBe('online')
    expect(after.latestDeployment?.status).toBe('failed')
    await h.api.services.update.mutate({ id: serviceId, change: { section: 'deploy', value: { ...deploy } } })
    const [fixed] = await deployStaged()
    expect(fixed?.status, fixed?.error ?? '').toBe('active')
  })

  it('rejects a host-port clash before anything is applied', async () => {
    const other = (
      await h.api.services.create.mutate({
        projectId,
        name: 'Clash',
        source: { type: 'image', image: 'nginx:alpine' },
        ports: [{ containerPort: 80, protocol: 'tcp', hostPort, hostIp: '127.0.0.1' }],
      })
    ).id
    await expect(h.api.changes.deploy.mutate({ projectId })).rejects.toThrow(/already used by service web/)
    await h.api.services.discard.mutate({ id: other })
  })
})

describe('networking and data', () => {
  it('starts a private service next to the old one (start-first) and resolves private DNS between services', async () => {
    const api = (
      await h.api.services.create.mutate({
        projectId,
        name: 'Api',
        source: { type: 'image', image: 'nginx:alpine' },
      })
    ).id
    const client = (
      await h.api.services.create.mutate({
        projectId,
        name: 'Client',
        source: { type: 'image', image: 'busybox:1.37' },
        variables: [
          { key: 'API_URL', value: 'http://${{api.SPACE_STATION_PRIVATE_DOMAIN}}/', secret: false },
        ],
      })
    ).id
    for (const id of [api, client]) {
      const svc = await h.api.services.get.query({ id })
      const deploy = svc.effective?.deploy
      if (!deploy) throw new Error('no deploy')
      await h.api.services.update.mutate({
        id,
        change: {
          section: 'deploy',
          value: {
            ...deploy,
            ...fastDeploy,
            stopTimeoutSeconds: 2,
            command: id === client ? ['sleep', '3600'] : null,
            healthcheck: { type: 'uptime', seconds: 1 },
          },
        },
      })
    }
    const results = await deployStaged()
    expect(results.map((r) => r.status)).toEqual(['active', 'active'])

    const c = await containerOf(client)
    const { docker } = h.panel.app.docker.get()
    const env = (await c.inspect()).Config.Env
    expect(env).toContain(`API_URL=http://api.${project}.internal/`)
    const r = await execCollect(docker, c, ['wget', '-qO-', `http://api.${project}.internal/`])
    expect(r.stdout).toContain('Welcome to nginx')

    // redeploying a private service starts the new container first
    const old = await containerOf(api)
    const { deploymentId } = await h.api.services.redeploy.mutate({ id: api })
    const d = await waitForDeployment(h, deploymentId)
    expect(d.status, d.error ?? '').toBe('active')
    expect(d.strategy).toBe('start-first')
    // stopped after the cutover, once it has drained (3 s), within its stop timeout (2 s); then removed, as only the
    // active container stays (retention runs as the deployment ends, however slow Docker is)
    const gone = () =>
      old.inspect().then(
        () => false,
        (err: { statusCode?: number }) => err.statusCode === 404,
      )
    const until = Date.now() + 20_000
    while (!(await gone()) && Date.now() < until) await new Promise((r) => setTimeout(r, 250))
    expect(await gone()).toBe(true)
  })

  it('keeps volume data across redeploys', async () => {
    const id = (
      await h.api.services.create.mutate({
        projectId,
        name: 'Store',
        source: { type: 'image', image: 'busybox:1.37' },
        // volumes are server-wide: a name of this test's own
        mounts: [{ type: 'volume', volume: `${project}-store`, target: '/data', readOnly: false }],
      })
    ).id
    const svc = await h.api.services.get.query({ id })
    const deploy = svc.effective?.deploy
    if (!deploy) throw new Error('no deploy')
    await h.api.services.update.mutate({
      id,
      change: {
        section: 'deploy',
        value: {
          ...deploy,
          ...fastDeploy,
          stopTimeoutSeconds: 1,
          command: ['sh', '-c', 'date >> /data/boots; sleep 3600'],
          healthcheck: { type: 'uptime', seconds: 1 },
        },
      },
    })
    const [first] = await deployStaged()
    expect(first?.status, first?.error ?? '').toBe('active')
    const before = (await (await containerOf(id)).inspect()).Id
    const { deploymentId } = await h.api.services.redeploy.mutate({ id })
    const d = await waitForDeployment(h, deploymentId)
    expect(d.status, d.error ?? '').toBe('active')
    expect(d.strategy).toBe('recreate')
    // a new container: the previous one, restarted after a failed redeploy, would also have written a second line
    const c = await containerOf(id)
    expect((await c.inspect()).Id).not.toBe(before)
    const { docker } = h.panel.app.docker.get()
    const r = await execCollect(docker, c, ['sh', '-c', 'wc -l < /data/boots'])
    expect(Number(r.stdout.trim())).toBe(2)
    // the files are in the volume's folder in the data dir
    const boots = readFileSync(join(h.panel.app.cfg.dataDir, 'volumes', `${project}-store`, 'boots'), 'utf8')
    expect(boots.trim().split('\n')).toHaveLength(2)
  })

  it('deletes a staged service and removes its containers', async () => {
    const svc = await h.api.services.bySlug.query({ project, service: 'client' })
    await h.api.services.stageDelete.mutate({ id: svc.id, confirm: 'client', withVolumes: false })
    await h.api.changes.deploy.mutate({ projectId })
    const { docker } = h.panel.app.docker.get()
    const left = await docker.listContainers({
      all: true,
      filters: { label: [`space-station.service-id=${svc.id}`] },
    })
    expect(left).toHaveLength(0)
  })
})

describe('project network', () => {
  it('is created once when two deployments of a new project ask for it at the same time', async () => {
    // both find it missing and both create it: the one that loses the race uses the other's network
    const name = `p-${project}-race`
    const { app } = h.panel
    await Promise.all([ensureNetwork(app, name), ensureNetwork(app, name)])
    const { docker } = app.docker.get()
    const nets = await docker.listNetworks({ filters: { name: [name] } })
    expect(nets.filter((n) => n.Name === name)).toHaveLength(1)
  })
})
