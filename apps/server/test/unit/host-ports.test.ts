import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type PortMapping, type ServiceSpec } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { getProject, getService, saveDraft, saveSpec } from '#/core/records.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { ApplyError, applyStaged, stagedSummary } from '#/engine/apply.ts'
import { Engine } from '#/engine/engine.ts'
import { SecretBox } from '#/security/secretbox.ts'

// The host-port check of stagedSummary / applyStaged against a throwaway database. Docker is a stub that only lists
// containers (or fails to): nothing here touches a real daemon.

const quiet = {
  info() {},
  warn() {},
  debug() {},
  trace() {},
  fatal() {},
  error() {},
  child() {
    return quiet
  },
}

const INSTANCE = 'unittest'

let dir: string
let app: App
let clock: number
let ids: number

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('missing')
  return v
}
const nextId = (prefix: string) => `${prefix}_${String(++ids).padStart(10, '0')}`
const spec = (over: Partial<ServiceSpec> = {}): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'nginx:alpine' }),
  ...over,
})
/** A bridge service publishing these host ports (on the server LAN IP). */
const publishing = (...hostPorts: number[]): ServiceSpec =>
  spec({ ports: hostPorts.map((hostPort, i) => port(80 + i, { hostPort, hostIp: '' })) })
/** A host-network service whose app listens on these ports. */
const hostNetwork = (...ports: PortMapping[]): ServiceSpec =>
  spec({ networking: { mode: 'host', shared: [] }, ports })
/** A port mapping, by default of the container port to the same port on the LAN IP (as host network mode needs). */
const port = (
  containerPort: number,
  host: { hostPort: number; hostIp: string } | null = null,
  protocol: 'tcp' | 'udp' = 'tcp',
): PortMapping => ({
  containerPort,
  protocol,
  hostPort: host?.hostPort ?? containerPort,
  hostIp: host?.hostIp ?? '',
})

interface FakeContainer {
  Id: string
  Names: string[]
  Labels: Record<string, string>
  Ports: { IP?: string; PrivatePort: number; PublicPort?: number; Type: string }[]
}
let containers: FakeContainer[] | Error

function setDocker() {
  app.docker.conn = {
    docker: {
      async listContainers() {
        if (containers instanceof Error) throw containers
        return containers
      },
    },
  } as never
}

/** A running container of this panel instance for a service, publishing the given host ports. */
function running(serviceId: string, slug: string, ...hostPorts: number[]): FakeContainer {
  return {
    Id: `${serviceId}-container`.padEnd(64, '0'),
    Names: [`/panel-${slug}-1`],
    Labels: {
      'space-station.managed': 'true',
      'space-station.instance': INSTANCE,
      'space-station.role': 'service',
      'space-station.service': slug,
      'space-station.service-id': serviceId,
    },
    Ports: hostPorts.map((p) => ({ IP: '0.0.0.0', PrivatePort: 80, PublicPort: p, Type: 'tcp' })),
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'panel-host-ports-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  app = {
    cfg: { caddyHttpPort: 80, caddyHttpsPort: 443, port: 3000 },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus: { change() {}, deploymentDone() {} },
    settings: new Settings(db),
    docker: new DockerHolder(),
    instanceId: INSTANCE,
  } as unknown as App
  // no container state cached: the strategy prediction finds no running container
  app.engine = new Engine(app, { get: () => null } as never)
  clock = 1_000
  ids = 0
  containers = []
})

afterEach(() => {
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
})

function addProject(slug: string): string {
  const id = nextId('prj')
  app.db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, :t, :t)`,
    { id, slug, t: ++clock },
  )
  return id
}

/** A staged (never applied) service. */
function addStaged(projectId: string, slug: string, s: ServiceSpec): string {
  const id = nextId('svc')
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, created_at, updated_at) VALUES (:id, :p, :slug, :slug, :t, :t)`,
    { id, p: projectId, slug, t: ++clock },
  )
  saveDraft(app, id, s)
  return id
}

/** An applied service (no deployment rows: the host-port check reads specs and containers only). */
function addApplied(projectId: string, slug: string, s: ServiceSpec): string {
  const id = addStaged(projectId, slug, s)
  saveSpec(app, id, s)
  return id
}

const stageDelete = (serviceId: string) =>
  app.db.run('UPDATE services SET pending_delete = 1 WHERE id = :id', { id: serviceId })

async function itemOf(projectId: string, serviceId: string) {
  const summary = await stagedSummary(app, must(getProject(app, projectId)))
  return must(summary.items.find((i) => i.serviceId === serviceId))
}
const errorsOf = async (projectId: string, serviceId: string) => (await itemOf(projectId, serviceId)).errors

