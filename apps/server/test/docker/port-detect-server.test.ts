import type { ServiceSpec } from '@space-station/shared'
import { TRPCClientError } from '@trpc/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getDeployment, getService } from '#/core/records.ts'
import { LABEL } from '#/docker/labels.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// ports.detect against the real Docker: a helper in the service's network namespace reads /proc/net, and the helper
// is gone afterwards. ports.exposed: the image's EXPOSE list, read from the image on the server without a pull or a
// container.

let h: Harness
let projectId = ''
/**
 * A project that is never deployed, for the services that must stay undeployed: `deployed` deploys every staged
 * service of its project, and one of these names an image no registry has.
 */
let idleProjectId = ''
const project = `pdetect${Math.floor(Math.random() * 1e6)}`

beforeAll(async () => {
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Port detection', slug: project })).id
  idleProjectId = (await h.api.projects.create.mutate({ name: 'Never deployed', slug: `${project}idle` })).id
})

/** Creates a service in the project that is never deployed; returns its id. */
async function undeployed(name: string, image: string): Promise<string> {
  return (
    await h.api.services.create.mutate({ projectId: idleProjectId, name, source: { type: 'image', image } })
  ).id
}

afterAll(async () => {
  await h?.close()
})

/** Creates a service with these deploy (and networking) settings and deploys it; returns its id. */
async function deployed(
  name: string,
  image: string,
  deploy: Partial<ServiceSpec['deploy']> = {},
  networking?: ServiceSpec['networking'],
): Promise<string> {
  const id = (await h.api.services.create.mutate({ projectId, name, source: { type: 'image', image } })).id
  const current = (await h.api.services.get.query({ id })).effective
  if (!current) throw new Error('no settings')
  await h.api.services.update.mutate({
    id,
    change: {
      section: 'deploy',
      value: {
        ...current.deploy,
        stopTimeoutSeconds: 1,
        healthcheck: { type: 'uptime', seconds: 1 },
        watchSeconds: 1,
        ...deploy,
      },
    },
  })
  if (networking)
    await h.api.services.update.mutate({ id, change: { section: 'networking', value: networking } })
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  const all = await Promise.all(deploymentIds.map((dep) => waitForDeployment(h, dep)))
  // this service's alone: one another test left staged here would deploy along
  expect(all.map((d) => d.serviceId)).toEqual([id])
  const [d] = all
  expect(d?.status, d?.error ?? '').toBe('active')
  return id
}

async function detectError(serviceId: string): Promise<{ code: unknown; message: string }> {
  const err = await h.api.ports.detect.mutate({ serviceId }).then(
    () => null,
    (e: unknown) => e,
  )
  if (!(err instanceof TRPCClientError)) throw new Error('detect did not fail')
  return { code: err.data?.code, message: err.message }
}

/** The panel's helper containers that still exist. */
async function helpers() {
  const { docker } = h.panel.app.docker.get()
  return docker.listContainers({
    all: true,
    filters: { label: [`${LABEL.instance}=${h.panel.app.instanceId}`, `${LABEL.role}=probe`] },
  })
}

