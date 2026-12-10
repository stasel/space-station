import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Mount } from '@space-station/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PROBE_IMAGE, volumeName } from '#/core/naming.ts'
import { listAudit } from '#/db/audit.ts'
import { execCollect } from '#/docker/exec.ts'
import { baseLabels, instanceFilter, LABEL } from '#/docker/labels.ts'
import { ensureImage } from '#/engine/images.ts'
import { ensureVolume } from '#/engine/infra.ts'
import { bootPanel, findFreePort, type Harness, waitForDeployment } from './harness.ts'

// Volumes are folders in the data dir, `volumes/<name>`, each a Docker volume bound to its folder, and one volume of
// the server that services of any project may mount. Against the local Docker, which must see the temp dir at the
// same path (Docker Desktop shares it by default). Volume names carry this run's tag: the Docker test files share one
// Docker prefix, and so one namespace of volumes.

let h: Harness
const tag = Math.floor(Math.random() * 1e6)
const projects = { a: `vfa${tag}`, b: `vfb${tag}` }
const ids = { a: '', b: '' }
/** A volume name of this run. */
const vol = (what: string) => `vf${tag}-${what}`
/** The folder of a volume, as this process sees it. */
const folder = (volume: string) => join(h.panel.app.cfg.dataDir, 'volumes', volume)
/** busybox with files in /app/data owned by uid 1234, running as that user: committed by the first test. */
let seeded = ''

beforeAll(async () => {
  h = await bootPanel()
  await ensureImage(h.panel.app.docker.get().docker, PROBE_IMAGE)
  ids.a = (await h.api.projects.create.mutate({ name: 'Folders A', slug: projects.a })).id
  ids.b = (await h.api.projects.create.mutate({ name: 'Folders B', slug: projects.b })).id
})

afterAll(async () => {
  await h?.close()
})

/** A service with one volume, created and deployed by applying its project's staged changes. */
async function deployService(
  projectId: string,
  name: string,
  o: { image?: string; volume?: string; target?: string; script: string; mounts?: Mount[] },
) {
  const id = (
    await h.api.services.create.mutate({
      projectId,
      name,
      source: { type: 'image', image: o.image ?? PROBE_IMAGE },
      mounts: o.mounts ?? [
        { type: 'volume', volume: o.volume ?? '', target: o.target ?? '/data', readOnly: false },
      ],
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
        watchSeconds: 1,
        healthTimeoutSeconds: 60,
        stopTimeoutSeconds: 1,
        command: ['sh', '-c', o.script],
        healthcheck: { type: 'uptime', seconds: 1 },
      },
    },
  })
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  const [d] = await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x)))
  return { id, d }
}

/** Runs a command in the service's active container. */
async function exec(serviceId: string, cmd: string[]) {
  const name = (await h.api.services.get.query({ id: serviceId })).activeDeployment?.containerName
  if (!name) throw new Error('no active container')
  const { docker } = h.panel.app.docker.get()
  return execCollect(docker, docker.getContainer(name), cmd)
}

