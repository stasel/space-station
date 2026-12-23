import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type ServiceSpec } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { getProject, getService, listServices, saveDraft, saveSpec } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { ApplyError, applyStaged, derivedRedeploys, stagedSummary } from '#/engine/apply.ts'
import { Engine } from '#/engine/engine.ts'
import { SecretBox } from '#/security/secretbox.ts'

// The cross-service checks of stagedSummary / applyStaged that apply-summary.test.ts and host-ports.test.ts leave
// out: a hostname another project still serves, a deployment that cannot be read, and host ports by address and
// protocol. A throwaway database; Docker is a stub that only lists containers.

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
const DOMAIN = 'dom_0000000001'
const LAN_IP = '192.168.1.10'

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
/** HTTP addresses on these subdomains of example.com, to port 80. */
const web = (...subdomains: string[]): ServiceSpec =>
  spec({
    routes: subdomains.map((subdomain) => ({
      domainId: DOMAIN,
      subdomain,
      containerPort: 80,
      bufferRequests: false,
      http3: true,
    })),
  })
/** One port published on the host: `hostIp` '' is the server LAN IP (every interface while none is set). */
const published = (hostPort: number, hostIp: string, protocol: 'tcp' | 'udp' = 'tcp'): ServiceSpec =>
  spec({ ports: [{ containerPort: 53, protocol, hostPort, hostIp }] })

interface FakeContainer {
  Id: string
  Names: string[]
  Labels: Record<string, string>
  Ports: { IP?: string; PrivatePort: number; PublicPort?: number; Type: string }[]
}
let containers: FakeContainer[]

/** A container the panel doesn't manage, publishing one port. */
function foreign(name: string, ip: string, publicPort: number, type: 'tcp' | 'udp' = 'tcp'): FakeContainer {
  return {
    Id: name.padEnd(64, '0'),
    Names: [`/${name}`],
    Labels: {},
    Ports: [{ IP: ip, PrivatePort: publicPort, PublicPort: publicPort, Type: type }],
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'panel-tests-coverage-'))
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
  app.docker.conn = {
    docker: {
      async listContainers() {
        return containers
      },
    },
  } as never
  db.run(
    `INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES (:id, 'example.com', 'internal', 1, 1)`,
    { id: DOMAIN },
  )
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

