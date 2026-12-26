import type Docker from 'dockerode'
import { describe, expect, it } from 'vitest'
import { type Panel, startPanel } from '#/bootstrap.ts'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { type DeploymentRow, deploymentSpec, getDeployment, getService } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { removeLocalFolder } from '#/docker/folder-helper.ts'
import { instanceFilter } from '#/docker/labels.ts'
import { readDeploymentLog } from '#/engine/logger.ts'
import { newId } from '#/ids.ts'
import { fixedHostReader } from '#/metrics/host.ts'
import { bootPanel, waitForDeployment } from './harness.ts'

/** Removes what a test panel of `instanceId` created (as Harness.close does). */
async function removeInstance(docker: Docker, instanceId: string): Promise<void> {
  const filters = instanceFilter(instanceId)
  for (const c of await docker.listContainers({ all: true, filters }))
    await docker
      .getContainer(c.Id)
      .remove({ force: true })
      .catch(() => {})
  for (const v of (await docker.listVolumes({ filters })).Volumes ?? [])
    await docker
      .getVolume(v.Name)
      .remove()
      .catch(() => {})
  for (const n of await docker.listNetworks({ filters }))
    await docker
      .getNetwork(n.Id)
      .remove()
      .catch(() => {})
}

describe('a Space station restart while a recreate stops the previous container', () => {
  it('waits for the stop Docker still carries out, then starts the container again with its own policy', async () => {
    const first = await bootPanel()
    const app = first.panel.app
    const { cfg, instanceId } = app
    const { docker } = app.docker.get()
    const project = `stopwin${Math.floor(Math.random() * 1e6)}`
    let firstOpen = true
    let second: Panel | null = null
    try {
      const projectId = (await first.api.projects.create.mutate({ name: 'Stop window', slug: project })).id
      // a volume, so a redeploy recreates; `sleep` as PID 1 ignores SIGTERM, so a stop takes the whole timeout
      const stopTimeout = 8
      const id = (
        await first.api.services.create.mutate({
          projectId,
          name: 'Api',
          source: { type: 'image', image: PROBE_IMAGE },
          // volumes are server-wide: a name of this test's own
          mounts: [{ type: 'volume', volume: `${project}-data`, target: '/data', readOnly: false }],
        })
      ).id
      const effective = (await first.api.services.get.query({ id })).effective
      if (!effective) throw new Error('no settings')
      await first.api.services.update.mutate({
        id,
        change: {
          section: 'deploy',
          value: {
            ...effective.deploy,
            command: ['sleep', '3600'],
            watchSeconds: 1,
            healthTimeoutSeconds: 60,
            stopTimeoutSeconds: stopTimeout,
            healthcheck: { type: 'uptime', seconds: 1 },
          },
        },
      })
      const { deploymentIds } = await first.api.changes.deploy.mutate({ projectId })
      for (const d of await Promise.all(deploymentIds.map((x) => waitForDeployment(first, x))))
        expect(d.status, d.error ?? '').toBe('active')
      await Promise.all(deploymentIds.map((x) => app.engine.whenDone(x)))

      const active = getDeployment(app, getService(app, id)?.activeDeploymentId ?? '') as DeploymentRow
      const c = docker.getContainer(active.container_id ?? '')
      const startedAt = (await c.inspect()).State.StartedAt

      // as a redeploy's stop-previous step does, cut short by the panel going away: policy no, then a stop whose
      // request is dropped. Docker carries the stop out regardless, and reports the container running meanwhile.
      const interrupted = newId()
      app.db.run(
        `INSERT INTO deployments (id, service_id, seq, status, trigger, strategy, spec, env, image_ref, image_id,
           created_at, started_at)
         VALUES (:id, :s, 2, 'deploying', 'redeploy', 'recreate', :spec, :env, :ref, :img, :t, :t)`,
        {
          id: interrupted,
          s: id,
          spec: storeSpec(app.box, deploymentSpec(app, active)),
          env: app.box.seal('{}'),
          ref: active.image_ref,
          img: active.image_id,
          t: Date.now(),
        },
      )
      app.db.run(
        `INSERT INTO deployment_steps (deployment_id, step, status, started_at)
         VALUES (:d, 'stop-previous', 'running', :t)`,
        { d: interrupted, t: Date.now() },
      )
      app.db.run('UPDATE services SET next_seq = 3 WHERE id = :id', { id })
      await c.update({ RestartPolicy: { Name: 'no' } })
      const dropped = new AbortController()
      const stopping = c.stop({ t: stopTimeout, abortSignal: dropped.signal }).catch(() => {})
      await new Promise((r) => setTimeout(r, 1000))
      dropped.abort()
      await stopping
      // stopped without removing anything: the next panel starts on the same database and Docker objects
      await first.panel.close()
      firstOpen = false
      expect((await c.inspect()).State.Running).toBe(true)

      second = await startPanel(cfg, {
        retryDocker: false,
        daemonCleanup: false,
        autoCleanup: false,
        updateSchedule: false,
        hostReader: fixedHostReader(),
      })
      const panel = second
      const until = Date.now() + (stopTimeout + 30) * 1000
      while (getDeployment(panel.app, interrupted)?.status !== 'failed' || panel.app.engine.busy(id)) {
        if (Date.now() > until) throw new Error('the recovery did not finish in time')
        await new Promise((r) => setTimeout(r, 250))
      }
      const info = await c.inspect()
      // it did stop (Docker finished the stop), and was started again, with the deployment's restart policy
      expect(info.State.Running).toBe(true)
      expect(info.State.StartedAt).not.toBe(startedAt)
      expect(info.HostConfig.RestartPolicy?.Name).toBe(effective.deploy.restartPolicy)
      expect(readDeploymentLog(panel.app, interrupted).map((l) => l.m)).toContain(
        `Restarted the previous deployment #${active.seq}`,
      )
      expect(getService(panel.app, id)?.activeDeploymentId).toBe(active.id)
    } finally {
      if (firstOpen) await first.close()
      else {
        // the closed panel's Docker client still works
        await removeInstance(docker, instanceId)
        await second?.close()
        // with the volumes' folders
        await removeLocalFolder(docker, instanceId, cfg.dataDir)
      }
    }
  })
})