describe('a new volume', () => {
  it("gets the image's files at its mount point, with their owner, in a folder of the data dir", async () => {
    const { app } = h.panel
    const { docker } = app.docker.get()
    // busybox committed with a non-root user's files, under a registry nothing listens on (no network); labelled
    // with this test instance, so the harness removes it
    const repo = `127.0.0.1:${await findFreePort()}/itest/seeded${tag}`
    const src = await docker.createContainer({
      Image: PROBE_IMAGE,
      Cmd: [
        'sh',
        '-c',
        'mkdir -p /app/data/sub && echo seed > /app/data/sub/seed.txt && chown -R 1234:1234 /app',
      ],
      Labels: baseLabels(app.instanceId, 'probe'),
    })
    try {
      await src.start()
      expect((await src.wait()).StatusCode).toBe(0)
      await src.commit({ repo, tag: 'local', changes: ['USER 1234', `LABEL ${LABEL.role}=image`] } as never)
    } finally {
      await src.remove({ force: true })
    }
    seeded = `${repo}:local`

    const volume = vol('seed')
    // the user of the image writes to the volume itself: it has the owner of the image's folder
    const { id, d } = await deployService(ids.a, 'Seeded', {
      image: seeded,
      volume,
      target: '/app/data',
      script: 'echo written > /app/data/own.txt && sleep 3600',
    })
    expect(d?.status, d?.error ?? '').toBe('active')
    expect(readFileSync(join(folder(volume), 'sub', 'seed.txt'), 'utf8')).toBe('seed\n')
    expect(readFileSync(join(folder(volume), 'own.txt'), 'utf8')).toBe('written\n')
    const owners = await exec(id, [
      'stat',
      '-c',
      '%u',
      '/app/data',
      '/app/data/sub/seed.txt',
      '/app/data/own.txt',
    ])
    expect(owners.stdout.trim().split('\n')).toEqual(['1234', '1234', '1234'])

    // a Docker volume of the server, not of the project, bound to that folder as Docker sees it
    const info = await docker.getVolume(volumeName(volume)).inspect()
    expect(info.Driver).toBe('local')
    expect(info.Options).toEqual({
      type: 'none',
      o: 'bind',
      device: join(realpathSync(app.cfg.dataDir), 'volumes', volume),
    })
    expect(info.Labels).toEqual({ ...baseLabels(app.instanceId, 'volume'), [LABEL.volume]: volume })
    // the Volumes page: ready, its folder as Docker sees it, and a size Docker itself would not give
    const listed = (await h.api.volumes.list.query()).find((v) => v.volume === volume)
    expect(listed).toMatchObject({
      state: 'ready',
      folder: join(realpathSync(app.cfg.dataDir), 'volumes', volume),
      ownFolder: null,
    })
    expect(listed?.createdAt).toBeGreaterThan(0)
    const size = (await h.api.volumes.sizes.query())[volume]
    expect(size).toMatchObject({ complete: true, incomplete: null })
    expect(size?.bytes).toBeGreaterThan(0)
    // the storage check cleaned up after itself
    expect(existsSync(join(app.cfg.dataDir, 'volumes', '.storage-check'))).toBe(false)
  })

  it('adopts a folder that is already there: its files win over the image', async () => {
    expect(seeded, 'the first test committed the image').not.toBe('')
    const volume = vol('adopt')
    mkdirSync(folder(volume), { recursive: true })
    writeFileSync(join(folder(volume), 'kept.txt'), 'from before\n')
    const { id, d } = await deployService(ids.a, 'Adopter', {
      image: seeded,
      volume,
      target: '/app/data',
      script: 'sleep 3600',
    })
    expect(d?.status, d?.error ?? '').toBe('active')
    // Docker copies an image's files only into an empty volume
    expect((await exec(id, ['ls', '/app/data'])).stdout.trim()).toBe('kept.txt')
    expect((await exec(id, ['cat', '/app/data/kept.txt'])).stdout).toBe('from before\n')
  })
})