/** Applying the project is refused with these problems, and the service keeps its spec and draft. */
async function expectRefused(projectId: string, serviceId: string, problem: RegExp) {
  const before = must(getService(app, serviceId))
  const err = await applyStaged(app, projectId, 'admin').catch((e: unknown) => e)
  expect(err).toBeInstanceOf(ApplyError)
  expect((err as ApplyError).problems.join('\n')).toMatch(problem)
  const after = must(getService(app, serviceId))
  expect(after.spec).toEqual(before.spec)
  expect(after.draft).toEqual(before.draft)
}

describe('ports held by services of other projects that are not applied yet', () => {
  it("counts the applied spec's port while a staged edit in the other project moves it away", async () => {
    const b = addProject('b')
    const x = addApplied(b, 'x', publishing(8080))
    saveDraft(app, x, publishing(9090))
    const a = addProject('a')
    const y = addApplied(a, 'y', publishing(7000))
    saveDraft(app, y, publishing(8080))
    expect(await errorsOf(a, y)).toEqual(['Host port 8080/tcp is already used by service x'])
    await expectRefused(a, y, /^y: Host port 8080\/tcp is already used by service x$/)
    expect(must(getService(app, y)).spec?.ports[0]?.hostPort).toBe(7000)
  })

  it('also counts the port the staged edit moves to', async () => {
    const b = addProject('b')
    const x = addApplied(b, 'x', publishing(8080))
    saveDraft(app, x, publishing(9090))
    const a = addProject('a')
    const y = addStaged(a, 'y', publishing(9090))
    expect(await errorsOf(a, y)).toEqual(['Host port 9090/tcp is already used by service x (staged)'])
  })

  it('counts the port of a service whose delete is staged in another project', async () => {
    const b = addProject('b')
    const x = addApplied(b, 'x', publishing(8080))
    stageDelete(x)
    const a = addProject('a')
    const y = addApplied(a, 'y', publishing(7000))
    saveDraft(app, y, publishing(8080))
    expect(await errorsOf(a, y)).toEqual(['Host port 8080/tcp is already used by service x'])
    await expectRefused(a, y, /already used by service x/)
  })

  it('frees the port of a service deleted by the same apply (its delete runs before the deploys)', async () => {
    const a = addProject('a')
    const x = addApplied(a, 'x', publishing(8080))
    stageDelete(x)
    const y = addStaged(a, 'y', publishing(8080))
    containers = [running(x, 'x', 8080)]
    setDocker()
    expect(await errorsOf(a, y)).toEqual([])
  })
})

describe('running containers of this Space station', () => {
  it('counts a container that still holds a port its spec no longer has (a failed deploy of a new spec)', async () => {
    const b = addProject('b')
    const x = addApplied(b, 'x', publishing(9090))
    containers = [running(x, 'x', 8080)]
    setDocker()
    const a = addProject('a')
    const y = addStaged(a, 'y', publishing(8080))
    expect(await errorsOf(a, y)).toEqual(['Host port 8080/tcp is already used by service x'])
  })

  it("counts a container started by hand from an image built for the service: it isn't the service's", async () => {
    // Docker copies the image's labels onto it: role image, with the service's id
    const byHand = (serviceId: string): FakeContainer => {
      const c = running(serviceId, 'x', 8080)
      return { ...c, Names: ['/my-test'], Labels: { ...c.Labels, 'space-station.role': 'image' } }
    }
    const a = addProject('a')
    const x = addApplied(a, 'x', spec())
    saveDraft(app, x, publishing(8080))
    containers = [byHand(x)]
    setDocker()
    expect(await errorsOf(a, x)).toEqual(['Host port 8080/tcp is already used by container my-test'])
    await expectRefused(a, x, /already used by container my-test/)

    // nor does the delete of the service free its port
    saveDraft(app, x, null)
    stageDelete(x)
    const y = addStaged(a, 'y', publishing(8080))
    expect(await errorsOf(a, y)).toEqual(['Host port 8080/tcp is already used by container my-test'])
  })

  it("skips the containers of the services being applied: they're replaced", async () => {
    const a = addProject('a')
    const y = addApplied(a, 'y', publishing(8080))
    saveDraft(app, y, publishing(8080, 8081))
    containers = [running(y, 'y', 8080)]
    setDocker()
    expect(await errorsOf(a, y)).toEqual([])
  })

  it("names containers Space station doesn't manage, and another panel instance's, by container name", async () => {
    const a = addProject('a')
    const y = addStaged(a, 'y', publishing(8080, 8081))
    const other = running('svc_9999999999', 'z', 8081)
    other.Labels['space-station.instance'] = 'another-instance'
    other.Names = ['/other-panel-z']
    containers = [
      {
        Id: 'f'.repeat(64),
        Names: ['/plex'],
        Labels: {},
        Ports: [{ PrivatePort: 32400, PublicPort: 8080, Type: 'tcp' }],
      },
      other,
    ]
    setDocker()
    expect(await errorsOf(a, y)).toEqual([
      'Host port 8080/tcp is already used by container plex',
      'Host port 8081/tcp is already used by container other-panel-z',
    ])
  })
})

