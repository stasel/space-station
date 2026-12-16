import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { runAutoUpdates } from '#/engine/updates.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// Image updates end to end (engine/updates.ts): a check finds a newer image under the tag, Update deploys it as a
// deployment of its own trigger, the check after it finds the service up to date, and an automatic update runs once
// per version. Docker Hub's registry API is answered here (the tag's digest is whatever the test says); the deploy's
// pull is Docker's own, of an image the other tests use too.

const IMAGE = 'nginx:alpine'
const FAKE = (c: string) => `sha256:${c.repeat(64)}`

let h: Harness
let projectId = ''
const project = `itest${Math.floor(Math.random() * 1e6)}`
/** What the fake registry says the tag names now. */
let remote = FAKE('f')

beforeAll(async () => {
  const real = globalThis.fetch
  vi.stubGlobal('fetch', async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.host === 'auth.docker.io') return Response.json({ token: 'anon' })
    if (url.host !== 'registry-1.docker.io') return real(input, init)
    if (url.pathname.endsWith('/tags/list'))
      return Response.json({
        tags: ['alpine', '1.29-alpine', '1.29.3-alpine', '1.31-alpine', '1.31.0-alpine'],
      })
    const tag = url.pathname.split('/manifests/')[1]
    const digest = tag === 'alpine' || tag === '1.29.3-alpine' ? remote : FAKE('0')
    return new Response(null, { headers: { 'docker-content-digest': digest } })
  })
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Updates', slug: project })).id
})

afterAll(async () => {
  await h?.close()
  vi.unstubAllGlobals()
})

/** The digest Docker Hub gave the image the service runs. */
async function realDigest(): Promise<string> {
  const { docker } = h.panel.app.docker.get()
  const info = await docker.getImage(IMAGE).inspect()
  const d = (info.RepoDigests ?? []).find((r) => r.startsWith('nginx@'))
  if (!d) throw new Error('no repo digest for nginx:alpine')
  return d.slice(d.indexOf('@') + 1)
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const end = Date.now() + 30_000
  for (;;) {
    const v = await read()
    if (ok(v)) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 300))
  }
}

describe('image updates', () => {
  let serviceId = ''

  it('finds a newer image under the tag, and names its version', async () => {
    serviceId = (
      await h.api.services.create.mutate({ projectId, name: 'Web', source: { type: 'image', image: IMAGE } })
    ).id
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    for (const id of deploymentIds) expect((await waitForDeployment(h, id)).status).toBe('active')

    expect((await h.api.updates.check.mutate({ id: serviceId })).outcome).toBe('available')
    const svc = await h.api.services.get.query({ id: serviceId })
    expect(svc.update).toMatchObject({
      available: true,
      version: '1.29.3-alpine',
      pinned: false,
      error: null,
    })
    // the project card counts it
    expect((await h.api.projects.list.query()).find((p) => p.id === projectId)?.updates).toBe(1)
  })

  it('installs it as an update, after which the service is up to date', async () => {
    // the registry now names what the pull brings
    remote = await realDigest()
    const { deploymentId } = await h.api.updates.install.mutate({ id: serviceId })
    const d = await waitForDeployment(h, deploymentId)
    expect(d.status, d.error ?? '').toBe('active')
    expect(d.trigger).toBe('update')
    // the check the deploy's end starts
    const svc = await until(
      () => h.api.services.get.query({ id: serviceId }),
      (s) => s.update?.available === false && s.update.running === '1.29.3-alpine',
      'the check after the update',
    )
    // `alpine` names no version, so nothing is beyond it: a check of 1.29-alpine would report 1.31-alpine
    expect(svc.update?.newer).toEqual([])
    const audit = await h.api.system.audit.query({ limit: 20 })
    expect(audit.some((e) => e.action === 'deploy.update' && e.actor === 'admin')).toBe(true)
    // the check runs once the update is active; the deploy goes on to stop the old container, and the automatic pass
    // leaves a busy service alone
    await h.panel.app.engine.whenDone(deploymentId)
  })

  it('updates automatically once per version', async () => {
    await h.api.updates.setAuto.mutate({ id: serviceId, enabled: true })
    remote = FAKE('e')
    expect(await runAutoUpdates(h.panel.app)).toBe(1)
    const history = await h.api.deployments.list.query({ serviceId })
    const auto = history.find(
      (d) => d.trigger === 'update' && d.seq === Math.max(...history.map((x) => x.seq)),
    )
    expect(auto).toBeTruthy()
    // the pull brought the image Docker Hub really has, not the one the registry here claims: it is still "newer",
    // and the same version is not tried again
    expect(await runAutoUpdates(h.panel.app)).toBe(0)
  })
})
