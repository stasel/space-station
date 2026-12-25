import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type Docker from 'dockerode'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execCollect } from '#/docker/exec.ts'
import { LABEL } from '#/docker/labels.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// A save of a file of a volume (engine/file-saves.ts), for real: a volume that a running service mounts. What is
// checked is what the Files page promises: a save writes the file in the volume's folder, where the service's
// container reads it, and keeps both versions; it restarts nothing (the container is the one that ran before, still
// running); a file that changed on the server is not written over; and the history goes with the volume.

let h: Harness
let docker: Docker
let serviceId = ''
const run = Math.floor(Math.random() * 1e6)
const project = `itest${run}`
/** Volumes are server-wide and the Docker tests share one prefix: a name of this run's own. */
const volume = `${project}-config`
const file = () => join(realpathSync(h.panel.app.cfg.dataDir), 'volumes', volume, 'app.conf')

async function until<T>(
  what: string,
  read: () => Promise<T>,
  done: (v: T) => boolean,
  ms = 60_000,
): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await read()
    if (done(v)) return v
    if (Date.now() > end) throw new Error(`${what} did not happen in time: ${JSON.stringify(v)}`)
    await new Promise((r) => setTimeout(r, 250))
  }
}

/** The service's container, as Docker has it now. */
async function container() {
  const [c] = await docker.listContainers({
    all: true,
    filters: { label: [`${LABEL.serviceId}=${serviceId}`] },
  })
  if (!c) throw new Error('The service has no container')
  return docker.getContainer(c.Id).inspect()
}

/** Saves the file's new text over what the server holds now. */
async function save(text: string) {
  const opened = await h.api.files.read.query({ volume, path: 'app.conf' })
  return h.api.files.save.mutate({ volume, path: 'app.conf', text, expect: opened.sha256 ?? '' })
}

beforeAll(async () => {
  h = await bootPanel()
  docker = h.panel.app.docker.get().docker
  // the config is there before the first deploy, as an app's is once it has run
  mkdirSync(join(h.panel.app.cfg.dataDir, 'volumes', volume), { recursive: true })
  writeFileSync(file(), 'mode = one\n')
  const projectId = (await h.api.projects.create.mutate({ name: 'Files', slug: project })).id
  serviceId = (
    await h.api.services.create.mutate({
      projectId,
      name: 'app',
      source: { type: 'image', image: 'busybox:1.37' },
      mounts: [{ type: 'volume', volume, target: '/config', readOnly: false }],
    })
  ).id
  const deploy = (await h.api.services.get.query({ id: serviceId })).effective?.deploy
  if (!deploy) throw new Error('no deploy settings')
  await h.api.services.update.mutate({
    id: serviceId,
    change: {
      section: 'deploy',
      value: {
        ...deploy,
        watchSeconds: 0,
        stopTimeoutSeconds: 1,
        command: ['sleep', '3600'],
        healthcheck: { type: 'uptime', seconds: 1 },
      },
    },
  })
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  for (const d of await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x, 120_000))))
    expect(d.status, d.error ?? '').toBe('active')
}, 240_000)

afterAll(async () => {
  await h?.close()
})

