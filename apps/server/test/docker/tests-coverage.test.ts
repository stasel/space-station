import { randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import type { Healthcheck, PortMapping } from '@space-station/shared'
import type Docker from 'dockerode'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connectDocker } from '#/docker/client.ts'
import { execCollect } from '#/docker/exec.ts'
import { inspectImage } from '#/engine/images.ts'
import { bootPanel, findFreePort, type Harness, waitForDeployment } from './harness.ts'

// A Postgres service published on a free loopback port accepts connections from the host, and another service of
// its project reaches it by its private name. Never host port 5432: a Postgres of the host may hold it.

const IMAGE = 'postgres:18-alpine'
const NOT_PULLED = `${IMAGE} is not pulled; \`docker pull ${IMAGE}\` includes this test`
// only where the image is already there: the test must not depend on a registry
const pulled =
  (await inspectImage(
    (
      await connectDocker(process.env.SPACE_STATION_DOCKER_HOST ?? process.env.DOCKER_HOST)
    ).docker,
    IMAGE,
  )) !== null

let h: Harness
const project = `pgcov${Math.floor(Math.random() * 1e6)}`
const password = randomBytes(12).toString('hex')
let projectId = ''
let hostPort = 0

/** Postgres's SSLRequest (length 8, code 80877103): a Postgres server answers one byte, S or N, before any login. */
function sslRequest(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.setTimeout(5000, () => socket.destroy(new Error('timed out')))
    socket.once('connect', () => socket.write(Buffer.from('0000000804d2162f', 'hex')))
    socket.once('data', (b) => {
      socket.destroy()
      resolve(b.toString('latin1'))
    })
    socket.once('error', reject)
    socket.once('close', () => reject(new Error('closed without an answer')))
  })
}

/**
 * A postgres:18-alpine service. Its data directory is a volume (a folder of the data dir, named per test since volumes
 * are the server's), so Docker makes no anonymous volume for the image's VOLUME (only what the panel labelled is
 * removed afterwards).
 */
async function postgres(
  name: string,
  opts: { volume: string; ports?: PortMapping[]; command?: string[]; healthcheck: Healthcheck },
): Promise<string> {
  const id = (
    await h.api.services.create.mutate({
      projectId,
      name,
      source: { type: 'image', image: IMAGE },
      ports: opts.ports ?? [],
      mounts: [{ type: 'volume', volume: opts.volume, target: '/var/lib/postgresql', readOnly: false }],
      variables: [{ key: 'POSTGRES_PASSWORD', value: password, secret: true }],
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
        command: opts.command ?? null,
        healthcheck: opts.healthcheck,
        stopTimeoutSeconds: 2,
        watchSeconds: 1,
      },
    },
  })
  return id
}

async function containerOf(serviceId: string): Promise<Docker.Container> {
  const name = (await h.api.services.get.query({ id: serviceId })).activeDeployment?.containerName
  if (!name) throw new Error('no active container')
  return h.panel.app.docker.get().docker.getContainer(name)
}

beforeAll(async () => {
  if (!pulled) return
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Postgres', slug: project })).id
  hostPort = await findFreePort()
})

afterAll(async () => {
  await h?.close()
})

describe('Postgres on a host port', () => {
  let db = ''
  let client = ''

  it('deploys on a free port of 127.0.0.1, beside a client in the same project', async (ctx) => {
    ctx.skip(!pulled, NOT_PULLED)
    expect(hostPort).not.toBe(5432)
    db = await postgres('db', {
      // volumes are server-wide: names of this test's own
      volume: `${project}-pgdata`,
      ports: [{ containerPort: 5432, protocol: 'tcp', hostPort, hostIp: '127.0.0.1' }],
      // healthy once the server takes TCP connections, not while initdb's runs on the socket only
      healthcheck: { type: 'command', command: ['pg_isready', '-h', '127.0.0.1', '-q'], intervalSeconds: 1 },
    })
    // pg_isready and psql from the same image, with no server of its own
    client = await postgres('client', {
      volume: `${project}-clientdata`,
      command: ['sleep', '86400'],
      healthcheck: { type: 'uptime', seconds: 1 },
    })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    for (const d of await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x, 180_000))))
      expect(d.status, d.error ?? '').toBe('active')

    const info = await (await containerOf(db)).inspect()
    expect(info.HostConfig.PortBindings).toEqual({
      '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: String(hostPort) }],
    })
  })

  it('accepts connections from the host on that port', async (ctx) => {
    ctx.skip(!pulled, NOT_PULLED)
    expect(await sslRequest(hostPort)).toMatch(/^[NS]$/)
  })

  it('is reachable from the other service by <service>.<project>.internal and by <service>', async (ctx) => {
    ctx.skip(!pulled, NOT_PULLED)
    const { docker } = h.panel.app.docker.get()
    const from = await containerOf(client)
    for (const host of [`db.${project}.internal`, 'db']) {
      const ready = await execCollect(docker, from, ['pg_isready', '-h', host, '-p', '5432', '-t', '10'])
      expect(ready.code, `${host}: ${ready.stdout}${ready.stderr}`).toBe(0)
      expect(ready.stdout).toContain('accepting connections')
    }
    // and takes a login with the password from its variables
    const login = await execCollect(
      docker,
      from,
      ['psql', '-h', `db.${project}.internal`, '-U', 'postgres', '-tAc', 'select 40 + 2'],
      { env: [`PGPASSWORD=${password}`] },
    )
    expect(login.code, login.stderr).toBe(0)
    expect(login.stdout.trim()).toBe('42')
  })
})
