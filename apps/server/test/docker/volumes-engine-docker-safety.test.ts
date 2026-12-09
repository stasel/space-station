import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PROBE_IMAGE, volumeName } from '#/core/naming.ts'
import { listAudit } from '#/db/audit.ts'
import { execCollect } from '#/docker/exec.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

let h: Harness
/** A second install on the same host: it owns the "foreign" volume, and removes it when it closes. */
let other: Harness
let projectId = ''
const project = `itest${Math.floor(Math.random() * 1e6)}`

beforeAll(async () => {
  h = await bootPanel()
  other = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Volumes', slug: project })).id
})

afterAll(async () => {
  await h?.close()
  await other?.close()
})

/** A busybox service with one volume at /data, deployed by applying the project's staged changes. */
async function deployService(name: string, volume: string, script: string) {
  const id = (
    await h.api.services.create.mutate({
      projectId,
      name,
      source: { type: 'image', image: PROBE_IMAGE },
      mounts: [{ type: 'volume', volume, target: '/data', readOnly: false }],
    })
  ).id
  const svc = await h.api.services.get.query({ id })
  const deploy = svc.effective?.deploy
  if (!deploy) throw new Error('no deploy settings')
  await h.api.services.update.mutate({
    id,
    change: {
      section: 'deploy',
      value: {
        ...deploy,
        watchSeconds: 2,
        healthTimeoutSeconds: 60,
        stopTimeoutSeconds: 10,
        command: ['sh', '-c', script],
        healthcheck: { type: 'uptime', seconds: 1 },
      },
    },
  })
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  const [d] = await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x)))
  return { id, d }
}

describe('a same-named volume Space station did not create', () => {
  it('is never mounted, and is kept when the service is deleted with its volumes', async () => {
    const { docker } = h.panel.app.docker.get()
    // volume names are unique per test: volumes are server-wide, and the tests share one Docker prefix
    const volume = `${project}-shared`
    const name = volumeName(volume)
    // named the way this panel names volumes, by another install with the same prefix
    await docker.createVolume({
      Name: name,
      Labels: { ...baseLabels(other.panel.app.instanceId, 'volume'), [LABEL.volume]: volume },
    })

    const { id, d } = await deployService('Squatter', volume, 'sleep 3600')
    expect(d?.status).toBe('failed')
    expect(d?.error ?? '').toMatch(/already exists and was not created by this Space station/)
    expect(await docker.listContainers({ all: true, filters: { volume: [name] } })).toHaveLength(0)

    await h.api.services.stageDelete.mutate({ id, confirm: 'squatter', withVolumes: true })
    const { deleteErrors } = await h.api.changes.deploy.mutate({ projectId })
    expect(deleteErrors).toEqual([])
    expect((await docker.getVolume(name).inspect()).Labels?.[LABEL.instance]).toBe(other.panel.app.instanceId)
    const entry = listAudit(h.panel.app.db, 20).find((a) => a.action === 'service.delete')
    expect(entry?.detail).toBe(`with volumes; kept ${volume} (not created by Space station)`)
    // nor is a folder made for it
    expect(existsSync(join(h.panel.app.cfg.dataDir, 'volumes', volume))).toBe(false)
  })
})

describe('deleting a service', () => {
  it('stops its container gracefully, so a kept volume sees a clean shutdown', async () => {
    // each container clears the marker when it starts, so only the delete's stop can leave one behind
    const volume = `${project}-graceful`
    const { id, d } = await deployService(
      'Graceful',
      volume,
      'rm -f /data/shutdown; trap "echo clean > /data/shutdown; exit 0" TERM; while true; do sleep 1; done',
    )
    expect(d?.status, d?.error ?? '').toBe('active')
    // the running container of the service itself uses the volume: a redeploy is not refused for it
    const again = await waitForDeployment(h, (await h.api.services.redeploy.mutate({ id })).deploymentId)
    expect(again.status, again.error ?? '').toBe('active')

    await h.api.services.stageDelete.mutate({ id, confirm: 'graceful', withVolumes: false })
    const { deleteErrors } = await h.api.changes.deploy.mutate({ projectId })
    expect(deleteErrors).toEqual([])

    // the kept volume's folder holds what the container wrote as it stopped
    expect(readFileSync(join(h.panel.app.cfg.dataDir, 'volumes', volume, 'shutdown'), 'utf8').trim()).toBe(
      'clean',
    )
    // and so does the Docker volume: read through a helper labelled with this test panel's instance
    const { docker } = h.panel.app.docker.get()
    const probe = await docker.createContainer({
      Image: PROBE_IMAGE,
      Cmd: ['sleep', '60'],
      Labels: baseLabels(h.panel.app.instanceId, 'probe'),
      HostConfig: { Mounts: [{ Type: 'volume', Source: volumeName(volume), Target: '/data' }] },
    })
    await probe.start()
    const r = await execCollect(docker, probe, ['cat', '/data/shutdown'])
    await probe.remove({ force: true })
    expect(r.stdout.trim()).toBe('clean')
  })
})