describe('a volume two projects mount', () => {
  it('is one folder; deleting a service keeps it while the other uses it, and the last delete removes it', async () => {
    const volume = vol('shared')
    const name = volumeName(volume)
    const writer = await deployService(ids.a, 'Writer', {
      volume,
      script: 'echo from-a > /data/a.txt && sleep 3600',
    })
    expect(writer.d?.status, writer.d?.error ?? '').toBe('active')
    const reader = await deployService(ids.b, 'Reader', { volume, script: 'sleep 3600' })
    expect(reader.d?.status, reader.d?.error ?? '').toBe('active')
    expect((await exec(reader.id, ['cat', '/data/a.txt'])).stdout).toBe('from-a\n')

    const listed = (await h.api.volumes.list.query()).find((v) => v.volume === volume)
    expect(listed).toMatchObject({ dockerName: name, state: 'ready', problem: null })
    expect(listed?.users.map((u) => u.label).sort()).toEqual([`${projects.a}/writer`, `${projects.b}/reader`])
    await expect(h.api.volumes.delete.mutate({ volume, confirm: volume })).rejects.toThrow(
      /Detach it first from/,
    )

    // deleted with its volumes, the writer leaves this one to the reader
    await h.api.services.stageDelete.mutate({ id: writer.id, confirm: 'writer', withVolumes: true })
    const first = await h.api.changes.deploy.mutate({ projectId: ids.a })
    expect(first.deleteErrors).toEqual([])
    expect(first.keptVolumes).toEqual([
      { service: 'writer', volume: `${volume} (used by ${projects.b}/reader)` },
    ])
    expect(first.volumeErrors).toEqual([])
    expect(readFileSync(join(folder(volume), 'a.txt'), 'utf8')).toBe('from-a\n')
    expect((await exec(reader.id, ['cat', '/data/a.txt'])).stdout).toBe('from-a\n')

    // the reader goes without its volumes: then nothing uses it, and the Volumes page may delete it
    await h.api.services.stageDelete.mutate({ id: reader.id, confirm: 'reader', withVolumes: false })
    expect((await h.api.changes.deploy.mutate({ projectId: ids.b })).deleteErrors).toEqual([])
    expect(existsSync(folder(volume))).toBe(true)
    await expect(h.api.volumes.delete.mutate({ volume, confirm: volume })).resolves.toEqual({
      ok: true,
      folderError: null,
    })
    const { docker } = h.panel.app.docker.get()
    await expect(docker.getVolume(name).inspect()).rejects.toMatchObject({ statusCode: 404 })
    // with the files the containers wrote (as root: on Linux, a helper container removes those)
    expect(existsSync(folder(volume))).toBe(false)
    expect(listAudit(h.panel.app.db, 5).find((e) => e.action === 'volume.delete')?.target).toBe(volume)
    // renamed out of the volume's name before its files went, and nothing of it is left
    expect(readdirSync(join(h.panel.app.cfg.dataDir, 'volumes')).filter((n) => n.includes(volume))).toEqual(
      [],
    )
  })

  it('is removed with the last service deleted with its volumes, folder and all', async () => {
    const volume = vol('last')
    const svc = await deployService(ids.b, 'Last', {
      volume,
      script: 'mkdir -p /data/deep/er && echo x > /data/deep/er/file && sleep 3600',
    })
    expect(svc.d?.status, svc.d?.error ?? '').toBe('active')
    expect(existsSync(join(folder(volume), 'deep', 'er', 'file'))).toBe(true)
    await h.api.services.stageDelete.mutate({ id: svc.id, confirm: 'last', withVolumes: true })
    const r = await h.api.changes.deploy.mutate({ projectId: ids.b })
    expect(r).toMatchObject({ deleteErrors: [], keptVolumes: [], volumeErrors: [] })
    const { docker } = h.panel.app.docker.get()
    await expect(docker.getVolume(volumeName(volume)).inspect()).rejects.toMatchObject({ statusCode: 404 })
    expect(existsSync(folder(volume))).toBe(false)
  })
})