describe('host-network services', () => {
  it("treat their port rows as ports opened on every interface: Caddy's and Space station's are taken", async () => {
    const a = addProject('a')
    const y = addStaged(
      a,
      'y',
      hostNetwork(port(80), port(443), port(443, null, 'udp'), port(3000), port(8000)),
    )
    expect(await errorsOf(a, y)).toEqual([
      'Port 80/tcp (host network) is already used by the managed Caddy (HTTP)',
      'Port 443/tcp (host network) is already used by the managed Caddy (HTTPS)',
      'Port 443/udp (host network) is already used by the managed Caddy (HTTP/3)',
      'Port 3000/tcp (host network) is already used by Space station',
    ])
  })

  it('clash with a published port of another service, in both directions', async () => {
    const a = addProject('a')
    addApplied(a, 'ha', hostNetwork(port(8123)))
    const y = addStaged(a, 'y', publishing(8123))
    expect(await errorsOf(a, y)).toEqual(['Host port 8123/tcp is already used by service ha (host network)'])

    const b = addProject('b')
    addApplied(b, 'web', spec({ ports: [port(80, { hostPort: 8200, hostIp: '127.0.0.1' })] }))
    const z = addStaged(b, 'z', hostNetwork(port(8200)))
    expect(await errorsOf(b, z)).toEqual(['Port 8200/tcp (host network) is already used by service web'])
  })

  it('clash with each other within one apply, and only on the same protocol', async () => {
    const a = addProject('a')
    addStaged(a, 'dns', hostNetwork(port(53, null, 'udp')))
    const second = addStaged(a, 'dns2', hostNetwork(port(53, null, 'udp')))
    const tcp = addStaged(a, 'tcp', hostNetwork(port(53)))
    expect(await errorsOf(a, second)).toEqual([
      'Port 53/udp (host network) is already used by service dns (host network)',
    ])
    expect(await errorsOf(a, tcp)).toEqual([])
  })
})

describe('when Docker does not answer', () => {
  it('the summary warns that running containers were not checked; the spec checks still run', async () => {
    containers = new Error('connect ENOENT /var/run/docker.sock')
    setDocker()
    const a = addProject('a')
    const y = addStaged(a, 'y', publishing(8080, 3000))
    const plain = addStaged(a, 'plain', spec())
    const item = await itemOf(a, y)
    expect(item.errors).toEqual(['Host port 3000/tcp is already used by Space station'])
    expect(item.warnings).toContainEqual({
      level: 'warning',
      path: 'ports',
      message:
        'Could not check the host ports against the running containers: connect ENOENT /var/run/docker.sock',
    })
    // a service without host ports has nothing to check
    expect((await itemOf(a, plain)).warnings.filter((w) => w.path === 'ports')).toEqual([])
  })

  it('an apply is refused before anything is promoted', async () => {
    containers = new Error('connect ENOENT /var/run/docker.sock')
    setDocker()
    const a = addProject('a')
    const y = addApplied(a, 'y', publishing(7000))
    saveDraft(app, y, publishing(8080))
    await expectRefused(
      a,
      y,
      /^y: Could not check the host ports against the running containers: connect ENOENT \/var\/run\/docker\.sock$/,
    )
  })
})