describe('a save of a file of a volume a service mounts', () => {
  it('names the service with its status and where its container has the volume', async () => {
    expect(await h.api.files.services.query({ volume })).toEqual([
      expect.objectContaining({
        serviceId,
        label: `${project}/app`,
        status: 'online',
        mounts: [{ target: '/config', readOnly: false, from: '' }],
      }),
    ])
  })

  it('writes the file where the container reads it, keeps both versions, and restarts nothing', async () => {
    const before = await container()
    const saved = await save('mode = two\n# a comment\n')
    expect(saved).toMatchObject({ path: 'app.conf', stat: { kind: 'file', size: 23 } })
    expect(Object.keys(saved).sort()).toEqual(['path', 'sha256', 'stat'])
    expect(readFileSync(file(), 'utf8')).toBe('mode = two\n# a comment\n')

    // the same container, started once, never stopped: it reads the new text without having been restarted
    const after = await container()
    expect(after.Id).toBe(before.Id)
    expect(after.State.StartedAt).toBe(before.State.StartedAt)
    expect(after.RestartCount).toBe(before.RestartCount)
    expect(after.State.Running).toBe(true)
    const read = await execCollect(docker, docker.getContainer(after.Id), ['cat', '/config/app.conf'])
    expect(read.stdout).toBe('mode = two\n# a comment\n')
    expect((await h.api.services.get.query({ id: serviceId })).status).toBe('online')

    // what was there before the first save was written by nobody Space station knows
    const history = await h.api.files.history.query({ volume, path: 'app.conf' })
    expect(history.map((v) => [v.kind, v.actor, v.size])).toEqual([
      ['saved', 'admin', 23],
      ['found', '', 11],
    ])
    const was = await h.api.files.version.query({ volume, path: 'app.conf', id: history[1]?.id ?? 0 })
    expect(was.text).toEqual({ text: 'mode = one\n', bom: false })

    const audit = await h.api.system.audit.query({ limit: 5 })
    expect(audit.find((a) => a.action === 'file.save')).toMatchObject({
      actor: 'admin',
      target: `${volume}:app.conf`,
      detail: '11 to 23 bytes',
    })
    // nothing of the file's text is in the audit log
    expect(JSON.stringify(audit)).not.toContain('mode =')
  })

  it('saves one file after another, each on its own', async () => {
    await h.api.files.createFile.mutate({ volume, path: 'extra.conf' })
    const extra = await h.api.files.read.query({ volume, path: 'extra.conf' })
    await h.api.files.save.mutate({
      volume,
      path: 'extra.conf',
      text: 'extra = 1\n',
      expect: extra.sha256 ?? '',
    })
    await save('mode = three\n')
    await save('mode = four\n')
    expect(readFileSync(file(), 'utf8')).toBe('mode = four\n')
    expect(readFileSync(join(file(), '..', 'extra.conf'), 'utf8')).toBe('extra = 1\n')
    expect((await h.api.files.history.query({ volume, path: 'app.conf' })).map((v) => v.kind)).toEqual([
      'saved',
      'saved',
      'saved',
      'found',
    ])
    // a file made empty has its first save as its first version: before it, there was nothing to keep
    expect((await h.api.files.history.query({ volume, path: 'extra.conf' })).map((v) => v.kind)).toEqual([
      'saved',
    ])
  })

  it('keeps what was written outside Space station as a found version at the next save', async () => {
    writeFileSync(file(), 'mode = set in a shell\n')
    await save('mode = five\n')
    const history = await h.api.files.history.query({ volume, path: 'app.conf' })
    expect(history.slice(0, 2).map((v) => v.kind)).toEqual(['saved', 'found'])
    const found = await h.api.files.version.query({ volume, path: 'app.conf', id: history[1]?.id ?? 0 })
    expect(found.text.text).toBe('mode = set in a shell\n')
  })

  it('tells a file that changed on the server since it was opened, and leaves it as it is', async () => {
    const opened = await h.api.files.read.query({ volume, path: 'app.conf' })
    writeFileSync(file(), 'mode = changed in a shell\n')
    await expect(
      h.api.files.save.mutate({
        volume,
        path: 'app.conf',
        text: 'mode = mine\n',
        expect: opened.sha256 ?? '',
      }),
    ).rejects.toMatchObject({ data: { code: 'CONFLICT' } })
    expect(readFileSync(file(), 'utf8')).toBe('mode = changed in a shell\n')
  })

  it('drops the history with the volume', async () => {
    expect((await h.api.files.history.query({ volume, path: 'app.conf' })).length).toBeGreaterThan(3)
    await h.api.services.stageDelete.mutate({ id: serviceId, withVolumes: true, confirm: 'app' })
    const projectId = (await h.api.projects.list.query()).find((p) => p.slug === project)?.id ?? ''
    await h.api.changes.deploy.mutate({ projectId })
    await until(
      'the history going with the volume',
      () => h.api.files.history.query({ volume, path: 'app.conf' }),
      (versions) => versions.length === 0,
    )
    await expect(h.api.files.list.query({ volume, path: '' })).rejects.toMatchObject({
      data: { code: 'NOT_FOUND' },
    })
  })
})