describe('a volume that is only a folder, or only a Docker volume', () => {
  it('lists a folder put there by hand as folder-only, adopts it on deploy, and deletes it unused', async () => {
    const volume = vol('loose')
    mkdirSync(folder(volume), { recursive: true })
    writeFileSync(join(folder(volume), 'by-hand.txt'), 'kept\n')
    const row = async () => (await h.api.volumes.list.query()).find((v) => v.volume === volume)
    expect(await row()).toMatchObject({ state: 'folder-only', problem: null, users: [] })
    expect((await h.api.volumes.sizes.query())[volume]).toMatchObject({ complete: true })

    // unused, it can go: there is no Docker volume to remove, only the folder
    await expect(h.api.volumes.delete.mutate({ volume, confirm: volume })).resolves.toEqual({
      ok: true,
      folderError: null,
    })
    expect(existsSync(folder(volume))).toBe(false)
    expect(await row()).toBeUndefined()
    expect(listAudit(h.panel.app.db, 1)[0]).toMatchObject({ action: 'volume.delete', target: volume })

    // made again by hand and mounted: the deploy binds a Docker volume to it, with its files
    mkdirSync(folder(volume), { recursive: true })
    writeFileSync(join(folder(volume), 'by-hand.txt'), 'kept\n')
    const svc = await deployService(ids.a, 'Loose', { volume, script: 'sleep 3600' })
    expect(svc.d?.status, svc.d?.error ?? '').toBe('active')
    expect((await exec(svc.id, ['cat', '/data/by-hand.txt'])).stdout).toBe('kept\n')
    expect(await row()).toMatchObject({ state: 'ready', users: [{ label: `${projects.a}/loose` }] })
  })

  it('lists a Docker volume whose folder is gone as missing-folder, which deploys refuse until it is back', async () => {
    const { app } = h.panel
    const volume = vol('lost')
    // its Docker volume and folder, as a deploy makes them; then the folder goes (a disk that is not mounted)
    expect(await ensureVolume(app, volume)).toBe(true)
    rmSync(folder(volume), { recursive: true })
    const row = async () => (await h.api.volumes.list.query()).find((v) => v.volume === volume)
    const device = join(realpathSync(app.cfg.dataDir), 'volumes', volume)
    expect(await row()).toMatchObject({
      state: 'missing-folder',
      folder: device,
      problem: `The folder ${device} is missing, so services that mount it cannot deploy or start. Put its files back, or create the folder empty to start the volume over: Docker copies the image's files into an empty folder.`,
    })
    expect((await h.api.volumes.sizes.query())[volume]).toBeUndefined()
    await expect(h.api.volumes.prepareBackup.mutate({ volume })).rejects.toMatchObject({
      data: { code: 'NOT_FOUND' },
    })

    const { id, d } = await deployService(ids.b, 'Lost', { volume, script: 'sleep 3600' })
    expect(d?.status).toBe('failed')
    expect(d?.error ?? '').toContain(`The folder of volume ${volume} (${device}) is missing`)

    // created empty again, it is ready; unused, it is deleted with its Docker volume
    mkdirSync(folder(volume))
    expect(await row()).toMatchObject({ state: 'ready', users: [{ label: `${projects.b}/lost` }] })
    await h.api.services.stageDelete.mutate({ id, confirm: 'lost', withVolumes: false })
    expect((await h.api.changes.deploy.mutate({ projectId: ids.b })).deleteErrors).toEqual([])
    await expect(h.api.volumes.delete.mutate({ volume, confirm: volume })).resolves.toMatchObject({
      ok: true,
    })
    const { docker } = app.docker.get()
    await expect(docker.getVolume(volumeName(volume)).inspect()).rejects.toMatchObject({ statusCode: 404 })
    expect(existsSync(folder(volume))).toBe(false)
  })
})

describe('a volume whose folder a container mounts as a host folder', () => {
  it('is not deleted from under it: refused, every file kept, until the mount goes', async () => {
    const volume = vol('bound')
    const sub = join(folder(volume), 'sub')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(sub, 'kept.txt'), 'kept\n')
    // a folder in the volume's folder, mounted as a host folder by a service that does not mount the volume
    const binder = await deployService(ids.a, 'Binder', {
      mounts: [{ type: 'bind', source: sub, target: '/data', readOnly: false }],
      script: 'sleep 3600',
    })
    expect(binder.d?.status, binder.d?.error ?? '').toBe('active')
    expect((await exec(binder.id, ['cat', '/data/kept.txt'])).stdout).toBe('kept\n')
    // no service mounts the volume itself, but its files are the volume's: the Volumes page lists it as a user
    const row = (await h.api.volumes.list.query()).find((v) => v.volume === volume)
    expect(row).toMatchObject({
      state: 'folder-only',
      users: [{ label: `${projects.a}/binder`, via: 'applied', leaving: false, hostFolder: true }],
    })
    await expect(h.api.volumes.delete.mutate({ volume, confirm: volume })).rejects.toThrow(
      `Detach it first from: ${projects.a}/binder (host folder)`,
    )
    expect(readFileSync(join(sub, 'kept.txt'), 'utf8')).toBe('kept\n')
    expect((await exec(binder.id, ['cat', '/data/kept.txt'])).stdout).toBe('kept\n')

    // staged for deletion, it still runs on the folder: still refused
    await h.api.services.stageDelete.mutate({ id: binder.id, confirm: 'binder', withVolumes: false })
    await expect(h.api.volumes.delete.mutate({ volume, confirm: volume })).rejects.toThrow(
      `Detach it first from: ${projects.a}/binder (host folder)`,
    )
    // the service goes: then the folder may
    expect((await h.api.changes.deploy.mutate({ projectId: ids.a })).deleteErrors).toEqual([])
    await expect(h.api.volumes.delete.mutate({ volume, confirm: volume })).resolves.toEqual({
      ok: true,
      folderError: null,
    })
    expect(existsSync(folder(volume))).toBe(false)
  })
})

