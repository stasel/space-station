import type Docker from 'dockerode'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { builtImageRepo, PROBE_IMAGE } from '#/core/naming.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import { ensureImage } from '#/engine/images.ts'
import { appRouter } from '#/trpc/router.ts'
import { bootPanel, type Harness } from './harness.ts'

// The System page's cleanup against a real daemon. Every object here carries this test panel's instance id, so the
// harness removes whatever the test leaves. The panel starts with daemonCleanup: false and autoCleanup: false: the
// options that reach the whole Docker host (build cache, untagged images) are only checked to be refused, and the
// removal of images without labels (pulled ones, untagged ones) is tested with a fake Docker in the unit tests.

let h: Harness
const slug = `itest${Math.floor(Math.random() * 1e6)}`

beforeAll(async () => {
  h = await bootPanel()
  await ensureImage(h.panel.app.docker.get().docker, PROBE_IMAGE)
})

afterAll(async () => {
  vi.useRealTimers()
  await h?.close()
})

/** An image as the panel's builds label it: busybox committed with those labels, under a built-image tag. */
async function builtImage(tag: string, serviceId: string): Promise<string> {
  const { docker } = h.panel.app.docker.get()
  const id = h.panel.app.instanceId
  const src = await docker.createContainer({
    Image: PROBE_IMAGE,
    Cmd: ['true'],
    Labels: baseLabels(id, 'probe'),
  })
  try {
    const [repo, version] = tag.split(':') as [string, string]
    await src.commit({
      repo,
      tag: version,
      changes: `LABEL ${LABEL.role}=image ${LABEL.serviceId}=${serviceId} itest.tag=${version}`,
    })
  } finally {
    await src.remove({ force: true })
  }
  return (await docker.getImage(tag).inspect()).Id
}

function caller() {
  return appRouter.createCaller({
    app: h.panel.app,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  })
}

