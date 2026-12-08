import type Docker from 'dockerode'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import { tailContainerLogs } from '#/docker/logs.ts'
import { ensureImage } from '#/engine/images.ts'
import { bootPanel, findFreePorts, type Harness, waitForDeployment } from './harness.ts'

let h: Harness
let docker: Docker
let projectId = ''
const project = `itest${Math.floor(Math.random() * 1e6)}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  const caddy = await findFreePorts('http', 'https')
  h = await bootPanel({
    SPACE_STATION_CADDY_HTTP_PORT: String(caddy.http),
    SPACE_STATION_CADDY_HTTPS_PORT: String(caddy.https),
  })
  docker = h.panel.app.docker.get().docker
  await ensureImage(docker, PROBE_IMAGE)
  projectId = (await h.api.projects.create.mutate({ name: 'Short crash loops', slug: project })).id
})

afterAll(async () => {
  // removes every container of this throwaway instance
  await h?.close()
})

// Runs under 10 s make Docker wait 100 ms, 200, 400, 800 … before the next start: from the third crash on, the die
// and the start reach the panel in inspects of their own
describe('a service whose container crashes 2 s after each start', () => {
  it('stays crashing during the runs, not only while Docker waits to restart it', async () => {
    const id = (
      await h.api.services.create.mutate({
        projectId,
        name: 'Short loop',
        source: { type: 'image', image: PROBE_IMAGE },
      })
    ).id
    const current = (await h.api.services.get.query({ id })).effective
    if (!current) throw new Error('no settings')
    await h.api.services.update.mutate({
      id,
      change: {
        section: 'deploy',
        value: {
          ...current.deploy,
          restartPolicy: 'unless-stopped',
          stopTimeoutSeconds: 1,
          command: ['sh', '-c', 'sleep 2; exit 1'],
          healthcheck: { type: 'uptime', seconds: 1 },
          healthTimeoutSeconds: 30,
          watchSeconds: 0,
        },
      },
    })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    const [d] = await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x)))
    expect(d?.status, d?.error ?? '').toBe('active')

    const [c] = await docker.listContainers({ all: true, filters: { label: [`${LABEL.serviceId}=${id}`] } })
    if (!c) throw new Error('no container')
    const seen: string[] = []
    // past the fifth start, which follows an 800 ms wait
    const until = Date.now() + 25_000
    while (Date.now() < until) {
      const { status } = await h.api.services.get.query({ id })
      if (seen.at(-1) !== status) seen.push(status)
      const info = await docker.getContainer(c.Id).inspect()
      if (
        info.RestartCount >= 4 &&
        info.State.Running &&
        Date.now() - Date.parse(info.State.StartedAt) > 1000
      )
        break
      await sleep(100)
    }
    expect((await docker.getContainer(c.Id).inspect()).RestartCount).toBeGreaterThanOrEqual(4)
    expect(seen.slice(seen.indexOf('crashing'))).not.toContain('online')
    expect(seen.at(-1)).toBe('crashing')
  })
})

describe('the log of a container whose last output has no line end', () => {
  for (const tty of [false, true])
    it(`keeps each run's last output apart from the next run's first line (${tty ? 'TTY' : 'multiplexed'})`, async () => {
      const c = await docker.createContainer({
        Image: PROBE_IMAGE,
        Cmd: ['sh', '-c', "echo first line; printf 'no newline at exit'; exit 3"],
        Tty: tty,
        Labels: baseLabels(h.panel.app.instanceId, 'probe'),
        NetworkDisabled: true,
        HostConfig: {
          NetworkMode: 'none',
          LogConfig: { Type: 'local', Config: {} },
          RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 1 },
        },
      })
      await c.start()
      // the restart policy's one retry, then it stays exited
      const until = Date.now() + 30_000
      for (;;) {
        const info = await c.inspect()
        if (info.RestartCount === 1 && info.State.Status === 'exited') break
        if (Date.now() > until)
          throw new Error(`still ${info.State.Status} after ${info.RestartCount} restarts`)
        await sleep(100)
      }
      const lines = await tailContainerLogs(docker, c.id, 100)
      expect(lines.map((l) => l.m)).toEqual([
        'first line',
        'no newline at exit',
        'first line',
        'no newline at exit',
      ])
      // each line has its own run's time
      expect(lines[2]?.t).toBeGreaterThan(lines[1]?.t ?? Number.POSITIVE_INFINITY)
    })
})
