import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SESSION_KEY_HEADER } from '@space-station/shared'
import { createTRPCClient, httpLink } from '@trpc/client'
import type Docker from 'dockerode'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Panel, startPanel } from '#/bootstrap.ts'
import type { Change } from '#/bus.ts'
import { PROBE_IMAGE, projectNamesNetwork } from '#/core/naming.ts'
import { type DeploymentRow, deploymentSpec, getDeployment, getService } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { removeLocalFolder } from '#/docker/folder-helper.ts'
import { baseLabels, instanceFilter, LABEL } from '#/docker/labels.ts'
import { newId } from '#/ids.ts'
import { fixedHostReader } from '#/metrics/host.ts'
import type { AppRouter } from '#/trpc/router.ts'
import { bootPanel, findFreePorts, type Harness, waitForDeployment } from './harness.ts'

const MB = 1024 * 1024
/** Stops at once on SIGTERM, so restarts and redeploys are quick. */
const POLITE = ['sh', '-c', 'trap "exit 0" TERM; while true; do sleep 1; done']

/**
 * A busybox service with a memory limit and a volume, deployed by applying the project's staged changes. Volumes are
 * server-wide, so each test names its own.
 */
async function deployService(h: Harness, projectId: string, name: string, volume: string) {
  const id = (
    await h.api.services.create.mutate({
      projectId,
      name,
      source: { type: 'image', image: PROBE_IMAGE },
      mounts: [{ type: 'volume', volume, target: '/data', readOnly: false }],
      variables: [{ key: 'TOKEN', value: 'drift-secret-value', secret: true }],
    })
  ).id
  const effective = (await h.api.services.get.query({ id })).effective
  if (!effective) throw new Error('no settings')
  await h.api.services.update.mutate({
    id,
    change: {
      section: 'deploy',
      value: {
        ...effective.deploy,
        command: POLITE,
        watchSeconds: 1,
        healthTimeoutSeconds: 60,
        stopTimeoutSeconds: 10,
        healthcheck: { type: 'uptime', seconds: 1 },
      },
    },
  })
  await h.api.services.update.mutate({
    id,
    change: { section: 'resources', value: { ...effective.resources, memoryMb: 64 } },
  })
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  const [d] = await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x)))
  expect(d?.status, d?.error ?? '').toBe('active')
  // the row is active a moment before the run lets go of the service (until then a drift check skips it)
  await Promise.all(deploymentIds.map((x) => h.panel.app.engine.whenDone(x)))
  return id
}

/** Applies the project's staged changes and waits until every deployment has finished and let go of its service. */
async function deployStaged(h: Harness, projectId: string): Promise<string[]> {
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  for (const d of await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x))))
    expect(d.status, d.error ?? '').toBe('active')
  await Promise.all(deploymentIds.map((x) => h.panel.app.engine.whenDone(x)))
  return deploymentIds
}

const activeContainer = (h: Harness, serviceId: string): string => {
  const app = h.panel.app
  return getDeployment(app, getService(app, serviceId)?.activeDeploymentId ?? '')?.container_id ?? ''
}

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