describe('ports.detect', () => {
  let nginx = ''

  it('finds nginx on 80/tcp, its EXPOSE, and removes its labelled helper', async () => {
    nginx = await deployed('web', 'nginx:alpine')
    const { docker } = h.panel.app.docker.get()
    // the helper's own events: it exists only while detect runs
    const events = await docker.getEvents({
      filters: {
        type: ['container'],
        label: [`${LABEL.instance}=${h.panel.app.instanceId}`, `${LABEL.role}=probe`],
      },
    })
    let seen = ''
    events.on('data', (c: Buffer) => {
      seen += c.toString('utf8')
    })
    try {
      const r = await h.api.ports.detect.mutate({ serviceId: nginx })
      const svc = getService(h.panel.app, nginx)
      const active = getDeployment(h.panel.app, svc?.activeDeploymentId ?? '')
      expect(r.containerName).toBe(active?.container_name)
      // 0.0.0.0:80 and [::]:80 are one port; Docker's DNS server on 127.0.0.11 is not listed
      expect(r.ports).toEqual([{ port: 80, protocol: 'tcp', loopbackOnly: false }])
      // the image's own list, read from the image the deployment runs: no helper for it (one create below)
      expect(await h.api.ports.exposed.query({ serviceId: nginx })).toEqual({
        ports: [{ port: 80, protocol: 'tcp' }],
        ranges: [],
        image: { origin: 'deployment', ref: 'nginx:alpine', id: active?.image_id, commit: null },
        reason: null,
      })
      expect(await helpers()).toEqual([])
      const until = Date.now() + 5000
      while (!seen.includes('"destroy"') && Date.now() < until)
        await new Promise((res) => setTimeout(res, 100))
    } finally {
      ;(events as unknown as { destroy(): void }).destroy()
    }
    const created = seen
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { Action: string; Actor: { Attributes: Record<string, string> } })
      .filter((e) => e.Action === 'create')
    expect(created).toHaveLength(1)
    expect(created[0]?.Actor.Attributes).toMatchObject({
      [LABEL.managed]: 'true',
      [LABEL.serviceId]: nginx,
      image: 'busybox:1.37',
    })
    expect(seen).toContain('"destroy"')
  })

  it('tells loopback-only TCP from UDP on every address, in an image without EXPOSE', async () => {
    const id = await deployed('udp', 'busybox:1.37', {
      command: ['sh', '-c', 'httpd -p 127.0.0.1:9000 && nc -u -l -p 5353 >/dev/null; sleep 3600'],
    })
    const r = await h.api.ports.detect.mutate({ serviceId: id })
    expect(r.ports).toEqual([
      { port: 5353, protocol: 'udp', loopbackOnly: false },
      { port: 9000, protocol: 'tcp', loopbackOnly: true },
    ])
    expect(await h.api.ports.exposed.query({ serviceId: id })).toMatchObject({
      ports: [],
      ranges: [],
      image: { origin: 'deployment', ref: 'busybox:1.37' },
      reason: null,
    })
    expect(await helpers()).toEqual([])
  })

  it('refuses a service on the host network', async () => {
    const id = await deployed(
      'hostnet',
      'busybox:1.37',
      { command: ['sleep', '3600'] },
      {
        mode: 'host',
        shared: [],
      },
    )
    const err = await detectError(id)
    expect(err.code).toBe('BAD_REQUEST')
    expect(err.message).toMatch(/host network/)
    expect(await helpers()).toEqual([])
  })

  it('refuses a container that stops or is removed while detection runs', async () => {
    const { docker } = h.panel.app.docker.get()
    const create = docker.createContainer
    for (const how of ['stop', 'remove'] as const) {
      const id = await deployed(`gone${how}`, 'busybox:1.37', { command: ['sleep', '3600'] })
      const target =
        getDeployment(h.panel.app, getService(h.panel.app, id)?.activeDeploymentId ?? '')?.container_id ?? ''
      // the target goes away after detect inspected it, just before its helper joins the network namespace:
      // Docker answers 409 for a stopped container and 500 ("No such container") for a removed one
      docker.createContainer = (async (opts: Parameters<typeof create>[0]) => {
        docker.createContainer = create
        const c = docker.getContainer(target)
        if (how === 'stop') await c.stop({ t: 0 })
        else await c.remove({ force: true })
        return create.call(docker, opts)
      }) as typeof create
      try {
        expect(await detectError(id)).toEqual({
          code: 'PRECONDITION_FAILED',
          message: 'The service has no running container',
        })
      } finally {
        docker.createContainer = create
      }
      expect(await helpers()).toEqual([])
    }
  })

  it('refuses a stopped service, one never deployed and an unknown one', async () => {
    await h.api.services.stop.mutate({ id: nginx })
    expect(await detectError(nginx)).toEqual({
      code: 'PRECONDITION_FAILED',
      message: 'The service has no running container',
    })
    const fresh = await undeployed('fresh', 'nginx:alpine')
    expect(await detectError(fresh)).toEqual({
      code: 'PRECONDITION_FAILED',
      message: 'The service has no running container',
    })
    expect((await detectError('doesnotexist1')).code).toBe('NOT_FOUND')
    expect(await helpers()).toEqual([])
  })
})

describe('ports.exposed', () => {
  /** An image no registry has: a pull would fail, so one that happened would show as an error, not a copy. */
  const missing = `stationtest-missing-${Math.floor(Math.random() * 1e6)}:1`

  it("reads Docker's copy of an image never deployed, and never pulls one it lacks", async () => {
    // the tests above pulled nginx:alpine
    const local = await h.api.ports.exposed.query({
      serviceId: await undeployed('localcopy', 'nginx:alpine'),
    })
    expect(local).toMatchObject({
      ports: [{ port: 80, protocol: 'tcp' }],
      image: { origin: 'local', ref: 'nginx:alpine', commit: null },
      reason: null,
    })
    expect(local.image?.id).toMatch(/^sha256:/)

    const absent = await undeployed('absent', missing)
    expect(await h.api.ports.exposed.query({ serviceId: absent })).toEqual({
      ports: [],
      ranges: [],
      image: null,
      reason: 'not-pulled',
    })
    const { docker } = h.panel.app.docker.get()
    expect(await docker.listImages({ filters: { reference: [missing] } })).toEqual([])
    expect(await helpers()).toEqual([])
  })

  it('follows a staged change of image, without falling back to the image the deployment runs', async () => {
    const id = await deployed('staged', 'nginx:alpine')
    await h.api.services.update.mutate({
      id,
      change: { section: 'source', value: { type: 'image', image: missing } },
    })
    expect(await h.api.ports.exposed.query({ serviceId: id })).toMatchObject({
      image: null,
      reason: 'not-pulled',
    })
    await h.api.services.discard.mutate({ id })
    expect(await h.api.ports.exposed.query({ serviceId: id })).toMatchObject({
      ports: [{ port: 80, protocol: 'tcp' }],
      image: { origin: 'deployment' },
    })
  })

  it('refuses an unknown service', async () => {
    const err = await h.api.ports.exposed.query({ serviceId: 'doesnotexist1' }).then(
      () => null,
      (e: unknown) => e,
    )
    if (!(err instanceof TRPCClientError)) throw new Error('exposed did not fail')
    expect(err.data?.code).toBe('NOT_FOUND')
  })
})
