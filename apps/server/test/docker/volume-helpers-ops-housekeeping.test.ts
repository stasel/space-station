import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Panel, startPanel } from '#/bootstrap.ts'
import { PROBE_IMAGE, volumeName } from '#/core/naming.ts'
import { removeLocalFolder } from '#/docker/folder-helper.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import { ensureImage } from '#/engine/images.ts'
import { ensureVolume } from '#/engine/infra.ts'
import { fixedHostReader } from '#/metrics/host.ts'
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

/**
 * A volume of a panel (`<project>-<what>`: unique, volumes are server-wide), its folder and its Docker volume, with
 * the download helper that a panel which stopped mid-download left behind: created, never started, labelled with the
 * volume's name and binding its folder, as openVolumeBackup makes them. Returns its name, its Docker name and the
 * helper.
 */
async function leftBehind(what: string, app = h.panel.app) {
  const { docker } = app.docker.get()
  const volume = `${project}-${what}`
  const name = volumeName(volume)
  await ensureVolume(app, volume)
  const helper = await docker.createContainer({
    Image: PROBE_IMAGE,
    Cmd: ['true'],
    Labels: { ...baseLabels(app.instanceId, 'probe'), [LABEL.volume]: volume },
    NetworkDisabled: true,
    HostConfig: {
      NetworkMode: 'none',
      Mounts: [
        {
          Type: 'bind',
          Source: join(realpathSync(app.cfg.dataDir), 'volumes', volume),
          Target: '/volume',
          ReadOnly: true,
        },
      ],
    },
  })
  return { volume, name, helper }
}

describe('download helpers left behind by a restart', () => {
  it('are removed before their volume is deleted', async () => {
    const { docker } = h.panel.app.docker.get()
    const { volume, name, helper } = await leftBehind('pinned')
    const { helper: other } = await leftBehind('other')

    await h.api.volumes.delete.mutate({ volume, confirm: volume })
    await expect(helper.inspect()).rejects.toMatchObject({ statusCode: 404 })
    await expect(docker.getVolume(name).inspect()).rejects.toMatchObject({ statusCode: 404 })
    expect(existsSync(join(h.panel.app.cfg.dataDir, 'volumes', volume))).toBe(false)
    // only that volume's helper
    expect((await other.inspect()).Id).toBe(other.id)
  })

  it('are removed when Space station starts', async () => {
    // a panel of this test's own: it is closed, as only one can run on a data folder
    const first = await bootPanel()
    const { app } = first.panel
    const { docker } = app.docker.get()
    const { name, helper } = await leftBehind('restart', app)
    // a probe of another kind (a health check helper) is not the sweep's to remove
    const probe = await docker.createContainer({
      Image: PROBE_IMAGE,
      Cmd: ['true'],
      Labels: { ...baseLabels(app.instanceId, 'probe'), [LABEL.serviceId]: 'some-service' },
    })

    let firstOpen = true
    let restarted: Panel | null = null
    try {
      await first.panel.close()
      firstOpen = false
      // the same data dir and instance id: the new process has no download running yet
      restarted = await startPanel(app.cfg, {
        retryDocker: false,
        daemonCleanup: false,
        autoCleanup: false,
        updateSchedule: false,
        hostReader: fixedHostReader(),
      })
      await expect(helper.inspect()).rejects.toMatchObject({ statusCode: 404 })
      expect((await probe.inspect()).Id).toBe(probe.id)
    } finally {
      if (firstOpen) await first.close()
      else {
        // the closed panel's Docker client still works
        await helper.remove({ force: true }).catch(() => {})
        await probe.remove({ force: true }).catch(() => {})
        await docker
          .getVolume(name)
          .remove()
          .catch(() => {})
        await restarted?.close()
        await removeLocalFolder(docker, app.instanceId, app.cfg.dataDir)
      }
    }
  })
})