/** An applied service whose active deployment runs `running` (its applied spec unless a later deploy failed). */
function addDeployed(projectId: string, slug: string, s: ServiceSpec, running: ServiceSpec = s): string {
  const id = addStaged(projectId, slug, running)
  saveSpec(app, id, running)
  const dep = nextId('dep')
  app.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, container_name, created_at)
     VALUES (:id, :s, 1, 'active', 'apply', :spec, :env, :c, :t)`,
    {
      id: dep,
      s: id,
      spec: storeSpec(app.box, running),
      env: app.box.seal('{}'),
      c: `panel-${slug}-1`,
      t: ++clock,
    },
  )
  app.db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: dep, s: id })
  // a deploy of a newer spec that failed: the spec moved on, the active deployment did not
  if (s !== running) saveSpec(app, id, s)
  return id
}

const stageDelete = (serviceId: string) =>
  app.db.run('UPDATE services SET pending_delete = 1 WHERE id = :id', { id: serviceId })

async function errorsOf(projectId: string, serviceId: string): Promise<string[]> {
  const summary = await stagedSummary(app, must(getProject(app, projectId)))
  return summary.items.find((i) => i.serviceId === serviceId)?.errors ?? []
}

describe('a hostname that a service of another project still serves', () => {
  it('stays taken while that service is staged for deletion, and the apply is refused', async () => {
    const blog = addProject('blog')
    const old = addDeployed(blog, 'web', web('shop'))
    stageDelete(old)
    const shop = addProject('shop')
    const site = addStaged(shop, 'site', web('shop'))
    expect(await errorsOf(shop, site)).toEqual(['shop.example.com is already used by blog/web'])
    const err = await applyStaged(app, shop, 'admin').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApplyError)
    expect((err as ApplyError).problems).toEqual(['site: shop.example.com is already used by blog/web'])
    expect(must(getService(app, site)).spec).toBeNull()
  })

  it('stays taken while a staged edit there (not deployed) drops it', async () => {
    const blog = addProject('blog')
    const old = addDeployed(blog, 'web', web('shop'))
    saveDraft(app, old, web('blog'))
    const shop = addProject('shop')
    const site = addStaged(shop, 'site', web('shop'))
    expect(await errorsOf(shop, site)).toEqual(['shop.example.com is already used by blog/web'])
  })

  it('stays taken while the running deployment serves it after a deploy without it failed', async () => {
    const blog = addProject('blog')
    addDeployed(blog, 'web', web('blog'), web('shop', 'blog'))
    const shop = addProject('shop')
    const site = addStaged(shop, 'site', web('shop'))
    expect(await errorsOf(shop, site)).toEqual([
      'shop.example.com is already used by blog/web, whose running deployment still serves it',
    ])
  })

  it('is taken by a staged claim there too, which says it is staged', async () => {
    const blog = addProject('blog')
    addStaged(blog, 'web', web('shop'))
    const shop = addProject('shop')
    const site = addStaged(shop, 'site', web('shop'))
    expect(await errorsOf(shop, site)).toEqual(['shop.example.com is already used by blog/web (staged)'])
  })

  it('is free once a service of the same project that is deleted by this apply held it', async () => {
    const shop = addProject('shop')
    const old = addDeployed(shop, 'old', web('shop'))
    stageDelete(old)
    const site = addStaged(shop, 'site', web('shop'))
    expect(await errorsOf(shop, site)).toEqual([])
  })

  it('moves within one apply: one service drops it while another takes it', async () => {
    const shop = addProject('shop')
    const a = addDeployed(shop, 'a', web('shop'))
    saveDraft(app, a, web())
    const b = addStaged(shop, 'b', web('shop'))
    expect(await errorsOf(shop, a)).toEqual([])
    expect(await errorsOf(shop, b)).toEqual([])
  })
})

describe('a running deployment that cannot be read', () => {
  it('does not stop the review and the apply of another project', async () => {
    const blog = addProject('blog')
    const pg = addDeployed(blog, 'pg', web('blog'))
    app.db.run(`UPDATE deployments SET spec = '{"source":42}' WHERE service_id = :s`, { s: pg })
    const shop = addProject('shop')
    const site = addStaged(shop, 'site', web('shop'))
    const other = addStaged(shop, 'other', web('blog'))
    expect(await errorsOf(shop, site)).toEqual([])
    // its applied settings still claim their hostnames
    expect(await errorsOf(shop, other)).toEqual(['blog.example.com is already used by blog/pg'])
    saveDraft(app, other, spec())
    app.engine.enqueue = (serviceId) => `dep-${serviceId}`
    app.engine.whenDone = async () => {}
    expect((await applyStaged(app, shop, 'admin')).deploymentIds).toEqual([`dep-${site}`, `dep-${other}`])
  })

  it('does not stop the review of its own project, nor what counts the redeploys (the projects list)', async () => {
    const shop = addProject('shop')
    const a = addDeployed(shop, 'a', spec())
    addDeployed(shop, 'b', spec())
    app.db.run("UPDATE deployments SET env = 'not sealed'")
    saveDraft(app, a, web('a'))
    const summary = await stagedSummary(app, must(getProject(app, shop)))
    expect(summary.items.map((i) => [i.kind, i.slug, i.errors])).toEqual([['update', 'a', []]])
    const project = must(getProject(app, shop))
    expect(derivedRedeploys(app, project, listServices(app, shop))).toEqual(new Map())
  })
})

describe('host ports by address', () => {
  it('a specific address clashes with the same port on every interface, both ways', async () => {
    const a = addProject('a')
    containers = [foreign('plex', '0.0.0.0', 8080), foreign('dns', '::', 8081)]
    const loopback = addStaged(a, 'loopback', published(8080, '127.0.0.1'))
    const v6 = addStaged(a, 'v6', published(8081, '127.0.0.1'))
    expect(await errorsOf(a, loopback)).toEqual(['Host port 8080/tcp is already used by container plex'])
    expect(await errorsOf(a, v6)).toEqual(['Host port 8081/tcp is already used by container dns'])

    const b = addProject('b')
    addDeployed(b, 'local', published(9090, '127.0.0.1'))
    const everywhere = addStaged(a, 'everywhere', published(9090, '0.0.0.0'))
    expect(await errorsOf(a, everywhere)).toEqual(['Host port 9090/tcp is already used by service local'])
  })

  it('two different addresses share a port', async () => {
    const a = addProject('a')
    containers = [foreign('plex', '127.0.0.1', 8080)]
    const lan = addStaged(a, 'lan', published(8080, LAN_IP))
    expect(await errorsOf(a, lan)).toEqual([])
  })

  it('no address means the server LAN IP, or every interface while none is set', async () => {
    const a = addProject('a')
    containers = [foreign('plex', '127.0.0.1', 8080)]
    const y = addStaged(a, 'y', published(8080, ''))
    expect(await errorsOf(a, y)).toEqual(['Host port 8080/tcp is already used by container plex'])
    app.settings.set('serverLanIp', LAN_IP)
    expect(await errorsOf(a, y)).toEqual([])
    containers = [foreign('plex', LAN_IP, 8080)]
    expect(await errorsOf(a, y)).toEqual(['Host port 8080/tcp is already used by container plex'])
  })

  it('one service publishing a port on two overlapping addresses is told so', async () => {
    const a = addProject('a')
    const twice = addStaged(
      a,
      'twice',
      spec({
        ports: [
          { containerPort: 80, protocol: 'tcp', hostPort: 8080, hostIp: '' },
          { containerPort: 81, protocol: 'tcp', hostPort: 8080, hostIp: '127.0.0.1' },
        ],
      }),
    )
    expect(await errorsOf(a, twice)).toEqual(['Host port 8080/tcp is published twice by this service'])
  })
})

describe('host ports by protocol', () => {
  it('TCP and UDP on the same port do not clash; the same protocol does', async () => {
    const b = addProject('b')
    addDeployed(b, 'dns', published(5353, '127.0.0.1', 'udp'))
    containers = [foreign('mdns', '0.0.0.0', 5354, 'udp')]
    const a = addProject('a')
    const tcp = addStaged(a, 'tcp', published(5353, '127.0.0.1'))
    const tcp2 = addStaged(a, 'tcp2', published(5354, '127.0.0.1'))
    const udp = addStaged(a, 'udp', published(5353, '127.0.0.1', 'udp'))
    const udp2 = addStaged(a, 'udp2', published(5354, '127.0.0.1', 'udp'))
    expect(await errorsOf(a, tcp)).toEqual([])
    expect(await errorsOf(a, tcp2)).toEqual([])
    expect(await errorsOf(a, udp)).toEqual(['Host port 5353/udp is already used by service dns'])
    expect(await errorsOf(a, udp2)).toEqual(['Host port 5354/udp is already used by container mdns'])
  })

  it("a bridge service's UDP port clashes with the managed Caddy's HTTP/3 port, its TCP port with HTTPS", async () => {
    const a = addProject('a')
    const quic = addStaged(a, 'quic', published(443, '127.0.0.1', 'udp'))
    const tls = addStaged(a, 'tls', published(443, '127.0.0.1'))
    expect(await errorsOf(a, quic)).toEqual([
      'Host port 443/udp is already used by the managed Caddy (HTTP/3)',
    ])
    expect(await errorsOf(a, tls)).toEqual(['Host port 443/tcp is already used by the managed Caddy (HTTPS)'])
  })
})