describe('drift detection', () => {
  let h: Harness
  const tag = Math.floor(Math.random() * 1e6)
  const project = `drift${tag}`
  let projectId = ''
  const bindDir = mkdtempSync(join(tmpdir(), 'panel-drift-bind-'))

  beforeAll(async () => {
    h = await bootPanel()
    projectId = (await h.api.projects.create.mutate({ name: 'Drift', slug: project })).id
  })
  afterAll(async () => {
    await h?.close()
    rmSync(bindDir, { recursive: true, force: true })
  })

  it('finds nothing to report in containers as Space station made them, whatever their settings', async () => {
    const shared = `driftnet${tag}`
    await h.api.networks.create.mutate({ slug: shared })
    const id = (
      await h.api.services.create.mutate({
        projectId,
        name: 'Rich',
        source: { type: 'image', image: PROBE_IMAGE },
        // a bind mount: Docker Desktop reports its host path under /host_mnt
        mounts: [
          { type: 'volume', volume: `${project}-rich`, target: '/data', readOnly: false },
          { type: 'bind', source: bindDir, target: '/conf', readOnly: true },
        ],
        variables: [{ key: 'PATH', value: '/custom/bin:/bin:/usr/bin', secret: false }],
      })
    ).id
    const effective = (await h.api.services.get.query({ id })).effective
    if (!effective) throw new Error('no settings')
    const deploy = { ...effective.deploy, command: POLITE, watchSeconds: 1, stopTimeoutSeconds: 5 }
    const resources = {
      ...effective.resources,
      cpus: 0.5,
      memoryMb: 64,
      memoryReservationMb: 32,
      allowSwap: true,
      pidsLimit: 100,
      ulimits: [{ name: 'nofile' as const, soft: 4096, hard: 4096 }],
      shmSizeMb: 16,
    }
    // two host ports for one container port: Docker keeps them in one list, which the drift check compares
    const { port, loopback } = await findFreePorts('port', 'loopback')
    await h.api.services.update.mutate({
      id,
      change: {
        section: 'deploy',
        value: {
          ...deploy,
          restartPolicy: 'on-failure',
          maxRetries: 3,
          healthcheck: { type: 'uptime', seconds: 1 },
        },
      },
    })
    await h.api.services.update.mutate({ id, change: { section: 'resources', value: resources } })
    await h.api.services.update.mutate({
      id,
      change: {
        section: 'ports',
        value: [
          { containerPort: 8080, protocol: 'tcp', hostPort: port, hostIp: '127.0.0.1' },
          { containerPort: 8080, protocol: 'tcp', hostPort: loopback, hostIp: '127.0.0.1' },
        ],
      },
    })
    await h.api.services.update.mutate({
      id,
      change: { section: 'networking', value: { mode: 'bridge', shared: [shared] } },
    })
    // and one on the host network
    const host = (
      await h.api.services.create.mutate({
        projectId,
        name: 'Host',
        source: { type: 'image', image: PROBE_IMAGE },
      })
    ).id
    await h.api.services.update.mutate({
      id: host,
      change: { section: 'deploy', value: { ...deploy, healthcheck: { type: 'uptime', seconds: 1 } } },
    })
    await h.api.services.update.mutate({
      id: host,
      change: { section: 'networking', value: { mode: 'host', shared: [] } },
    })
    await deployStaged(h, projectId)
    for (const x of [id, host])
      expect(await h.api.services.checkDrift.mutate({ id: x })).toEqual({ checked: true, drift: null })

    // a live update keeps the container of the deployment before
    await h.api.services.update.mutate({
      id,
      change: { section: 'resources', value: { ...resources, cpus: 1, memoryMb: 96 } },
    })
    const [live] = await deployStaged(h, projectId)
    expect(getDeployment(h.panel.app, live ?? '')?.strategy).toBe('live')
    expect(await h.api.services.checkDrift.mutate({ id })).toEqual({ checked: true, drift: null })

    // stopped, and started again, by the panel
    await h.api.services.stop.mutate({ id })
    expect(await h.api.services.checkDrift.mutate({ id })).toEqual({ checked: true, drift: null })
    await h.api.services.start.mutate({ id })
    expect(await h.api.services.checkDrift.mutate({ id })).toEqual({ checked: true, drift: null })
  })

  it('sees a container changed behind Space station, changes nothing itself, and a redeploy clears it', async () => {
    const id = await deployService(h, projectId, 'Api', `${project}-data`)
    // a container as its deployment made it: Docker's own additions (the image's variables, the endpoint details)
    // are no drift
    expect(await h.api.services.checkDrift.mutate({ id })).toEqual({ checked: true, drift: null })

    const changes: Change[] = []
    const off = h.panel.app.bus.onChange((c) => changes.push(c))
    const { docker } = h.panel.app.docker.get()
    const cid = activeContainer(h, id)
    const names = projectNamesNetwork(project)
    // `docker update --memory 128m --memory-swap 128m` and `docker network disconnect <project>_names`
    await docker.getContainer(cid).update({ Memory: 128 * MB, MemorySwap: 128 * MB })
    await docker.getNetwork(names).disconnect({ Container: cid })

    await h.panel.app.engine.drift.checkAll()
    off()
    const messages = [
      'Memory limit is 128 MB; the deployment says 64 MB',
      `Not on ${names}, so its private names may also lead to a starting container`,
    ]
    const detail = await h.api.services.get.query({ id })
    expect(detail.drift?.items.map((i) => i.message)).toEqual(messages)
    expect(JSON.stringify(detail.drift)).not.toContain('drift-secret-value')
    const card = (await h.api.projects.get.query({ slug: project })).services.find((s) => s.id === id)
    expect(card?.drift?.items.map((i) => i.field)).toEqual(['resources', 'networks'])
    expect(changes).toContainEqual({ kind: 'service', projectId, serviceId: id })

    // the check changed nothing: the container is still as changed by hand
    const info: Docker.ContainerInspectInfo = await docker.getContainer(cid).inspect()
    expect(info.HostConfig.Memory).toBe(128 * MB)
    expect(Object.keys(info.NetworkSettings.Networks)).not.toContain(names)
    expect(info.State.Running).toBe(true)

    // Redeploy to fix: a new container from the service's settings
    const { deploymentId } = await h.api.services.redeploy.mutate({ id })
    const again = await waitForDeployment(h, deploymentId)
    expect(again.status, again.error ?? '').toBe('active')
    await h.panel.app.engine.whenDone(deploymentId)
    expect(activeContainer(h, id)).not.toBe(cid)
    expect((await h.api.services.get.query({ id })).drift).toBeNull()
    expect(await h.api.services.checkDrift.mutate({ id })).toEqual({ checked: true, drift: null })
  })
})

