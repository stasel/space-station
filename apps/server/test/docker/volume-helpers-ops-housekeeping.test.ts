import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startPanel } from '#/bootstrap.ts'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import { ensureImage } from '#/engine/images.ts'
import { bootPanel, type Harness } from './harness.ts'

let h: Harness
const project = `itest${Math.floor(Math.random() * 1e6)}`

beforeAll(async () => {
  h = await bootPanel()
  await ensureImage(h.panel.app.docker.get().docker, PROBE_IMAGE)
})

afterAll(async () => {
  await h?.close()
})

/** A volume of this panel, pinned by the download helper that a panel which stopped mid-download left behind. */
async function pinnedVolume(name: string) {
  const { docker } = h.panel.app.docker.get()
  const id = h.panel.app.instanceId
  await docker.createVolume({
    Name: name,
    Labels: {
      ...baseLabels(id, 'volume'),
      [LABEL.project]: project,
      [LABEL.volume]: name.slice(project.length + 1),
    },
  })
  const helper = await docker.createContainer({
    Image: PROBE_IMAGE,
    Cmd: ['true'],
    Labels: { ...baseLabels(id, 'probe'), [LABEL.volume]: name },
    NetworkDisabled: true,
    HostConfig: {
      NetworkMode: 'none',
      Mounts: [{ Type: 'volume', Source: name, Target: '/volume', ReadOnly: true }],
    },
  })
  // created, never started, and still Docker refuses to remove the volume
  await expect(docker.getVolume(name).remove()).rejects.toThrow(/in use/)
  return helper
}

describe('download helpers left behind by a restart', () => {
  it('are removed before their volume is deleted', async () => {
    const { docker } = h.panel.app.docker.get()
    const name = `${project}_pinned`
    const helper = await pinnedVolume(name)
    const other = await pinnedVolume(`${project}_other`)

    await h.api.volumes.delete.mutate({ name, confirm: name })
    await expect(helper.inspect()).rejects.toMatchObject({ statusCode: 404 })
    await expect(docker.getVolume(name).inspect()).rejects.toMatchObject({ statusCode: 404 })
    // only that volume's helper
    expect((await other.inspect()).Id).toBe(other.id)
  })

  it('are removed when Space station starts', async () => {
    const { docker } = h.panel.app.docker.get()
    const name = `${project}_restart`
    const helper = await pinnedVolume(name)
    // a probe of another kind (a health check helper) is not the sweep's to remove
    const probe = await docker.createContainer({
      Image: PROBE_IMAGE,
      Cmd: ['true'],
      Labels: { ...baseLabels(h.panel.app.instanceId, 'probe'), [LABEL.serviceId]: 'some-service' },
    })

    // the same data dir and instance id, as after a restart: the new process has no download running yet
    const restarted = await startPanel(h.panel.app.cfg, { retryDocker: false })
    try {
      await expect(helper.inspect()).rejects.toMatchObject({ statusCode: 404 })
      expect((await probe.inspect()).Id).toBe(probe.id)
    } finally {
      await restarted.close()
    }
    await docker.getVolume(name).remove()
    await probe.remove({ force: true })
  })
})
