import type { ServiceSpec } from '@space-station/shared'
import { TRPCClientError } from '@trpc/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getDeployment, getService } from '#/core/records.ts'
import { LABEL } from '#/docker/labels.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// ports.detect against the real Docker: a helper in the service's network namespace reads /proc/net, the image is
// inspected for EXPOSE, and the helper is gone afterwards.

let h: Harness
let projectId = ''
const project = `pdetect${Math.floor(Math.random() * 1e6)}`

beforeAll(async () => {
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Port detection', slug: project })).id
})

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
  const [d] = await Promise.all(deploymentIds.map((dep) => waitForDeployment(h, dep)))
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
      expect(r.containerName).toBe(getDeployment(h.panel.app, svc?.activeDeploymentId ?? '')?.container_name)
      // 0.0.0.0:80 and [::]:80 are one port; Docker's DNS server on 127.0.0.11 is not listed
      expect(r.ports).toEqual([{ port: 80, protocol: 'tcp', loopbackOnly: false }])
      expect(r.exposed).toContainEqual({ port: 80, protocol: 'tcp' })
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
    expect(r.exposed).toEqual([])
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
    const fresh = (
      await h.api.services.create.mutate({
        projectId,
        name: 'fresh',
        source: { type: 'image', image: 'nginx:alpine' },
      })
    ).id
    expect(await detectError(fresh)).toEqual({
      code: 'PRECONDITION_FAILED',
      message: 'The service has no running container',
    })
    expect((await detectError('doesnotexist1')).code).toBe('NOT_FOUND')
    expect(await helpers()).toEqual([])
  })
})
