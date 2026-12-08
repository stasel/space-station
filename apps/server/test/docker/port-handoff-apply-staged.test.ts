import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootPanel, findFreePorts, type Harness, waitForDeployment } from './harness.ts'

// A host port that moves from one service to another in one apply, against the real Docker: the service that takes
// it starts only once the service that gives it up has stopped its old container, even when that takes seconds.

let h: Harness
const suffix = Math.floor(Math.random() * 1e6)

/** busybox's sleep as PID 1 ignores SIGTERM: each stop of its container takes the whole stop timeout. */
const slowStop = {
  command: ['sleep', '3600'],
  entrypoint: null,
  user: '',
  workingDir: '',
  restartPolicy: 'unless-stopped' as const,
  maxRetries: 0,
  stopTimeoutSeconds: 6,
  stopSignal: '',
  init: false,
  healthcheck: { type: 'uptime' as const, seconds: 1 },
  healthTimeoutSeconds: 30,
  watchSeconds: 1,
}

const published = (hostPort: number) => [
  {
    containerPort: 80,
    protocol: 'tcp' as const,
    name: 'http',
    proxy: [],
    host: { hostPort, hostIp: '127.0.0.1' },
  },
]

async function create(projectId: string, name: string, hostPort: number): Promise<string> {
  const { id } = await h.api.services.create.mutate({
    projectId,
    name,
    source: { type: 'image', image: 'busybox:latest' },
    ports: published(hostPort),
  })
  await h.api.services.update.mutate({ id, change: { section: 'deploy', value: slowStop } })
  return id
}

async function deploy(projectId: string) {
  const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
  return Promise.all(deploymentIds.map((id) => waitForDeployment(h, id)))
}

beforeAll(async () => {
  const caddy = await findFreePorts('http', 'https')
  h = await bootPanel({
    SPACE_STATION_CADDY_HTTP_PORT: String(caddy.http),
    SPACE_STATION_CADDY_HTTPS_PORT: String(caddy.https),
  })
})

afterAll(async () => {
  await h?.close()
})

describe('a host port that moves between two services of one apply', () => {
  it('goes to the service that takes it once the one that gives it up has stopped its container', async () => {
    // the port that moves, and the one pg-old moves to
    const { port, next } = await findFreePorts('port', 'next')
    const projectId = (await h.api.projects.create.mutate({ name: 'Handoff', slug: `ho${suffix}` })).id
    const old = await create(projectId, 'pg-old', port)
    expect((await deploy(projectId)).map((d) => [d.status, d.error])).toEqual([['active', null]])

    await h.api.services.update.mutate({ id: old, change: { section: 'ports', value: published(next) } })
    await create(projectId, 'pg-new', port)
    const review = await h.api.changes.summary.query({ projectId })
    expect(review.items.flatMap((i) => i.errors)).toEqual([])
    const done = await deploy(projectId)
    expect(done.map((d) => [d.serviceSlug, d.status, d.error])).toEqual([
      ['pg-old', 'active', null],
      ['pg-new', 'active', null],
    ])
    // pg-new started after pg-old's new container: the port was free by then
    const [first, second] = done
    expect(second?.startedAt ?? 0).toBeGreaterThanOrEqual(first?.finishedAt ?? Number.POSITIVE_INFINITY)
  }, 120_000)
})
