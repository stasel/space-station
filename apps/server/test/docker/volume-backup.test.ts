import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { CADDY_DATA_VOLUME } from '#/core/naming.ts'
import { execCollect } from '#/docker/exec.ts'
import { baseLabels, instanceFilter, LABEL } from '#/docker/labels.ts'
import { run } from '#/security/spawn.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

let h: Harness
/** A second panel, whose volumes are not the first one's. */
let other: Harness | undefined
let serviceId = ''
const project = `itest${Math.floor(Math.random() * 1e6)}`
const volume = `${project}_data`
const tmp = mkdtempSync(join(tmpdir(), 'panel-volume-backup-'))

const download = (
  url: string,
  headers: Record<string, string> = { cookie: h.cookie() },
  signal?: AbortSignal,
) => fetch(`${h.panel.url}${url}`, { headers, signal })

/** The panel's helper containers (role probe), running or not. */
async function helpers() {
  const { docker } = h.panel.app.docker.get()
  const all = await docker.listContainers({ all: true, filters: instanceFilter(h.panel.app.instanceId) })
  return all.filter((c) => c.Labels[LABEL.role] === 'probe')
}

/** A helper is removed once its archive has been read, which can be a moment after the client got the last byte. */
async function expectNoHelpers() {
  const until = Date.now() + 15_000
  while ((await helpers()).length && Date.now() < until) await new Promise((r) => setTimeout(r, 250))
  expect(await helpers()).toEqual([])
}

async function serviceContainer() {
  const svc = await h.api.services.get.query({ id: serviceId })
  const name = svc.activeDeployment?.containerName
  if (!name) throw new Error('no active container')
  return h.panel.app.docker.get().docker.getContainer(name)
}

beforeAll(async () => {
  h = await bootPanel()
  const projectId = (await h.api.projects.create.mutate({ name: 'Backup', slug: project })).id
  serviceId = (
    await h.api.services.create.mutate({
      projectId,
      name: 'store',
      source: { type: 'image', image: 'busybox:1.37' },
      mounts: [{ type: 'volume', volume: 'data', target: '/data', readOnly: false }],
    })
  ).id
  const svc = await h.api.services.get.query({ id: serviceId })
  const deploy = svc.effective?.deploy
  if (!deploy) throw new Error('no deploy settings')
  await h.api.services.update.mutate({
    id: serviceId,
    change: {
      section: 'deploy',
      value: {
        ...deploy,
        watchSeconds: 1,
        healthTimeoutSeconds: 60,
        stopTimeoutSeconds: 1,
        command: [
          'sh',
          '-c',
          'mkdir -p /data/sub && echo hello from the volume > /data/hello.txt && echo nested > /data/sub/nested.txt && sleep 3600',
        ],
        healthcheck: { type: 'uptime', seconds: 1 },
      },
    },
  })
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  for (const d of await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x, 120_000))))
    expect(d.status, d.error ?? '').toBe('active')
})

afterAll(async () => {
  await other?.close()
  await h?.close()
  rmSync(tmp, { recursive: true, force: true })
})