describe('cleanup of leftovers', () => {
  it("removes this install's unused built images and stopped helpers, and keeps what is used", async () => {
    const { app } = h.panel
    const { docker } = app.docker.get()
    const api = appRouter.createCaller({
      app,
      user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
      token: 't',
      ip: '127.0.0.1',
      userAgent: 'test',
      secure: false,
      reply: {} as never,
    })
    const repo = builtImageRepo(slug, 'web')
    const unused = `${repo}:1-aaaaaaa`
    const rollback = `${repo}:2-bbbbbbb`
    const pinned = `${repo}:3-ccccccc`
    await builtImage(unused, 'svc-web')
    const rollbackId = await builtImage(rollback, 'svc-web')
    await builtImage(pinned, 'svc-web')

    // the second one is the image of a deployment that still has its container (one that failed, kept for its logs)
    app.db.run(`INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('p1', :s, :s, 1, 1)`, {
      s: slug,
    })
    app.db.run(
      `INSERT INTO services (id, project_id, slug, name, created_at, updated_at) VALUES ('svc-web', 'p1', 'web', 'web', 1, 1)`,
    )
    app.db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, image_ref, image_id, container_id, created_at)
       VALUES ('d1', 'svc-web', 1, 'superseded', 'apply', '{}', :ref, :img, 'kept-container', 1)`,
      { ref: rollback, img: rollbackId },
    )
    // the third one is used by a container the database does not know: Docker refuses to remove it
    const user = await docker.createContainer({
      Image: pinned,
      Cmd: ['true'],
      Labels: baseLabels(app.instanceId, 'service'),
    })
    // a helper a crash left behind
    const helper = await docker.createContainer({
      Image: PROBE_IMAGE,
      Cmd: ['true'],
      Labels: baseLabels(app.instanceId, 'probe'),
    })

    // all of it is new: an hour from now, none of it can belong to a deploy or a download still running
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3_600_000 })
    const found = await api.system.leftovers()
    expect(found.images.map((i) => i.tags).sort()).toEqual([[unused], [pinned]])
    expect(found.images.every((i) => i.service === `${slug}/web`)).toBe(true)
    expect(found.containers.map((c) => c.id)).toEqual([helper.id])

    const r = await api.system.cleanup({
      images: found.images.map((i) => i.id),
      containers: found.containers.map((c) => c.id),
    })
    vi.useRealTimers()
    expect(r.images).toBe(1)
    expect(r.containers).toBe(1)
    expect(r.kept).toEqual([`${pinned}: still in use`])

    await expect(docker.getImage(unused).inspect()).rejects.toMatchObject({ statusCode: 404 })
    await expect(helper.inspect()).rejects.toMatchObject({ statusCode: 404 })
    expect((await docker.getImage(rollback).inspect()).Id).toBe(rollbackId)
    expect((await docker.getImage(pinned).inspect()).RepoTags).toContain(pinned)
    expect((await user.inspect()).Id).toBe(user.id)
    // the base image, pulled and unlabelled, is never a candidate
    expect((await docker.getImage(PROBE_IMAGE).inspect()).Id).toMatch(/^sha256:/)
  })
})

describe('Clean up now', () => {
  it("removes this install's unused built images, stopped helpers and orphan networks, and refuses the host-wide options", async () => {
    const { app } = h.panel
    const { docker } = app.docker.get()
    const api = caller()
    // every Docker API request goes through the modem: none may be a prune
    const dial = vi.spyOn(docker.modem, 'dial')
    const id = app.instanceId
    const net = (name: string) =>
      docker.createNetwork({ Name: name, Labels: baseLabels(id, 'network') }) as Promise<Docker.Network>

    const unused = `${builtImageRepo(`${slug}-now`, 'web')}:1-eeeeeee`
    await builtImage(unused, 'svc-gone')
    const helper = await docker.createContainer({
      Image: PROBE_IMAGE,
      Cmd: ['true'],
      Labels: baseLabels(id, 'probe'),
    })
    // a project network whose project is gone; one whose project is still there; one a stopped container is on
    app.db.run(
      `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('p-kept', :s, :s, 1, 1)`,
      { s: `${slug}-kept` },
    )
    const orphan = await net(`p-${slug}-gone`)
    const recorded = await net(`p-${slug}-kept`)
    const occupied = await net(`p-${slug}-stopped`)
    const onIt = await docker.createContainer({
      Image: PROBE_IMAGE,
      Cmd: ['true'],
      Labels: baseLabels(id, 'service'),
      HostConfig: { NetworkMode: `p-${slug}-stopped` },
    })

    // two hours on: none of it can belong to a deploy, a download or a project being created
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 3_600_000 })
    try {
      const preview = await api.system.cleanupPreview()
      expect(preview.images.filter((i) => i.tags.includes(unused))).toMatchObject([{ source: 'built' }])
      expect(preview.containers.map((c) => c.id)).toContain(helper.id)
      expect(preview.networks.map((n) => n.name)).toEqual([`p-${slug}-gone`])
      // this Space station asks Docker nothing about the rest of the host
      expect(preview.buildCache.unavailable).toMatch(/Not available/)
      expect(preview.untagged).toMatchObject({
        images: [],
        unavailable: expect.stringMatching(/Not available/),
      })

      dial.mockClear()
      await expect(api.system.cleanupRun({ buildCache: true })).rejects.toMatchObject({ code: 'FORBIDDEN' })
      await expect(api.system.cleanupRun({ untagged: ['sha256:0123456789ab'] })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      })
      expect(dial).not.toHaveBeenCalled()

      const r = await api.system.cleanupRun({})
      expect(r.buildCache).toBeNull()
      expect(r.removed).toEqual(expect.arrayContaining([unused, `p-${slug}-gone`]))
    } finally {
      vi.useRealTimers()
    }
    const paths = dial.mock.calls.map(([opts]) => String((opts as { path?: string }).path))
    expect(paths.filter((p) => /prune/.test(p))).toEqual([])
    dial.mockRestore()

    await expect(docker.getImage(unused).inspect()).rejects.toMatchObject({ statusCode: 404 })
    await expect(helper.inspect()).rejects.toMatchObject({ statusCode: 404 })
    await expect(orphan.inspect()).rejects.toMatchObject({ statusCode: 404 })
    expect((await recorded.inspect()).Name).toBe(`p-${slug}-kept`)
    expect((await occupied.inspect()).Name).toBe(`p-${slug}-stopped`)
    expect((await onIt.inspect()).Id).toBe(onIt.id)
    expect((await docker.getImage(PROBE_IMAGE).inspect()).Id).toMatch(/^sha256:/)
    expect(app.settings.get('lastCleanup')).toBeNull()
  })
})
