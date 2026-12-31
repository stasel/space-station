import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downReason, type Mount, type ServiceSpec } from '@space-station/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { baseLabels } from '#/docker/labels.ts'
import { tailContainerLogs } from '#/docker/logs.ts'
import { bootPanel, findFreePorts, type Harness, waitForDeployment } from './harness.ts'

let h: Harness
let projectId = ''
const project = `itest${Math.floor(Math.random() * 1e6)}`

beforeAll(async () => {
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Crash loops', slug: project })).id
})

afterAll(async () => {
  await h?.close()
})

/** A busybox service with these deploy settings (limits, ports, mounts), deployed; returns its id and the deployment. */
async function deployBusybox(
  name: string,
  deploy: Partial<ServiceSpec['deploy']>,
  resources: Partial<ServiceSpec['resources']> = {},
  ports: ServiceSpec['ports'] = [],
  mounts: Mount[] = [],
) {
  const id = (
    await h.api.services.create.mutate({
      projectId,
      name,
      source: { type: 'image', image: 'busybox:1.37' },
      ports,
      mounts,
    })
  ).id
  const svc = await h.api.services.get.query({ id })
  const current = svc.effective
  if (!current) throw new Error('no settings')
  await h.api.services.update.mutate({
    id,
    change: {
      section: 'deploy',
      value: { ...current.deploy, restartPolicy: 'unless-stopped', stopTimeoutSeconds: 1, ...deploy },
    },
  })
  if (Object.keys(resources).length)
    await h.api.services.update.mutate({
      id,
      change: { section: 'resources', value: { ...current.resources, ...resources } },
    })
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  const [d] = await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x)))
  return { id, deployment: d }
}

/** Polls the service's status (as the UI gets it) until it is `want`; returns every status seen. */
async function waitForStatus(id: string, want: string, timeoutMs: number) {
  const seen: string[] = []
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const { status } = await h.api.services.get.query({ id })
    if (seen.at(-1) !== status) seen.push(status)
    if (status === want) break
    await new Promise((r) => setTimeout(r, 250))
  }
  return seen
}

// Docker restarts a container that ran 10 s or more after only 100 ms: die and start reach the panel together
describe('a service that crashes after 11 s and is restarted by its restart policy', () => {
  it('shows as crashing, not online', async () => {
    const { id, deployment } = await deployBusybox('Loop', {
      command: ['sh', '-c', 'sleep 11; exit 1'],
      healthcheck: { type: 'uptime', seconds: 1 },
      healthTimeoutSeconds: 30,
      watchSeconds: 2,
    })
    expect(deployment?.status, deployment?.error ?? '').toBe('active')
    const seen = await waitForStatus(id, 'crashing', 60_000)
    expect(seen).toEqual(['online', 'crashing'])
  })

  it('shows as out of memory when the kernel killed it', async () => {
    const { id, deployment } = await deployBusybox(
      'Leak',
      {
        // after 11 s, sort holds a 100 MB line in a 32 MB container
        command: ['sh', '-c', 'sleep 11; head -c 100m /dev/zero | sort; exit 1'],
        healthcheck: { type: 'uptime', seconds: 1 },
        healthTimeoutSeconds: 30,
        watchSeconds: 2,
      },
      { memoryMb: 32 },
    )
    expect(deployment?.status, deployment?.error ?? '').toBe('active')
    const seen = await waitForStatus(id, 'oom', 60_000)
    expect(seen).toEqual(['online', 'oom'])
  })
})