describe('volume backup download', () => {
  it('streams a .tar.gz of the volume to the signed-in user', async () => {
    const { url, filename } = await h.api.volumes.prepareBackup.mutate({ name: volume })
    expect(url).toMatch(/^\/api\/volumes\/backup\/[\w-]{43}$/)
    expect(filename).toMatch(new RegExp(`^${volume}-\\d{8}-\\d{6}\\.tar\\.gz$`))
    const res = await download(url)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/gzip')
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="${filename}"`)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = Buffer.from(await res.arrayBuffer())
    expect([body[0], body[1]]).toEqual([0x1f, 0x8b])

    const file = join(tmp, filename)
    writeFileSync(file, body)
    const list = await run('tar', ['-tzf', file], { capture: true })
    expect(list.code, list.stderr).toBe(0)
    // relative to the volume's root, so `tar -xzf … -C <mountpoint>` restores it
    expect(list.stdout.split('\n')).toContain('./hello.txt')
    const out = join(tmp, 'out')
    mkdirSync(out)
    const x = await run('tar', ['-xzf', file, '-C', out], { capture: true })
    expect(x.code, x.stderr).toBe(0)
    expect(readFileSync(join(out, 'hello.txt'), 'utf8')).toBe('hello from the volume\n')
    expect(readFileSync(join(out, 'sub', 'nested.txt'), 'utf8')).toBe('nested\n')

    const [entry] = await h.api.system.audit.query({ limit: 1 })
    expect(entry).toMatchObject({ action: 'volume.backup', target: volume, detail: filename })
    await expectNoHelpers()
  })

  it('accepts each link once', async () => {
    const { url } = await h.api.volumes.prepareBackup.mutate({ name: volume })
    // HEAD is not routed, so it can neither use up the link nor read the archive
    const head = await fetch(`${h.panel.url}${url}`, { method: 'HEAD', headers: { cookie: h.cookie() } })
    expect(head.status).toBe(404)
    const first = await download(url)
    expect(first.status).toBe(200)
    await first.arrayBuffer()
    const again = await download(url)
    expect(again.status).toBe(404)
    expect(await again.json()).toEqual({ error: expect.stringMatching(/expired or was already used/) })
    expect((await download('/api/volumes/backup/made-up')).status).toBe(404)
    await expectNoHelpers()
  })

  it('expires links after a minute', async () => {
    const { url } = await h.api.volumes.prepareBackup.mutate({ name: volume })
    // the panel runs in this process, so moving the clock moves its clock too
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 61_000)
      expect((await download(url)).status).toBe(404)
    } finally {
      vi.useRealTimers()
    }
  })

  it('needs the session of the user who asked for the link', async () => {
    const { url } = await h.api.volumes.prepareBackup.mutate({ name: volume })
    const res = await download(url, {})
    expect(res.status).toBe(401)
    expect(res.headers.get('content-disposition')).toBeNull()
    // the attempt used the link up
    expect((await download(url)).status).toBe(404)
  })

  it("refuses volumes that are missing, not this Space station's, or the proxy's", async () => {
    const { docker } = h.panel.app.docker.get()
    const backup = (name: string) => h.api.volumes.prepareBackup.mutate({ name })
    await expect(backup(`${project}_missing`)).rejects.toThrow(/not found/)
    await expect(backup('../containers/json?all=1')).rejects.toThrow(/not found/)

    // labelled by another panel instance
    other = await bootPanel()
    const foreign = `${project}_foreign`
    await docker.createVolume({ Name: foreign, Labels: baseLabels(other.panel.app.instanceId, 'volume') })
    await expect(backup(foreign)).rejects.toThrow(/not created by Space station/)

    await docker.createVolume({
      Name: CADDY_DATA_VOLUME,
      Labels: { ...baseLabels(h.panel.app.instanceId, 'caddy'), [LABEL.volume]: CADDY_DATA_VOLUME },
    })
    await expect(backup(CADDY_DATA_VOLUME)).rejects.toThrow(/certificates and keys/)
  })

  it('answers a JSON error, not an attachment, when the volume is gone by the time of the download', async () => {
    const { docker } = h.panel.app.docker.get()
    const name = `${project}_gone`
    await docker.createVolume({
      Name: name,
      Labels: {
        ...baseLabels(h.panel.app.instanceId, 'volume'),
        [LABEL.project]: project,
        [LABEL.volume]: 'gone',
      },
    })
    const { url } = await h.api.volumes.prepareBackup.mutate({ name })
    await docker.getVolume(name).remove()
    const res = await download(url)
    expect(res.status).toBe(404)
    expect(res.headers.get('content-disposition')).toBeNull()
    expect(await res.json()).toEqual({ error: `Volume ${name} not found` })
  })

  it('clears out helpers that a panel which stopped mid-download left behind', async () => {
    const { docker } = h.panel.app.docker.get()
    const leftover = (labels: Record<string, string>) =>
      docker.createContainer({ Image: 'busybox:1.37', Cmd: ['true'], Labels: labels })
    const stale = await leftover({ ...baseLabels(h.panel.app.instanceId, 'probe'), [LABEL.volume]: volume })
    // a probe of another kind (a health check helper) is not the backup's to remove
    const probe = await leftover({
      ...baseLabels(h.panel.app.instanceId, 'probe'),
      [LABEL.serviceId]: serviceId,
    })
    // they count as stale once they are ten minutes old
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 11 * 60_000)
      const { url } = await h.api.volumes.prepareBackup.mutate({ name: volume })
      const res = await download(url)
      expect(res.status).toBe(200)
      await res.arrayBuffer()
    } finally {
      vi.useRealTimers()
    }
    await expect(stale.inspect()).rejects.toMatchObject({ statusCode: 404 })
    expect((await probe.inspect()).Id).toBe(probe.id)
    await probe.remove({ force: true })
    await expectNoHelpers()
  })

  it('stops reading and removes the helper when the client goes away', async () => {
    const { docker } = h.panel.app.docker.get()
    // 32 MiB that gzip cannot shrink, so the archive is still streaming when the client leaves
    const dd = await execCollect(docker, await serviceContainer(), [
      'dd',
      'if=/dev/urandom',
      'of=/data/random.bin',
      'bs=1048576',
      'count=32',
    ])
    expect(dd.code, dd.stderr).toBe(0)
    const { url } = await h.api.volumes.prepareBackup.mutate({ name: volume })
    const ac = new AbortController()
    const res = await download(url, { cookie: h.cookie() }, ac.signal)
    expect(res.status).toBe(200)
    const reader = res.body?.getReader()
    if (!reader) throw new Error('no body')
    expect((await reader.read()).done).toBe(false)
    // created for its archive, never started
    expect((await helpers()).map((c) => c.State)).toEqual(['created'])
    ac.abort()
    await expectNoHelpers()
  })

  it('leaves no helper container behind', async () => {
    expect(await helpers()).toEqual([])
  })
})
