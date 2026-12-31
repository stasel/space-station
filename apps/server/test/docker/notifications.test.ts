import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// A service that goes down and comes back, as Docker tells it (notify/watch.ts): each step reaches a webhook, here a
// listener of this test. The waits are the real ones: 30 s down, 60 s online.

let h: Harness
let listener: Server
const project = `itest${Math.floor(Math.random() * 1e6)}`
const got: { event: string; title: string; message: string }[] = []

beforeAll(async () => {
  listener = createServer((req, res) => {
    let text = ''
    req.on('data', (chunk) => {
      text += chunk
    })
    req.on('end', () => {
      got.push(JSON.parse(text))
      res.end()
    })
  })
  await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done))
  h = await bootPanel()
})

afterAll(async () => {
  await h?.close()
  await new Promise((done) => listener.close(done))
})

const events = () => got.map((m) => `${m.event} ${m.title}`)

describe('a service whose container dies', () => {
  it('is told as crashed, then as back online, and not when the user stops it', async () => {
    const { port } = listener.address() as AddressInfo
    await h.api.notifications.create.mutate({
      name: 'Test',
      config: { type: 'webhook', url: `http://127.0.0.1:${port}/`, headerName: null },
    })
    const projectId = (await h.api.projects.create.mutate({ name: 'Notify', slug: project })).id
    const { id } = await h.api.services.create.mutate({
      projectId,
      name: 'box',
      source: { type: 'image', image: 'busybox:1.37' },
    })
    const { effective } = await h.api.services.get.query({ id })
    if (!effective) throw new Error('no settings')
    await h.api.services.update.mutate({
      id,
      change: {
        section: 'deploy',
        value: {
          ...effective.deploy,
          command: ['sleep', '1d'],
          restartPolicy: 'no',
          healthcheck: { type: 'uptime', seconds: 1 },
          watchSeconds: 0,
          stopTimeoutSeconds: 1,
        },
      },
    })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    const [d] = await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x)))
    expect(d?.status, d?.error ?? '').toBe('active')

    // the container this test's own instance just made
    const container = `${project}-box-1`
    await h.panel.app.docker.get().docker.getContainer(container).kill()
    const killed = Date.now()
    await expect.poll(events, { timeout: 60_000, interval: 250 }).toHaveLength(1)
    expect(Date.now() - killed).toBeGreaterThan(29_000)
    expect(events()).toEqual([`service.down Crashed: ${project}/box`])
    expect(got[0]?.message).toBe('Its container stopped with exit code 137 (it was killed).')

    await h.api.services.start.mutate({ id })
    const started = Date.now()
    await expect.poll(events, { timeout: 90_000, interval: 250 }).toHaveLength(2)
    expect(Date.now() - started).toBeGreaterThan(55_000)
    expect(events()[1]).toBe(`service.recovered Back online: ${project}/box`)

    await h.api.services.stop.mutate({ id })
    await new Promise((r) => setTimeout(r, 35_000))
    expect(events()).toHaveLength(2)
  })
})