describe('a host port that moves between two services of one apply', () => {
  /** The engine records what it is asked to deploy; each deployment finishes when the test says. */
  function stubEngine() {
    const enqueued: { serviceId: string; after?: Promise<unknown> }[] = []
    const done = new Map<string, PromiseWithResolvers<void>>()
    app.engine.enqueue = (serviceId, opts) => {
      enqueued.push({ serviceId, after: opts.after })
      done.set(`dep_${serviceId}`, Promise.withResolvers<void>())
      return `dep_${serviceId}`
    }
    app.engine.whenDone = (id) => done.get(id)?.promise ?? Promise.resolve()
    const finish = (serviceId: string) => done.get(`dep_${serviceId}`)?.resolve()
    return { enqueued, finish }
  }
  const settled = async (p: Promise<unknown> | undefined) => {
    let resolved = false
    void p?.then(() => {
      resolved = true
    })
    await new Promise((r) => setTimeout(r, 20))
    return resolved
  }

  it('is no clash: the service that takes it deploys once the one that gives it up has', async () => {
    const a = addProject('a')
    const oldPg = addApplied(a, 'pg-old', publishing(5432))
    saveDraft(app, oldPg, publishing(15432))
    const newPg = addStaged(a, 'pg-new', publishing(5432))
    containers = [running(oldPg, 'pg-old', 5432)]
    setDocker()
    expect(await errorsOf(a, oldPg)).toEqual([])
    expect(await errorsOf(a, newPg)).toEqual([])

    const { enqueued, finish } = stubEngine()
    await applyStaged(app, a, 'admin')
    expect(enqueued.map((e) => e.serviceId)).toEqual([oldPg, newPg])
    expect(enqueued[0]?.after).toBeUndefined()
    const after = enqueued[1]?.after
    expect(await settled(after)).toBe(false)
    finish(oldPg)
    expect(await settled(after)).toBe(true)
  })

  it('waits for the port of the applied spec too, when no container of it runs', async () => {
    const a = addProject('a')
    const x = addApplied(a, 'x', publishing(8080))
    saveDraft(app, x, spec())
    const y = addStaged(a, 'y', publishing(8080))
    setDocker()
    const { enqueued } = stubEngine()
    await applyStaged(app, a, 'admin')
    expect(enqueued.map((e) => [e.serviceId, e.after !== undefined])).toEqual([
      [x, false],
      [y, true],
    ])
  })

  it('is refused when two services swap their ports: that cannot be ordered', async () => {
    const a = addProject('a')
    const x = addApplied(a, 'x', publishing(8080))
    const y = addApplied(a, 'y', publishing(8081))
    saveDraft(app, x, publishing(8081))
    saveDraft(app, y, publishing(8080))
    containers = [running(x, 'x', 8080), running(y, 'y', 8081)]
    setDocker()
    expect(await errorsOf(a, x)).toEqual([
      'Host port 8081/tcp moves here from y while y takes a host port of this service: move it in a separate apply',
    ])
    expect(await errorsOf(a, y)).toEqual([
      'Host port 8080/tcp moves here from x while x takes a host port of this service: move it in a separate apply',
    ])
    await expectRefused(a, x, /^x: Host port 8081\/tcp moves here from y/m)
  })

  it('keeps the order when a reference cycle elsewhere in the apply cannot be ordered', async () => {
    const a = addProject('a')
    // taker comes first and takes the port giver gives up; giver waits for p, and p and q wait for each other
    const taker = addApplied(a, 'taker', publishing(9000))
    saveDraft(app, taker, publishing(8080))
    const p = addStaged(a, 'p', {
      ...spec(),
      variables: { Q: { value: '${{q.SPACE_STATION_PRIVATE_DOMAIN}}', secret: false, buildArg: false } },
    })
    const q = addStaged(a, 'q', {
      ...spec(),
      variables: { P: { value: '${{p.SPACE_STATION_PRIVATE_DOMAIN}}', secret: false, buildArg: false } },
    })
    const giver = addApplied(a, 'giver', publishing(8080))
    saveDraft(app, giver, {
      ...publishing(9090),
      variables: { P: { value: '${{p.SPACE_STATION_PRIVATE_DOMAIN}}', secret: false, buildArg: false } },
    })
    containers = [running(giver, 'giver', 8080), running(taker, 'taker', 9000)]
    setDocker()
    expect(await errorsOf(a, taker)).toEqual([])
    expect(await errorsOf(a, giver)).toEqual([])

    const { enqueued, finish } = stubEngine()
    await applyStaged(app, a, 'admin')
    expect(enqueued.map((e) => e.serviceId)).toEqual([p, q, giver, taker])
    const after = enqueued[3]?.after
    expect(await settled(after)).toBe(false)
    finish(giver)
    expect(await settled(after)).toBe(true)
  })

  it('is refused when the service giving it up waits for the one taking it (a variable reference)', async () => {
    const a = addProject('a')
    const x = addApplied(a, 'x', publishing(8080))
    saveDraft(app, x, {
      ...publishing(9090),
      variables: { Y_HOST: { value: '${{y.SPACE_STATION_PRIVATE_DOMAIN}}', secret: false, buildArg: false } },
    })
    const y = addStaged(a, 'y', publishing(8080))
    setDocker()
    expect(await errorsOf(a, x)).toEqual([])
    expect(await errorsOf(a, y)).toEqual([
      "Host port 8080/tcp moves here from x while x waits for this service's deploy (a variable reference or Depends on): move it in a separate apply",
    ])
  })
})