describe('a Space station restart in the middle of a deploy', () => {
  it('listens before the interrupted deployment is recovered, and an action waits for the recovery', async () => {
    const first = await bootPanel()
    const app = first.panel.app
    const { cfg, instanceId } = app
    const project = `recover${Math.floor(Math.random() * 1e6)}`
    let firstOpen = true
    let second: Panel | null = null
    try {
      const projectId = (await first.api.projects.create.mutate({ name: 'Recover', slug: project })).id
      const id = await deployService(first, projectId, 'Api', `${project}-data`)
      const { docker } = app.docker.get()

      // as if the panel stopped while deployment #2 ran: its container runs, and ignores SIGTERM (PID 1 without a
      // handler), so stopping it takes the deployment's whole stop timeout
      const stopTimeout = 12
      const active = getDeployment(app, getService(app, id)?.activeDeploymentId ?? '') as DeploymentRow
      const spec = deploymentSpec(app, active)
      const interrupted = newId()
      const c2 = await docker.createContainer({
        name: `${project}-api-2`,
        Image: PROBE_IMAGE,
        Cmd: ['sleep', '3600'],
        Labels: {
          ...baseLabels(instanceId, 'service'),
          [LABEL.project]: project,
          [LABEL.service]: 'api',
          [LABEL.serviceId]: id,
          [LABEL.deployment]: interrupted,
          [LABEL.seq]: '2',
        },
        HostConfig: { NetworkMode: 'none' },
      })
      await c2.start()
      app.db.run(
        `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, image_ref, image_id, container_id,
           container_name, created_at, started_at)
         VALUES (:id, :s, 2, 'deploying', 'redeploy', :spec, :env, :ref, :img, :cid, :name, :t, :t)`,
        {
          id: interrupted,
          s: id,
          spec: storeSpec(app.box, { ...spec, deploy: { ...spec.deploy, stopTimeoutSeconds: stopTimeout } }),
          env: app.box.seal('{}'),
          ref: active.image_ref,
          img: active.image_id,
          cid: c2.id,
          name: `${project}-api-2`,
          t: Date.now(),
        },
      )
      app.db.run('UPDATE services SET next_seq = 3 WHERE id = :id', { id })
      // stopped without removing anything: the next panel starts on the same database and Docker objects
      await first.panel.close()
      firstOpen = false

      const t0 = Date.now()
      second = await startPanel(cfg, {
        retryDocker: false,
        daemonCleanup: false,
        autoCleanup: false,
        updateSchedule: false,
        hostReader: fixedHostReader(),
      })
      const panel = second
      // well before the interrupted container's stop timeout is over
      expect(Date.now() - t0).toBeLessThan((stopTimeout - 4) * 1000)
      let cookie = first.cookie()
      const api = createTRPCClient<AppRouter>({
        links: [
          httpLink({
            url: `${panel.url}/api/trpc`,
            headers: () => ({ origin: panel.url, cookie, [SESSION_KEY_HEADER]: first.key() }),
            fetch: async (url, init) => {
              const res = await fetch(url, init as RequestInit)
              const set = res.headers.getSetCookie()
              if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ')
              return res
            },
          }),
        ],
      })
      expect((await api.services.get.query({ id })).status).toBe('recovering')
      const row = () => getDeployment(panel.app, interrupted)
      expect(row()?.status).toBe('deploying')

      // asked for while the recovery runs: it waits for it
      await api.services.restart.mutate({ id })
      expect(Date.now() - t0).toBeGreaterThan((stopTimeout - 2) * 1000)
      expect(row()).toMatchObject({ status: 'failed', error: 'Interrupted by a Space station restart' })
      expect((await c2.inspect()).State.Running).toBe(false)
      expect((await api.services.get.query({ id })).status).toBe('online')
    } finally {
      if (firstOpen) await first.close()
      else {
        // the closed panel's Docker client still works
        await removeInstance(app.docker.get().docker, instanceId)
        await second?.close()
        // with the volumes' folders
        await removeLocalFolder(app.docker.get().docker, instanceId, cfg.dataDir)
      }
    }
  })
})