// what the banner on the service's General tab says, from Docker itself (engine/why-down.ts)
describe('why a service is down', () => {
  it('is known once it runs again: the exit code, and the last line of the run that crashed', async () => {
    const { id, deployment } = await deployBusybox('Again', {
      // the first run ends in the middle of a line, and the next one, 100 ms later, prints more than the log is asked for
      command: [
        'sh',
        '-c',
        'if [ -e /again ]; then seq 1 100; exec sleep 1d; fi; touch /again; sleep 11; printf "no database"; exit 7',
      ],
      healthcheck: { type: 'uptime', seconds: 1 },
      healthTimeoutSeconds: 30,
      watchSeconds: 2,
    })
    expect(deployment?.status, deployment?.error ?? '').toBe('active')
    expect(await waitForStatus(id, 'crashing', 60_000)).toEqual(['online', 'crashing'])
    const { status, container } = await h.api.services.get.query({ id })
    // Docker says 0 by now
    expect(container).toMatchObject({ state: 'running', exitCode: null, lastExitCode: 7 })
    expect(downReason(status as 'crashing', container)).toBe(
      'Its container crashed with exit code 7, and Docker restarted it.',
    )
    // the new run has printed all of it
    const { docker } = h.panel.app.docker.get()
    const newest = async () => (await tailContainerLogs(docker, container?.id ?? '', 1))[0]?.m
    await expect.poll(newest, { timeout: 10_000 }).toBe('100')
    expect(await h.api.services.whyDown.query({ id })).toEqual({
      error: null,
      lines: ['no database'],
      check: null,
      restartPolicy: { name: 'unless-stopped', maximum: 0 },
      memoryBytes: 0,
    })
  })

  it('has the lines of one run in a loop of short ones, the same while it waits and once the next one runs', async () => {
    const { id, deployment } = await deployBusybox('Numbered', {
      // the first run is long enough to be deployed; the others print 0.3 s in, so that no line of the next one is
      // there yet when the log is read right after the container was found waiting
      command: [
        'sh',
        '-c',
        'n=$(($(cat /n 2>/dev/null || echo 0) + 1)); echo $n > /n; [ $n = 1 ] && sleep 4 || sleep 0.3; echo "run $n"; echo "no database, $n"; exit 1',
      ],
      healthcheck: { type: 'uptime', seconds: 1 },
      watchSeconds: 0,
    })
    expect(deployment?.status, deployment?.error ?? '').toBe('active')
    expect(await waitForStatus(id, 'crashing', 30_000)).toEqual(['online', 'crashing'])
    const states = new Set<string | undefined>()
    const runs: number[] = []
    const until = Date.now() + 12_000
    while (Date.now() < until) {
      const lines = (await h.api.services.whyDown.query({ id }))?.lines
      const run = Number(lines?.[0]?.match(/^run (\d+)$/)?.[1])
      expect(lines).toEqual([`run ${run}`, `no database, ${run}`])
      runs.push(run)
      // by the inspect just taken
      states.add((await h.api.services.get.query({ id })).container?.state)
      await new Promise((r) => setTimeout(r, 40))
    }
    expect([...states].sort()).toEqual(['restarting', 'running'])
    expect(runs).toEqual(runs.toSorted((a, b) => a - b))
    expect(new Set(runs).size).toBeGreaterThan(2)
  })

  it('has no lines of the run before a Stop when the next one crashes without a word', async () => {
    const { id, deployment } = await deployBusybox('Silent', {
      command: [
        'sh',
        '-c',
        'if [ -e /again ]; then sleep 1; exit 139; fi; touch /again; trap "echo queue saved, bye; exit 0" TERM; echo ready; while :; do sleep 0.1; done',
      ],
      restartPolicy: 'no',
      healthcheck: { type: 'uptime', seconds: 1 },
      watchSeconds: 0,
      stopTimeoutSeconds: 5,
    })
    expect(deployment?.status, deployment?.error ?? '').toBe('active')
    await h.api.services.stop.mutate({ id })
    await h.api.services.start.mutate({ id })
    await waitForStatus(id, 'crashed', 20_000)
    const { status, container } = await h.api.services.get.query({ id })
    expect(downReason(status as 'crashed', container)).toBe(
      'Its container stopped with exit code 139 (it crashed with a segmentation fault).',
    )
    // they are in the log, which has every run
    const { docker } = h.panel.app.docker.get()
    const log = (await tailContainerLogs(docker, container?.id ?? '', 10)).map((l) => l.m)
    expect(log).toEqual(['ready', 'queue saved, bye'])
    expect((await h.api.services.whyDown.query({ id }))?.lines).toEqual([])
  })

  it("is Docker's error when it refuses the start: no exit code, and no lines of the run before", async () => {
    const { port } = await findFreePorts('port')
    const { id, deployment } = await deployBusybox(
      'Refused',
      {
        command: ['sh', '-c', 'echo a line of the run before; exec sleep 1d'],
        healthcheck: { type: 'uptime', seconds: 1 },
        watchSeconds: 0,
      },
      {},
      [{ containerPort: 80, protocol: 'tcp', hostPort: port, hostIp: '127.0.0.1' }],
    )
    expect(deployment?.status, deployment?.error ?? '').toBe('active')
    await h.api.services.stop.mutate({ id })
    // the port is taken meanwhile, by a container of this test's own instance (removed with the rest of it)
    const { docker } = h.panel.app.docker.get()
    const holder = await docker.createContainer({
      Image: 'busybox:1.37',
      Cmd: ['sleep', '1d'],
      Labels: baseLabels(h.panel.app.instanceId, 'probe'),
      HostConfig: { PortBindings: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }] } },
    })
    await holder.start()
    await expect(h.api.services.start.mutate({ id })).rejects.toThrow('port is already allocated')

    // Docker sends no event for it: this is what Start read again
    const refused = await h.api.services.get.query({ id })
    expect(refused).toMatchObject({ desiredState: 'running', container: { startFailed: true } })
    expect(downReason(refused.status as 'crashed', refused.container)).toBe(
      'Docker could not start its container.',
    )
    expect(await h.api.services.whyDown.query({ id })).toMatchObject({
      error: expect.stringMatching(/port is already allocated$/),
      lines: null,
      check: null,
    })

    // the port is free again: a start that works leaves nothing of it
    await holder.remove({ force: true })
    await h.api.services.start.mutate({ id })
    const { status, container } = await h.api.services.get.query({ id })
    expect(status).toBe('online')
    expect(container).toMatchObject({ startFailed: false, lastExitCode: null })
  })
})

