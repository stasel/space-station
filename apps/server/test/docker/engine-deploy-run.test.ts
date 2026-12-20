import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSession, validateSession } from '#/auth/sessions.ts'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { getService } from '#/core/records.ts'
import { baseLabels, isOurs, LABEL } from '#/docker/labels.ts'
import { ensureImage } from '#/engine/images.ts'
import { readDeploymentLog } from '#/engine/logger.ts'
import { appRouter } from '#/trpc/router.ts'
import type { PullUpdate } from '#/trpc/routers/infra.ts'
import { bootPanel, findFreePort, type Harness, waitForDeployment } from './harness.ts'

// The deploy pipeline against the real Docker: what a failed deploy leaves behind for a service that was stopped, and
// the pull rule deploys share with the New service dialog (an image only this server has).

let h: Harness
let projectId = ''
const project = `itest${Math.floor(Math.random() * 1e6)}`

const deploySettings = {
  command: null,
  entrypoint: null,
  user: '',
  workingDir: '',
  restartPolicy: 'unless-stopped' as const,
  maxRetries: 0,
  stopTimeoutSeconds: 2,
  stopSignal: '',
  init: false,
  healthcheck: { type: 'uptime' as const, seconds: 1 },
  healthTimeoutSeconds: 30,
  watchSeconds: 1,
}

async function deployStaged() {
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  return Promise.all(deploymentIds.map((id) => waitForDeployment(h, id)))
}

beforeAll(async () => {
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Deploy run', slug: project })).id
})

afterAll(async () => {
  await h?.close()
})

describe('a failed deploy of a stopped service', () => {
  it('leaves the previous container stopped with restart policy no, and fails on the health step', async () => {
    const serviceId = (
      await h.api.services.create.mutate({
        projectId,
        name: 'Web',
        source: { type: 'image', image: 'nginx:alpine' },
        ports: [{ containerPort: 80, protocol: 'tcp', hostPort: await findFreePort(), hostIp: '127.0.0.1' }],
        variables: [],
      })
    ).id
    await h.api.services.update.mutate({
      id: serviceId,
      change: { section: 'deploy', value: deploySettings },
    })
    const [first] = await deployStaged()
    expect(first?.status, first?.error ?? '').toBe('active')
    const name = first?.containerName
    if (!name) throw new Error('no container')
    const { docker } = h.panel.app.docker.get()
    const previous = docker.getContainer(name)

    await h.api.services.stop.mutate({ id: serviceId })
    expect((await previous.inspect()).State.Running).toBe(false)

    // a new container is needed (the host port moves it to recreate), and it exits at once
    await h.api.services.update.mutate({
      id: serviceId,
      change: {
        section: 'deploy',
        value: { ...deploySettings, entrypoint: ['sh', '-c', 'exit 3'], restartPolicy: 'no' },
      },
    })
    const [d] = await deployStaged()
    expect(d?.status).toBe('failed')
    expect(d?.strategy).toBe('recreate')
    expect(d?.error).toMatch(/exited with code 3/)
    const steps = (await h.api.deployments.get.query({ id: d?.id ?? '' })).steps
    expect(steps.map((s) => [s.step, s.status])).toEqual([
      ['source', 'done'],
      ['infrastructure', 'done'],
      ['stop-previous', 'done'],
      ['create', 'done'],
      ['start', 'done'],
      ['health', 'failed'],
    ])

    const info = await previous.inspect()
    expect(info.State.Running).toBe(false)
    expect(info.HostConfig.RestartPolicy?.Name).toBe('no')
    expect(getService(h.panel.app, serviceId)?.desiredState).toBe('stopped')
    expect(readDeploymentLog(h.panel.app, d?.id ?? '').map((l) => l.m)).toContain(
      'The previous deployment stays stopped, as the service was before this deployment',
    )
  })
})

describe('an image only this server has', () => {
  it("is used when its registry fails, by the dialog's pull and by a deploy, each with the registry's reason", async () => {
    const { app } = h.panel
    const { docker } = app.docker.get()
    await ensureImage(docker, PROBE_IMAGE)
    // busybox committed under a tag no registry has: its registry is a port nothing listens on, so the pull fails at
    // once, without the network. The image carries this test instance's labels, and only it is removed afterwards.
    const repo = `127.0.0.1:${await findFreePort()}/itest/${project}`
    const ref = `${repo}:local`
    const src = await docker.createContainer({
      Image: PROBE_IMAGE,
      Cmd: ['true'],
      Labels: baseLabels(app.instanceId, 'probe'),
    })
    try {
      await src.commit({ repo, tag: 'local', changes: `LABEL ${LABEL.role}=image` })
    } finally {
      await src.remove({ force: true })
    }
    const local = await docker.getImage(ref).inspect()
    expect(isOurs(local.Config.Labels, app.instanceId)).toBe(true)
    try {
      // the dialog's pull, over the WebSocket (no reply), with a session
      const userId = app.db.get<{ id: string }>('SELECT id FROM users')?.id ?? ''
      const { token } = createSession(app.db, userId, '127.0.0.1', 'test', { bound: false })
      const credentials = { token, plain: false, key: undefined }
      const ws = appRouter.createCaller({
        app,
        user: validateSession(app.db, credentials),
        token,
        credentials,
        ip: '127.0.0.1',
        userAgent: 'test',
        secure: false,
        reply: null,
      })
      const items: PullUpdate[] = []
      for await (const item of await ws.images.pull({ ref })) items.push(item)
      const done = items.at(-1)
      expect(done).toMatchObject({ type: 'done', image: { ref, id: local.Id } })
      const reason = done?.type === 'done' ? done.fallback : null
      expect(reason).toEqual(expect.any(String))
      expect(reason).not.toBe('')

      // a deploy pulls too, and uses the same copy with a warning in its log
      const serviceId = (
        await h.api.services.create.mutate({
          projectId,
          name: 'Local only',
          source: { type: 'image', image: ref },
          ports: [],
          variables: [],
        })
      ).id
      await h.api.services.update.mutate({
        id: serviceId,
        change: { section: 'deploy', value: { ...deploySettings, command: ['sleep', '3600'] } },
      })
      const [deployed] = await deployStaged()
      expect(deployed?.status, deployed?.error ?? '').toBe('active')
      const log = readDeploymentLog(app, deployed?.id ?? '').map((l) => l.m)
      expect(log).toContain(`Pulling ${ref}`)
      expect(log.find((m) => m.startsWith('Pull failed ('))).toMatch(
        new RegExp(
          `^Pull failed \\(.+\\); using the local image ${local.Id.replace(/^sha256:/, '').slice(0, 12)}$`,
        ),
      )
    } finally {
      // only this test's image: by its tag, and only while it still carries this instance's labels
      const left = await docker
        .getImage(ref)
        .inspect()
        .catch(() => null)
      if (left && isOurs(left.Config.Labels, app.instanceId))
        await docker
          .getImage(ref)
          .remove({ force: true })
          .catch(() => {})
    }
  })
})