describe('a volume whose files are not where Space station keeps them', () => {
  it('is refused when its Docker volume is bound to another folder', async () => {
    const { app } = h.panel
    const { docker } = app.docker.get()
    const volume = vol('moved')
    const elsewhere = mkdtempSync(join(tmpdir(), 'panel-vf-elsewhere-'))
    try {
      // a volume of this install (its labels), made by hand from another folder
      await docker.createVolume({
        Name: volumeName(volume),
        Driver: 'local',
        DriverOpts: { type: 'none', o: 'bind', device: realpathSync(elsewhere) },
        Labels: { ...baseLabels(app.instanceId, 'volume'), [LABEL.volume]: volume },
      })
      mkdirSync(folder(volume), { recursive: true })
      const { d } = await deployService(ids.a, 'Moved', { volume, script: 'sleep 3600' })
      expect(d?.status).toBe('failed')
      const problem = `keeps its files in ${realpathSync(elsewhere)}, not in the volume's folder ${join(realpathSync(app.cfg.dataDir), 'volumes', volume)}`
      expect(d?.error ?? '').toContain(problem)
      // the Volumes page says so before any deploy, in the same words
      const listed = (await h.api.volumes.list.query()).find((v) => v.volume === volume)
      expect(listed).toMatchObject({ state: 'elsewhere', problem: expect.stringContaining(problem) })
      expect(await docker.listContainers({ all: true, filters: { volume: [volumeName(volume)] } })).toEqual(
        [],
      )
    } finally {
      await docker
        .getVolume(volumeName(volume))
        .remove()
        .catch(() => {})
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it('is never created while Docker finds another folder at the data dir path', async () => {
    // SPACE_STATION_HOST_DATA_DIR naming a folder that is not this panel's data dir
    const wrong = mkdtempSync(join(tmpdir(), 'panel-vf-wrong-'))
    mkdirSync(join(wrong, 'volumes'))
    const other = await bootPanel({ SPACE_STATION_HOST_DATA_DIR: realpathSync(wrong) })
    try {
      const projectId = (await other.api.projects.create.mutate({ name: 'Wrong', slug: `vfw${tag}` })).id
      const volume = vol('wrong')
      const id = (
        await other.api.services.create.mutate({
          projectId,
          name: 'Nowhere',
          source: { type: 'image', image: PROBE_IMAGE },
          mounts: [{ type: 'volume', volume, target: '/data', readOnly: false }],
        })
      ).id
      const { deploymentIds } = await other.api.changes.deploy.mutate({ projectId })
      const [d] = await Promise.all(deploymentIds.map((x) => waitForDeployment(other, x)))
      expect(d?.status).toBe('failed')
      expect(d?.error ?? '').toMatch(
        /^Volumes cannot be created: Docker finds no check file in .*SPACE_STATION_HOST_DATA_DIR says the data folder is/s,
      )
      const { docker } = other.panel.app.docker.get()
      const volumes = (await docker.listVolumes({ filters: instanceFilter(other.panel.app.instanceId) }))
        .Volumes
      expect(volumes ?? []).toEqual([])
      expect(existsSync(join(other.panel.app.cfg.dataDir, 'volumes', volume))).toBe(false)
      expect(existsSync(join(wrong, 'volumes', volume))).toBe(false)
      expect((await other.api.services.get.query({ id })).activeDeployment).toBeNull()
    } finally {
      await other.close()
      rmSync(wrong, { recursive: true, force: true })
    }
  })
})