// Docker looks up the host folders before it tries to start, and leaves no word of what it answers on the container
describe('a start that Docker refuses for a host folder it cannot look up', () => {
  it('is told as refused, with that answer, until a start works', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'panel-folder-')))
    try {
      const source = join(dir, 'nas', 'films')
      mkdirSync(source, { recursive: true })
      const { id, deployment } = await deployBusybox(
        'Folder',
        { command: ['sleep', '1d'], healthcheck: { type: 'uptime', seconds: 1 }, watchSeconds: 0 },
        {},
        [],
        [{ type: 'bind', source, target: '/films', readOnly: true }],
      )
      expect(deployment?.status, deployment?.error ?? '').toBe('active')
      await h.api.services.stop.mutate({ id })
      // no folder can be there now, as with a network mount that is dead: Docker cannot make a missing one either
      rmSync(join(dir, 'nas'), { recursive: true })
      writeFileSync(join(dir, 'nas'), 'a file')
      await expect(h.api.services.start.mutate({ id })).rejects.toThrow('not a directory')

      const refused = await h.api.services.get.query({ id })
      const info = await h.panel.app.docker
        .get()
        .docker.getContainer(refused.container?.id ?? '')
        .inspect()
      expect(info.State.Error).toBe('')
      expect(refused).toMatchObject({ status: 'crashed', container: { startFailed: true } })
      expect(downReason('crashed', refused.container)).toBe('Docker could not start its container.')
      expect(await h.api.services.whyDown.query({ id })).toMatchObject({
        error: expect.stringMatching(/^invalid mount config for type "bind": .*not a directory$/),
        lines: null,
      })

      rmSync(join(dir, 'nas'))
      mkdirSync(source, { recursive: true })
      await h.api.services.start.mutate({ id })
      expect(await h.api.services.get.query({ id })).toMatchObject({
        status: 'online',
        container: { startFailed: false },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the health gate on a container that exits right after each start', () => {
  it('does not count the restart backoff as uptime', async () => {
    // Docker's backoff doubles to 12.8 s by the 8th crash, about 20 s in; the old gate counted it as uptime and passed
    const { deployment } = await deployBusybox('Flap', {
      command: ['sh', '-c', 'sleep 0.5; exit 1'],
      healthcheck: { type: 'uptime', seconds: 8 },
      healthTimeoutSeconds: 30,
      watchSeconds: 0,
    })
    expect(deployment?.status).toBe('failed')
    expect(deployment?.error).toMatch(
      /Not healthy after 30s \(The container exited with code 1; Docker is restarting it\)/,
    )
  })
})
