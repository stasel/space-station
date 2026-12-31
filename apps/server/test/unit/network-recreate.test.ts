import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type ContainerSnapshot,
  defaultSpec,
  formatIpv4,
  parseCidr,
  type ServiceSpec,
} from '@space-station/shared'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { storeSpec } from '#/core/specs.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import type { ContainerStates } from '#/docker/state.ts'
import { Engine, ServicesBusyError } from '#/engine/engine.ts'
import { ensureNetwork } from '#/engine/infra.ts'
import { withNetworkLocks, withProjectLocks } from '#/engine/locks.ts'
import { resumeNetworkRecreates } from '#/engine/network-recreate.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'
import {
  canRecreate,
  containerStateText,
  RECREATE_CAVEATS,
  recreateContainerText,
  recreatedText,
  recreateSummary,
  UNFINISHED_TEXT,
} from '../../../web/src/lib/network-settings.ts'

// Recreating a network pair with its stored settings (engine/network-recreate.ts): both networks removed and created
// again with the halves of the new block, every container of this install on them (a stopped one and one of an
// earlier deployment too) taken off and put back in place with its aliases and endpoint priority, nothing started or
// stopped. The locks: project locks, then every member service's lock at once (Engine.exclusive, refused while one is
// busy), then the network locks; a shared network's delete waits for a recreate of it. Refused, changing nothing, with
// a container Space station did not create on it, a busy service, a paused container, settings with errors, a recreate
// running, or nothing to recreate. When Docker refuses the new block, the networks are put back as Docker had them.
// The marker: written before anything changes, so a recreate a stop cut short (or one Docker's going away left neither
// done nor undone) is finished at the next start, or rolled back when that fails, and what ran when it began and was
// stopped since (a reboot) is started again when its service should run; while a run holds it, the report says "being
// recreated", not "did not finish"; its containers off the networks are in the preview and put back by Recreate
// network. A throwaway database, the real Engine, and a fake Docker that keeps networks, endpoints and
// addresses as Docker does.

const INSTANCE = 'network-recreate-test'
type Labels = Record<string, string>
const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })

interface FakeNetwork {
  Id: string
  Name: string
  Labels: Labels
  Internal: boolean
  IPAM: { Driver?: string; Config: { Subnet: string; Gateway?: string; IPRange?: string }[] }
  /** The last host number given out. */
  next: number
}

interface Endpoint {
  NetworkID: string
  Aliases: string[]
  IPAddress: string
  GwPriority?: number
}

interface FakeContainer {
  Id: string
  Name: string
  State: string
  StartedAt: string
  Labels: Labels
  /** By network name, as Docker keeps a container's networks: a stopped one keeps entries of a removed network. */
  endpoints: Record<string, Endpoint>
}

/** A gate: `wait` resolves once `open` is called. */
function gate() {
  let open!: () => void
  const wait = new Promise<void>((r) => {
    open = r
  })
  return { wait, open }
}

let ids = 0
const newDockerId = () => `${(++ids).toString(16).padStart(12, '0')}${randomBytes(26).toString('hex')}`

class FakeDocker {
  calls: string[] = []
  networks: FakeNetwork[] = []
  containers: FakeContainer[] = []
  /** What a create of this network name throws, once. */
  createErrors = new Map<string, Error>()
  /** What a connect of this container throws, every time. */
  connectErrors = new Map<string, Error>()
  /** Containers whose next inspect gets no answer, as with a connection that drops once. */
  dropped = new Set<string>()
  /** Called with a network's name once Docker has created it. */
  onCreated: (name: string) => void = () => {}
  /** Held before each network create, when set. */
  createGate: Promise<void> | null = null
  /** Held before a container start, when set. */
  startGate: Promise<void> | null = null
  /** Docker went away: every call fails, as with a stopped daemon. */
  dead = false
  /** Where Docker would put a network that does not say: the next of 172.18–31.0.0/16. */
  #pool = 18

  #alive(): void {
    if (this.dead)
      throw Object.assign(new Error('connect ECONNREFUSED /var/run/docker.sock'), { code: 'ECONNREFUSED' })
  }

  #net(idOrName: string): FakeNetwork | undefined {
    return this.networks.find((n) => n.Id === idOrName || n.Name === idOrName)
  }

  #container(id: string): FakeContainer {
    const c = this.containers.find((x) => x.Id === id || x.Name === id)
    if (!c) throw dockerError(404, `No such container: ${id}`)
    return c
  }

  #address(n: FakeNetwork): string {
    const block = n.IPAM.Config[0]?.IPRange ?? n.IPAM.Config[0]?.Subnet ?? '0.0.0.0/32'
    const c = parseCidr(block)
    if (!c) throw new Error(`bad block ${block}`)
    n.next++
    return formatIpv4(c.address + n.next)
  }

  getNetwork(idOrName: string) {
    const find = () => {
      const n = this.#net(idOrName)
      if (!n) throw dockerError(404, `network ${idOrName} not found`)
      return n
    }
    return {
      inspect: async () => {
        this.#alive()
        const n = find()
        return { Id: n.Id, Name: n.Name, Labels: n.Labels, Internal: n.Internal, IPAM: n.IPAM }
      },
      remove: async () => {
        this.#alive()
        const n = find()
        this.calls.push(`remove ${n.Name}`)
        if (this.containers.some((c) => c.State === 'running' && c.endpoints[n.Name]?.NetworkID === n.Id))
          throw dockerError(403, `error while removing network: network ${n.Name} has active endpoints`)
        this.networks = this.networks.filter((x) => x !== n)
      },
      connect: async (o: {
        Container: string
        EndpointConfig: { Aliases: string[]; GwPriority?: number }
      }) => {
        this.#alive()
        const n = find()
        const c = this.#container(o.Container)
        this.calls.push(`connect ${c.Name} ${n.Name}`)
        const err = this.connectErrors.get(c.Name)
        if (err) throw err
        if (c.endpoints[n.Name] && c.State === 'running')
          throw dockerError(403, `endpoint with name ${c.Name} already exists in network ${n.Name}`)
        c.endpoints[n.Name] = {
          NetworkID: n.Id,
          Aliases: [...o.EndpointConfig.Aliases],
          IPAddress: c.State === 'running' ? this.#address(n) : '',
          ...(o.EndpointConfig.GwPriority !== undefined ? { GwPriority: o.EndpointConfig.GwPriority } : {}),
        }
      },
      disconnect: async (o: { Container: string; Force?: boolean }) => {
        this.#alive()
        const n = find()
        const c = this.#container(o.Container)
        this.calls.push(`disconnect ${c.Name} ${n.Name}`)
        if (c.endpoints[n.Name]?.NetworkID !== n.Id)
          throw dockerError(403, `container ${c.Name} is not connected to network ${n.Name}`)
        delete c.endpoints[n.Name]
      },
    }
  }

  async createNetwork(o: {
    Name: string
    Labels: Labels
    Internal: boolean
    IPAM?: { Driver: string; Config: { Subnet: string; Gateway?: string; IPRange?: string }[] }
  }) {
    this.calls.push(`create ${o.Name}`)
    await this.createGate
    this.#alive()
    const err = this.createErrors.get(o.Name)
    this.createErrors.delete(o.Name)
    if (err) throw err
    if (this.#net(o.Name)) throw dockerError(409, `network with name ${o.Name} already exists`)
    const config = o.IPAM?.Config[0]
    const picked = `172.${this.#pool++}.0.0/16`
    const n: FakeNetwork = {
      Id: newDockerId(),
      Name: o.Name,
      Labels: o.Labels,
      Internal: o.Internal,
      IPAM: {
        Config: [
          config
            ? { Gateway: config.Gateway ?? config.Subnet.replace(/0\/\d+$/, '1'), ...config }
            : { Subnet: picked, Gateway: picked.replace(/0\/16$/, '1') },
        ],
      },
      next: 1,
    }
    this.networks.push(n)
    this.onCreated(n.Name)
    return { id: n.Id }
  }

  async listNetworks() {
    return this.networks.map((n) => ({
      Id: n.Id,
      Name: n.Name,
      Labels: n.Labels,
      Internal: n.Internal,
      IPAM: n.IPAM,
    }))
  }

  async listContainers(opts: { all?: boolean; filters?: { network?: string[]; label?: string[] } }) {
    this.#alive()
    const wanted = opts.filters?.network
    return this.containers
      .filter((c) => (opts.all || c.State === 'running') && (!wanted || wanted.some((n) => n in c.endpoints)))
      .map((c) => ({
        Id: c.Id,
        Names: [`/${c.Name}`],
        State: c.State,
        Labels: c.Labels,
        NetworkSettings: { Networks: structuredClone(c.endpoints) },
      }))
  }

  async listImages() {
    return []
  }

  async listVolumes() {
    return { Volumes: [] }
  }

  getContainer(id: string) {
    return {
      id,
      inspect: async () => {
        this.#alive()
        const c = this.#container(id)
        if (this.dropped.delete(c.Name))
          throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
        return {
          Id: c.Id,
          Name: `/${c.Name}`,
          State: { Status: c.State, StartedAt: c.StartedAt },
          Config: { Labels: c.Labels },
          NetworkSettings: { Networks: structuredClone(c.endpoints) },
        }
      },
      update: async () => {},
      remove: async () => {
        this.calls.push(`remove container ${this.#container(id).Name}`)
        this.containers = this.containers.filter((c) => c.Id !== id && c.Name !== id)
      },
      start: async () => {
        this.calls.push(`start ${this.#container(id).Name}`)
        await this.startGate
        this.#container(id).State = 'running'
      },
      stop: async () => {
        this.calls.push(`stop ${this.#container(id).Name}`)
        this.#container(id).State = 'exited'
      },
    }
  }

  network(name: string): FakeNetwork | undefined {
    return this.#net(name)
  }

  container(name: string): FakeContainer {
    return this.#container(name)
  }
}

const silent = () => {}
const warnings: string[] = []
const log = {
  info: silent,
  warn(_o: unknown, msg: string) {
    warnings.push(msg)
  },
  error(_o: unknown, msg: string) {
    warnings.push(msg)
  },
  debug: silent,
  trace: silent,
  fatal: silent,
  child() {
    return log
  },
}
const dir = mkdtempSync(join(tmpdir(), 'panel-network-recreate-'))
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), log as never)
const db = new Db(join(dir, 'space-station.db'))
const box = new SecretBox(randomBytes(32))
const holder = new DockerHolder()
const changes: string[] = []
const app = {
  cfg: { port: 3000, dataDir: dir, hostDataDir: dir },
  log,
  db,
  box,
  bus: {
    change(c: { kind: string }) {
      changes.push(c.kind)
    },
  },
  settings: { get: () => null },
  docker: holder,
  instanceId: INSTANCE,
} as unknown as App
const states = {
  get: () => null,
  inspect: async (): Promise<ContainerSnapshot | null> => null,
  details: async () => null,
  startRefused: async (_id: string, _err: unknown) => {},
}
const engine = new Engine(app, states as unknown as ContainerStates)
;(app as { engine: Engine }).engine = engine
const api = appRouter.createCaller({
  app,
  user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
  token: 't',
  ip: '127.0.0.1',
  userAgent: 'test',
  secure: false,
  reply: {} as never,
})

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

let fake: FakeDocker
beforeEach(() => {
  fake = new FakeDocker()
  holder.conn = { docker: fake } as never
  holder.error = null
  changes.length = 0
  warnings.length = 0
  db.run('DELETE FROM network_recreates')
  db.run('DELETE FROM deployments')
  db.run('DELETE FROM services')
  db.run('DELETE FROM projects')
  db.run('DELETE FROM networks')
})

let clock = 1
function project(slug: string, network: object = {}): string {
  const id = `prj_${slug.padEnd(8, '0')}`
  db.run(
    'INSERT INTO projects (id, slug, name, network, created_at, updated_at) VALUES (:id, :slug, :slug, :n, :t, :t)',
    { id, slug, n: JSON.stringify(network), t: clock++ },
  )
  return id
}

const spec = (shared: string[] = []): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'busybox:1.37' }),
  networking: { mode: 'bridge', shared },
})

/** A Docker network of this install, with its old addresses. */
function dockerNetwork(
  name: string,
  subnet: string,
  o: { labels?: Labels; internal?: boolean } = {},
): FakeNetwork {
  const n: FakeNetwork = {
    Id: newDockerId(),
    Name: name,
    Labels: o.labels ?? {
      ...baseLabels(INSTANCE, 'network'),
      [LABEL.network]: name,
      [LABEL.project]: 'shop',
    },
    Internal: o.internal ?? name.endsWith('_names'),
    IPAM: { Config: [{ Subnet: subnet, Gateway: subnet.replace(/0\/\d+$/, '1') }] },
    next: 1,
  }
  fake.networks.push(n)
  return n
}

/** Puts a container on a network as Docker would have (an address while it runs). */
function attach(c: FakeContainer, name: string, aliases: string[], priority?: number) {
  const n = fake.network(name)
  if (!n) throw new Error(`no network ${name}`)
  n.next++
  const block = parseCidr(n.IPAM.Config[0]?.Subnet ?? '')
  c.endpoints[name] = {
    NetworkID: n.Id,
    Aliases: aliases,
    IPAddress: c.State === 'running' && block ? formatIpv4(block.address + n.next) : '',
    ...(priority !== undefined ? { GwPriority: priority } : {}),
  }
}

/**
 * A service of `projectId` with a deployment for each container: `active` is its active one. Containers are named
 * `<project>-<service>-<seq>` as Space station names them, labelled as it labels them.
 */
function service(
  projectId: string,
  projectSlug: string,
  slug: string,
  containers: { seq: number; state: string; active?: boolean }[],
  shared: string[] = [],
): { id: string; containers: FakeContainer[] } {
  const id = `svc_${slug.padEnd(8, '0')}`
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, created_at, updated_at)
     VALUES (:id, :p, :slug, :slug, :spec, :t, :t)`,
    { id, p: projectId, slug, spec: storeSpec(box, spec(shared)), t: clock++ },
  )
  const made: FakeContainer[] = []
  for (const c of containers) {
    const deploymentId = `dep_${slug}_${c.seq}`
    const container: FakeContainer = {
      Id: newDockerId(),
      Name: `${projectSlug}-${slug}-${c.seq}`,
      State: c.state,
      StartedAt: `2026-12-0${c.seq}T10:00:00Z`,
      Labels: {
        ...baseLabels(INSTANCE, 'service'),
        [LABEL.project]: projectSlug,
        [LABEL.service]: slug,
        [LABEL.serviceId]: id,
        [LABEL.deployment]: deploymentId,
        [LABEL.seq]: String(c.seq),
      },
      endpoints: {},
    }
    fake.containers.push(container)
    made.push(container)
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, container_id, container_name, created_at)
       VALUES (:id, :s, :seq, :status, 'apply', :spec, :c, :n, :t)`,
      {
        id: deploymentId,
        s: id,
        seq: c.seq,
        status: c.active ? 'active' : 'superseded',
        spec: storeSpec(box, spec(shared)),
        c: container.Id,
        n: container.Name,
        t: clock++,
      },
    )
    if (c.active)
      db.run('UPDATE services SET active_deployment_id = :d WHERE id = :id', { d: deploymentId, id })
  }
  return { id, containers: made }
}

const BLOCK = '10.42.7.0/24'
const NEW = { containers: '10.42.7.0/25', names: '10.42.7.128/25' }

/**
 * The project `shop` with its subnet saved after its networks were created (pending): `api` runs (its deployment #2,
 * on both networks, and #1 stopped, on the project network only), `db` is stopped (on both).
 */
function shop() {
  const pid = project('shop', { subnet: BLOCK, gateway: '10.42.7.1' })
  const net = dockerNetwork('p-shop', '172.18.0.0/16')
  const names = dockerNetwork('p-shop_names', '172.19.0.0/16')
  const apiSvc = service(pid, 'shop', 'api', [
    { seq: 1, state: 'exited' },
    { seq: 2, state: 'running', active: true },
  ])
  const dbSvc = service(pid, 'shop', 'db', [{ seq: 1, state: 'exited', active: true }])
  const [api1, api2] = apiSvc.containers as [FakeContainer, FakeContainer]
  const [db1] = dbSvc.containers as [FakeContainer]
  attach(api1, 'p-shop', ['api', 'api.shop.internal'])
  attach(api2, 'p-shop', ['api', 'api.shop.internal'])
  attach(api2, 'p-shop_names', ['api', 'api.shop.internal'], 1)
  attach(db1, 'p-shop', ['db', 'db.shop.internal'])
  attach(db1, 'p-shop_names', ['db', 'db.shop.internal'], 1)
  return { pid, net, names, api: apiSvc, db: dbSvc, api1, api2, db1 }
}

const inBlock = (block: string, ip: string) => {
  const c = parseCidr(block)
  const n = parseCidr(`${ip}/32`)
  return !!c && !!n && n.address >= c.address && n.address < c.address + 2 ** (32 - c.prefix)
}

const markers = () =>
  db.all<{ network: string; phase: string }>('SELECT network, phase FROM network_recreates')

describe('a recreate', () => {
  it('recreates both networks with the halves and puts every container back in place, nothing restarted', async () => {
    const s = shop()
    const preview = await api.networks.recreatePreview({ kind: 'project', id: s.pid })
    expect(preview).toMatchObject({
      dockerNames: { network: 'p-shop', names: 'p-shop_names' },
      halves: NEW,
      state: { state: 'differs' },
      refusals: [],
      unfinished: false,
    })
    expect(preview.containers.map((c) => [c.name, c.ours, c.service, c.state])).toEqual([
      ['shop-api-1', true, 'shop/api', 'exited'],
      ['shop-api-2', true, 'shop/api', 'running'],
      ['shop-db-1', true, 'shop/db', 'exited'],
    ])
    expect(fake.calls).toEqual([])

    const before = {
      net: s.net.Id,
      names: s.names.Id,
      started: fake.containers.map((c) => [c.Id, c.StartedAt]),
    }
    const result = await api.networks.recreate({ kind: 'project', id: s.pid })
    expect(result.containers).toEqual(['shop-api-1', 'shop-api-2', 'shop-db-1'])
    expect(result.state).toMatchObject({ state: 'in-sync', differences: [] })

    // both networks are new, with the halves; the twin internal, the labels kept
    const net = fake.network('p-shop')
    const names = fake.network('p-shop_names')
    expect(net?.Id).not.toBe(before.net)
    expect(names?.Id).not.toBe(before.names)
    expect(net).toMatchObject({
      Internal: false,
      IPAM: { Config: [{ Subnet: NEW.containers, Gateway: '10.42.7.1' }] },
      Labels: { [LABEL.project]: 'shop', [LABEL.network]: 'p-shop' },
    })
    expect(names).toMatchObject({ Internal: true, IPAM: { Config: [{ Subnet: NEW.names }] } })

    // the same containers, nothing started or stopped, each on the networks it was on with its aliases
    expect(fake.containers.map((c) => [c.Id, c.StartedAt])).toEqual(before.started)
    expect(fake.containers.map((c) => [c.Name, c.State])).toEqual([
      ['shop-api-1', 'exited'],
      ['shop-api-2', 'running'],
      ['shop-db-1', 'exited'],
    ])
    expect(fake.calls.filter((c) => /^(start|stop)/.test(c))).toEqual([])
    expect(Object.keys(s.api1.endpoints)).toEqual(['p-shop'])
    expect(s.api2.endpoints['p-shop']).toEqual({
      NetworkID: net?.Id,
      Aliases: ['api', 'api.shop.internal'],
      IPAddress: expect.any(String),
    })
    // the names network with the names' endpoint priority; the project network without one, as at create
    expect(s.api2.endpoints['p-shop_names']).toMatchObject({
      NetworkID: names?.Id,
      Aliases: ['api', 'api.shop.internal'],
      GwPriority: 1,
    })
    expect(inBlock(NEW.containers, s.api2.endpoints['p-shop']?.IPAddress ?? '')).toBe(true)
    expect(inBlock(NEW.names, s.api2.endpoints['p-shop_names']?.IPAddress ?? '')).toBe(true)
    expect(s.db1.endpoints['p-shop_names']).toMatchObject({
      NetworkID: names?.Id,
      Aliases: ['db', 'db.shop.internal'],
    })
    // the order Docker saw: everything off a network before it goes, the networks created before anyone joins
    const order = fake.calls.filter((c) => !c.startsWith('connect'))
    expect(order.indexOf('remove p-shop')).toBeGreaterThan(order.indexOf('disconnect shop-db-1 p-shop'))
    expect(fake.calls.indexOf('connect shop-api-2 p-shop')).toBeGreaterThan(
      fake.calls.indexOf('create p-shop_names'),
    )

    expect(markers()).toEqual([])
    expect(listAudit(db, 1)[0]).toMatchObject({
      action: 'network.recreate',
      target: 'shop',
      detail: `p-shop 172.18.0.0/16 → ${NEW.containers}; p-shop_names 172.19.0.0/16 → ${NEW.names}; containers shop-api-1, shop-api-2, shop-db-1`,
    })
    expect(changes).toEqual(expect.arrayContaining(['networks', 'project', 'service']))
    // the members now have the new addresses
    const report = await api.projects.network({ id: s.pid })
    expect(report.state.state).toBe('in-sync')
    expect(report.unfinishedRecreate).toBeNull()
    expect(report.recreating).toBe(false)
    expect(report.members.find((m) => m.serviceSlug === 'api')?.ip).toBe(
      s.api2.endpoints['p-shop']?.IPAddress,
    )
  })

  it('recreates a shared network under the locks of every project that uses it, with only the full name', async () => {
    const a = project('alpha')
    const b = project('beta')
    db.run(
      `INSERT INTO networks (id, slug, description, settings, created_at) VALUES ('net_data0000', 'data', '', :s, 1)`,
      { s: JSON.stringify({ subnet: BLOCK, internal: true }) },
    )
    dockerNetwork('s-data', '172.20.0.0/16')
    dockerNetwork('s-data_names', '172.21.0.0/16')
    const x = service(a, 'alpha', 'x', [{ seq: 1, state: 'running', active: true }], ['data'])
    const y = service(b, 'beta', 'y', [{ seq: 1, state: 'running', active: true }], ['data'])
    const [xc] = x.containers as [FakeContainer]
    const [yc] = y.containers as [FakeContainer]
    attach(xc, 's-data', ['x.alpha.internal'])
    attach(xc, 's-data_names', ['x.alpha.internal'], 1)
    attach(yc, 's-data', ['y.beta.internal'])

    // a project that uses it is busy as a whole (an apply): the recreate waits for it
    const held = gate()
    const apply = withProjectLocks(b, () => held.wait)
    const running = api.networks.recreate({ kind: 'shared', id: 'net_data0000' })
    await new Promise((r) => setTimeout(r, 20))
    expect(fake.calls.filter((c) => !c.startsWith('inspect'))).toEqual([])
    held.open()
    await apply
    const result = await running
    expect(result.containers).toEqual(['alpha-x-1', 'beta-y-1'])
    expect(fake.network('s-data')).toMatchObject({
      Internal: true,
      IPAM: { Config: [{ Subnet: NEW.containers }] },
    })
    expect(xc.endpoints['s-data']?.Aliases).toEqual(['x.alpha.internal'])
    expect(xc.endpoints['s-data_names']).toMatchObject({ Aliases: ['x.alpha.internal'], GwPriority: 1 })
    expect(Object.keys(yc.endpoints)).toEqual(['s-data'])
    expect(listAudit(db, 1)[0]).toMatchObject({ action: 'network.recreate', target: 'data' })
  })

  it('gives a container its spec’s aliases, else Docker’s own: no service’s, or its spec does not name the network', async () => {
    const s = shop()
    // an older container of the api that joined the names network since (a drift): its deployment's spec names the
    // names network, as every bridge service's does, so the spec's aliases win over what Docker had
    const stray = s.api1
    attach(stray, 'p-shop_names', ['old-alias', stray.Id.slice(0, 12)])
    await api.networks.recreate({ kind: 'project', id: s.pid })
    expect(stray.endpoints['p-shop_names']?.Aliases).toEqual(['api', 'api.shop.internal'])
    // a container of Space station that is no service's keeps what Docker had, without its short id
    const helper: FakeContainer = {
      Id: newDockerId(),
      Name: 'helper',
      State: 'running',
      StartedAt: 'x',
      Labels: baseLabels(INSTANCE, 'probe'),
      endpoints: {},
    }
    fake.containers.push(helper)
    attach(helper, 'p-shop', ['helper-alias', helper.Id.slice(0, 12)])
    db.run('UPDATE projects SET network = :n', { n: JSON.stringify({ subnet: '10.43.0.0/24' }) })
    await api.networks.recreate({ kind: 'project', id: s.pid })
    expect(helper.endpoints['p-shop']?.Aliases).toEqual(['helper-alias'])

    // a service's container on a shared network its deployment's spec does not name (the service left it, and the
    // container stayed): Docker's aliases, without the short id, as the spec has none for it
    db.run(
      `INSERT INTO networks (id, slug, description, settings, created_at) VALUES ('net_data0000', 'data', '', :s, 1)`,
      { s: JSON.stringify({ subnet: '10.44.0.0/24' }) },
    )
    dockerNetwork('s-data', '172.24.0.0/16')
    dockerNetwork('s-data_names', '172.25.0.0/16')
    const left = service(project('alpha'), 'alpha', 'x', [{ seq: 1, state: 'running', active: true }], [])
    const [xc] = left.containers as [FakeContainer]
    attach(xc, 's-data', ['x.alpha.internal', xc.Id.slice(0, 12)])
    const preview = await api.networks.recreatePreview({ kind: 'shared', id: 'net_data0000' })
    expect(preview.refusals).toEqual([])
    expect(preview.containers.map((c) => [c.name, c.service])).toEqual([['alpha-x-1', 'alpha/x']])
    await api.networks.recreate({ kind: 'shared', id: 'net_data0000' })
    expect(fake.network('s-data')).toMatchObject({ IPAM: { Config: [{ Subnet: '10.44.0.0/25' }] } })
    expect(xc.endpoints['s-data']).toMatchObject({
      NetworkID: fake.network('s-data')?.Id,
      Aliases: ['x.alpha.internal'],
    })
    expect(xc.endpoints['s-data']?.GwPriority).toBeUndefined()
    expect(Object.keys(xc.endpoints)).toEqual(['s-data'])
  })
})

describe('a recreate after a subnet or a gateway was cleared', () => {
  it('drops the addresses the earlier settings gave, labels included, and then reads in sync', async () => {
    // the subnet cleared ("Docker picks"): both networks lose the label of the subnet they were given
    const shopId = project('shop', { subnet: '10.20.0.0/24', gateway: '10.20.0.5' })
    await ensureNetwork(app, 'p-shop')
    await ensureNetwork(app, 'p-shop_names')
    expect(fake.network('p-shop')?.Labels).toMatchObject({
      [LABEL.subnet]: '10.20.0.0/25',
      [LABEL.gateway]: '10.20.0.5',
    })
    expect(fake.network('p-shop_names')?.Labels).toMatchObject({ [LABEL.subnet]: '10.20.0.128/25' })
    await api.projects.setNetwork({ id: shopId, settings: {} })
    expect((await api.projects.network({ id: shopId })).state.state).toBe('differs')
    const cleared = await api.networks.recreate({ kind: 'project', id: shopId })
    expect(cleared.state).toMatchObject({ state: 'in-sync', differences: [] })
    for (const name of ['p-shop', 'p-shop_names']) {
      expect(fake.network(name)?.Labels).not.toHaveProperty(LABEL.subnet)
      expect(fake.network(name)?.Labels).not.toHaveProperty(LABEL.gateway)
    }
    expect(fake.network('p-shop')?.IPAM.Config[0]?.Subnet).not.toBe('10.20.0.0/25')

    // the gateway alone cleared ("the first address"): the subnet's label stays, the gateway's goes
    const blogId = project('blog', { subnet: '10.21.0.0/24', gateway: '10.21.0.5' })
    await ensureNetwork(app, 'p-blog')
    await ensureNetwork(app, 'p-blog_names')
    await api.projects.setNetwork({ id: blogId, settings: { subnet: '10.21.0.0/24' } })
    expect((await api.projects.network({ id: blogId })).state.state).toBe('differs')
    const gateway = await api.networks.recreate({ kind: 'project', id: blogId })
    expect(gateway.state).toMatchObject({ state: 'in-sync', differences: [] })
    expect(fake.network('p-blog')).toMatchObject({
      IPAM: { Config: [{ Subnet: '10.21.0.0/25', Gateway: '10.21.0.1' }] },
      Labels: { [LABEL.subnet]: '10.21.0.0/25' },
    })
    expect(fake.network('p-blog')?.Labels).not.toHaveProperty(LABEL.gateway)
  })
})

describe('refusals', () => {
  it('lists every reason and changes nothing', async () => {
    const s = shop()
    // someone else's container on the network
    fake.containers.push({
      Id: newDockerId(),
      Name: 'stranger',
      State: 'running',
      StartedAt: 'x',
      Labels: { 'com.example': 'mine' },
      endpoints: {},
    })
    attach(fake.container('stranger'), 'p-shop', [])
    s.db1.State = 'paused'
    // another network took the block since the save
    dockerNetwork('elsewhere', '10.42.7.0/26', { labels: { 'com.example': 'theirs' } })
    const preview = await api.networks.recreatePreview({ kind: 'project', id: s.pid })
    expect(preview.refusals).toEqual([
      'Overlaps the Docker network elsewhere (10.42.7.0/26), which Space station did not create',
      'The container shop-db-1 (shop/db) is paused: unpause or stop it first',
      'The container stranger is on the network and was not created by Space station, which never disconnects it: take it off the network outside Space station first',
    ])
    // listed apart from those it puts back: never reconnected, it only blocks the recreate
    expect(preview.containers.filter((c) => !c.ours).map((c) => [c.name, c.service])).toEqual([
      ['stranger', null],
    ])
    await expect(api.networks.recreate({ kind: 'project', id: s.pid })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: preview.refusals.join('\n'),
    })
    expect(fake.calls).toEqual([])
    expect(markers()).toEqual([])
  })

  it('refuses while a service on it is busy, and when there is nothing to recreate', async () => {
    const s = shop()
    // a start of the db in flight: its service is busy
    const started = gate()
    fake.startGate = started.wait
    const start = engine.start(s.db.id, 'admin')
    await new Promise((r) => setTimeout(r, 10))
    const preview = await api.networks.recreatePreview({ kind: 'project', id: s.pid })
    expect(preview.refusals).toEqual(['shop/db is deploying or busy: try again once it is done'])
    await expect(api.networks.recreate({ kind: 'project', id: s.pid })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    })
    started.open()
    await start
    fake.startGate = null

    // in sync: nothing to recreate
    db.run('UPDATE projects SET network = :n', { n: '{}' })
    expect((await api.networks.recreatePreview({ kind: 'project', id: s.pid })).refusals).toEqual([
      "Docker's networks already match these settings: there is nothing to recreate",
    ])
    // neither network yet
    const other = project('fresh', { subnet: BLOCK })
    expect((await api.networks.recreatePreview({ kind: 'project', id: other })).refusals).toEqual([
      'Docker has neither network yet: the next deploy creates them with these settings, so there is nothing to recreate',
    ])
    // a network of the name someone else made
    project('taken', { subnet: '10.44.0.0/24' })
    dockerNetwork('p-taken', '172.30.0.0/16', { labels: {} })
    expect((await api.networks.recreatePreview({ kind: 'project', id: 'prj_taken000' })).refusals).toContain(
      'p-taken is a Docker network Space station did not create: Space station never removes it',
    )
    expect(fake.calls.filter((c) => c.startsWith('remove') || c.startsWith('create'))).toEqual([])
  })
})

describe('locks', () => {
  it('Engine.exclusive refuses busy services and claims every lock at once, in sorted order', async () => {
    const s = shop()
    // the api's lock is held by a read (whenIdle): exclusive queues behind it, and takes the db's lock at once
    const read = gate()
    const reading = engine.whenIdle(s.api.id, () => read.wait)
    // the read holds the lock from its next tick (whenIdle checks again inside it, and skips a busy service)
    await new Promise((r) => setTimeout(r, 0))
    const order: string[] = []
    const inside = gate()
    const held = engine.exclusive([s.db.id, s.api.id], async () => {
      order.push('exclusive')
      await inside.wait
    })
    // asked for after it: a start of the db waits for the exclusive hold, though that waits for the api's read
    const start = engine.start(s.db.id, 'admin').then(() => order.push('start'))
    expect(engine.busy(s.db.id)).toBe(true)
    await new Promise((r) => setTimeout(r, 10))
    expect(order).toEqual([])
    read.open()
    await reading
    await new Promise((r) => setTimeout(r, 10))
    expect(order).toEqual(['exclusive'])
    inside.open()
    await held
    await start
    expect(order).toEqual(['exclusive', 'start'])

    // a busy service refuses at once, before any lock is taken
    const started = gate()
    fake.startGate = started.wait
    const busy = engine.start(s.api.id, 'admin')
    await expect(engine.exclusive([s.db.id, s.api.id], async () => 'never')).rejects.toBeInstanceOf(
      ServicesBusyError,
    )
    expect(engine.busy(s.db.id)).toBe(false)
    started.open()
    await busy
  })

  it('holds the services and the networks while it runs: deploys, actions and creates wait for it', async () => {
    const s = shop()
    const creating = gate()
    fake.createGate = creating.wait
    const running = api.networks.recreate({ kind: 'project', id: s.pid })
    for (let i = 0; i < 50 && !fake.calls.includes('create p-shop'); i++)
      await new Promise((r) => setTimeout(r, 2))
    expect(fake.calls).toContain('create p-shop')
    // pages are told it started; meanwhile its marker is a run's, not one that did not finish, and another is refused
    expect(changes).toContain('networks')
    const during = await api.projects.network({ id: s.pid })
    expect(during).toMatchObject({ recreating: true, unfinishedRecreate: null })
    expect((await api.networks.recreatePreview({ kind: 'project', id: s.pid })).refusals).toContain(
      'These networks are being recreated now: wait until that is done',
    )
    const order: string[] = []
    // a start of a member, a project-wide change, and a deploy's create of the names network
    const start = engine.start(s.db.id, 'admin').then(() => order.push('start'))
    const projectWide = withProjectLocks(s.pid, async () => order.push('project'))
    const ensure = ensureNetwork(app, 'p-shop_names').then(() => order.push('ensure'))
    expect(engine.busy(s.api.id)).toBe(true)
    await new Promise((r) => setTimeout(r, 10))
    expect(order).toEqual([])
    fake.createGate = null
    creating.open()
    await running
    await Promise.all([start, projectWide, ensure])
    expect(order.sort()).toEqual(['ensure', 'project', 'start'])
    // ensureNetwork found the recreated names network: nothing more was created
    expect(fake.calls.filter((c) => c === 'create p-shop_names')).toHaveLength(1)
    expect(await api.projects.network({ id: s.pid })).toMatchObject({
      recreating: false,
      unfinishedRecreate: null,
      state: { state: 'in-sync' },
    })
  })

  it("a shared network's delete waits for a recreate of it, which it then ends", async () => {
    // no service uses it: the recreate holds no project or service lock, only the network locks
    db.run(
      `INSERT INTO networks (id, slug, description, settings, created_at) VALUES ('net_data0000', 'data', '', :s, 1)`,
      { s: JSON.stringify({ subnet: BLOCK }) },
    )
    dockerNetwork('s-data', '172.20.0.0/16')
    dockerNetwork('s-data_names', '172.21.0.0/16')
    const creating = gate()
    fake.createGate = creating.wait
    const running = api.networks.recreate({ kind: 'shared', id: 'net_data0000' })
    for (let i = 0; i < 50 && !fake.calls.includes('create s-data'); i++)
      await new Promise((r) => setTimeout(r, 2))
    const deleting = api.networks.delete({ id: 'net_data0000' })
    await new Promise((r) => setTimeout(r, 10))
    // the delete waits: the record and the recreate's marker are there, nothing removed by it
    expect(db.get('SELECT id FROM networks')).toMatchObject({ id: 'net_data0000' })
    expect(markers()).toEqual([{ network: 's-data', phase: 'forward' }])
    fake.createGate = null
    creating.open()
    expect((await running).state.state).toBe('in-sync')
    await deleting
    // then it removed the recreated networks with the record: nothing of the shared network is left
    expect(fake.network('s-data')).toBeUndefined()
    expect(fake.network('s-data_names')).toBeUndefined()
    expect(db.get('SELECT id FROM networks')).toBeUndefined()
    expect(markers()).toEqual([])
    expect(listAudit(db, 1)[0]).toMatchObject({ action: 'network.delete', target: 'data' })
  })
})

describe('when Docker refuses the new networks', () => {
  it('puts them back as Docker had them, with every container; the settings stay and still differ', async () => {
    const s = shop()
    fake.createErrors.set(
      'p-shop_names',
      dockerError(403, 'Pool overlaps with other one on this address space'),
    )
    const before = fake.containers.map((c) => [c.Id, c.StartedAt, c.State])
    await expect(api.networks.recreate({ kind: 'project', id: s.pid })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining(
        `Could not recreate the networks: Docker refused to create p-shop_names with the addresses ${NEW.names}: Pool overlaps with other one on this address space\nThey were put back as Docker had them, with every container on them;`,
      ),
    })
    // the old addresses, on networks created again (the new p-shop went)
    expect(fake.network('p-shop')).toMatchObject({ IPAM: { Config: [{ Subnet: '172.18.0.0/16' }] } })
    expect(fake.network('p-shop_names')).toMatchObject({
      Internal: true,
      IPAM: { Config: [{ Subnet: '172.19.0.0/16' }] },
    })
    expect(fake.containers.map((c) => [c.Id, c.StartedAt, c.State])).toEqual(before)
    expect(s.api2.endpoints['p-shop']).toMatchObject({ NetworkID: fake.network('p-shop')?.Id })
    expect(s.api2.endpoints['p-shop_names']).toMatchObject({
      NetworkID: fake.network('p-shop_names')?.Id,
      GwPriority: 1,
    })
    expect(inBlock('172.18.0.0/16', s.api2.endpoints['p-shop']?.IPAddress ?? '')).toBe(true)
    expect(Object.keys(s.api1.endpoints)).toEqual(['p-shop'])
    expect(markers()).toEqual([])
    const report = await api.projects.network({ id: s.pid })
    expect(report.settings).toEqual({ subnet: BLOCK, gateway: '10.42.7.1' })
    expect(report.state.state).toBe('differs')
    expect(listAudit(db, 1)[0]).toMatchObject({
      action: 'network.recreate_failed',
      target: 'shop',
      detail: expect.stringContaining('put back as they were'),
    })
  })

  it('says which container Docker would not put back, not that every one is on them', async () => {
    const s = shop()
    fake.createErrors.set('p-shop', dockerError(403, 'Pool overlaps with other one on this address space'))
    fake.connectErrors.set('shop-db-1', dockerError(500, 'no available IPv4 addresses on this network'))
    const err = await api.networks.recreate({ kind: 'project', id: s.pid }).catch((e: Error) => e)
    const lines = (err as Error).message.split('\n')
    expect(lines).toContain(
      'They were put back as Docker had them; the settings stay saved, so they still differ from Docker.',
    )
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^Not put back: Could not connect shop-db-1 to p-shop: no available IPv4 addresses on this network/,
      ),
    )
    // the others went on, and Docker answered: nothing is left to finish
    expect(Object.keys(s.api2.endpoints).sort()).toEqual(['p-shop', 'p-shop_names'])
    expect(markers()).toEqual([])
  })

  it('puts the other containers back when Docker drops one call, and keeps the marker for that one', async () => {
    const s = shop()
    fake.createErrors.set('p-shop', dockerError(403, 'Pool overlaps with other one on this address space'))
    // both old networks are created again, then one connection drops
    fake.onCreated = (name) => {
      if (name === 'p-shop_names') fake.dropped.add('shop-api-1')
    }
    await expect(api.networks.recreate({ kind: 'project', id: s.pid })).rejects.toThrow(
      'Putting the networks back as they were failed too: Could not inspect shop-api-1: read ECONNRESET',
    )
    fake.onCreated = () => {}
    expect(Object.keys(s.api1.endpoints)).toEqual([])
    for (const c of [s.api2, s.db1])
      expect(Object.keys(c.endpoints).sort()).toEqual(['p-shop', 'p-shop_names'])
    expect(markers()).toEqual([{ network: 'p-shop', phase: 'forward' }])

    await resumeNetworkRecreates(app)
    expect(Object.keys(s.api1.endpoints)).toEqual(['p-shop'])
    expect(markers()).toEqual([])
  })

  it('keeps the marker when Docker goes away before the containers are back on the old networks', async () => {
    const s = shop()
    fake.createErrors.set('p-shop', dockerError(403, 'Pool overlaps with other one on this address space'))
    // both old networks are created again, then the daemon stops
    fake.onCreated = (name) => {
      if (name === 'p-shop_names') fake.dead = true
    }
    await expect(api.networks.recreate({ kind: 'project', id: s.pid })).rejects.toMatchObject({
      message: expect.stringMatching(
        /Putting the networks back as they were failed too: Could not inspect shop-api-1: connect ECONNREFUSED[\s\S]*neither recreated nor as they were/,
      ),
    })
    expect(Object.keys(s.api2.endpoints)).toEqual([])
    expect(markers()).toEqual([{ network: 'p-shop', phase: 'forward' }])

    // Docker is back: the recreate goes through, with every container on the new networks
    fake.dead = false
    fake.onCreated = () => {}
    await resumeNetworkRecreates(app)
    expect(fake.network('p-shop')).toMatchObject({ IPAM: { Config: [{ Subnet: NEW.containers }] } })
    expect(Object.keys(s.api1.endpoints)).toEqual(['p-shop'])
    for (const c of [s.api2, s.db1])
      expect(Object.keys(c.endpoints).sort()).toEqual(['p-shop', 'p-shop_names'])
    expect(markers()).toEqual([])
    expect((await api.projects.network({ id: s.pid })).state.state).toBe('in-sync')
  })
})

describe('finishing a recreate after a subnet or a gateway was cleared', () => {
  /** A recreate that created the new `p-shop`, with the block's addresses, and then lost Docker. */
  async function stuck(gateway: string) {
    const s = shop()
    await api.projects.setNetwork({ id: s.pid, settings: { subnet: BLOCK, gateway } })
    fake.onCreated = () => {
      fake.dead = true
    }
    await expect(api.networks.recreate({ kind: 'project', id: s.pid })).rejects.toThrow(
      'neither recreated nor as they were',
    )
    fake.dead = false
    fake.onCreated = () => {}
    expect(fake.network('p-shop')).toMatchObject({
      IPAM: { Config: [{ Subnet: NEW.containers, Gateway: gateway }] },
    })
    return s
  }

  it('does not keep a network with the subnet that was cleared since', async () => {
    const s = await stuck('10.42.7.1')
    await api.projects.setNetwork({ id: s.pid, settings: {} })
    const result = await api.networks.recreate({ kind: 'project', id: s.pid })
    expect(result.state).toMatchObject({ state: 'in-sync', differences: [] })
    expect(fake.network('p-shop')?.IPAM.Config[0]?.Subnet).not.toBe(NEW.containers)
    expect(Object.keys(s.api2.endpoints).sort()).toEqual(['p-shop', 'p-shop_names'])
  })

  it('does not keep a network with the gateway that was cleared since', async () => {
    const s = await stuck('10.42.7.5')
    await api.projects.setNetwork({ id: s.pid, settings: { subnet: BLOCK } })
    const result = await api.networks.recreate({ kind: 'project', id: s.pid })
    expect(result.state).toMatchObject({ state: 'in-sync', differences: [] })
    expect(fake.network('p-shop')).toMatchObject({
      IPAM: { Config: [{ Subnet: NEW.containers, Gateway: '10.42.7.1' }] },
    })
  })
})

describe('at start', () => {
  /** What a stop leaves after both networks went and before anything was created: the marker, nothing in Docker. */
  async function cutShort() {
    const s = shop()
    const creating = gate()
    fake.createGate = creating.wait
    const running = api.networks.recreate({ kind: 'project', id: s.pid }).catch((e: unknown) => e)
    for (let i = 0; i < 50 && !fake.calls.includes('create p-shop'); i++)
      await new Promise((r) => setTimeout(r, 2))
    // the process stops here: its marker and Docker as they are
    const marker = db.get<Record<string, unknown>>('SELECT * FROM network_recreates')
    expect(marker).toMatchObject({ network: 'p-shop', phase: 'forward', actor: 'admin' })
    expect(fake.network('p-shop')).toBeUndefined()
    expect(fake.network('p-shop_names')).toBeUndefined()
    expect(Object.keys(s.api2.endpoints)).toEqual([])
    // let the cut-short run end without touching anything more (Docker is gone for it, going back too), then put the
    // marker back as the stop left it
    fake.dead = true
    creating.open()
    await running
    fake.dead = false
    db.run('DELETE FROM network_recreates')
    db.run(
      `INSERT INTO network_recreates (network, phase, old, new, containers, actor, started_at)
       VALUES (:network, :phase, :old, :new, :containers, :actor, :started_at)`,
      marker as Record<string, string | number>,
    )
    fake.createGate = null
    return s
  }

  it('finishes a recreate a stop cut short: creates what is missing, reconnects what is not connected', async () => {
    const s = await cutShort()
    expect((await api.projects.network({ id: s.pid })).unfinishedRecreate).toEqual({
      startedAt: expect.any(Number),
    })
    fake.calls.length = 0
    await resumeNetworkRecreates(app)
    expect(fake.network('p-shop')).toMatchObject({ IPAM: { Config: [{ Subnet: NEW.containers }] } })
    expect(fake.network('p-shop_names')).toMatchObject({ IPAM: { Config: [{ Subnet: NEW.names }] } })
    expect(s.api2.endpoints['p-shop']).toMatchObject({ Aliases: ['api', 'api.shop.internal'] })
    expect(s.api2.endpoints['p-shop_names']).toMatchObject({ GwPriority: 1 })
    expect(Object.keys(s.db1.endpoints).sort()).toEqual(['p-shop', 'p-shop_names'])
    expect(Object.keys(s.api1.endpoints)).toEqual(['p-shop'])
    expect(fake.calls.filter((c) => /^(start|stop)/.test(c))).toEqual([])
    expect(markers()).toEqual([])
    expect(listAudit(db, 1)[0]).toMatchObject({
      actor: 'admin',
      action: 'network.recreate',
      target: 'shop',
      detail: expect.stringContaining('finished at the next start'),
    })
    expect((await api.projects.network({ id: s.pid })).state.state).toBe('in-sync')
  })

  it('keeps the marker while Docker is away, set to finish the recreate at the next start', async () => {
    const s = await cutShort()
    // Docker away: neither way goes through, nothing throws, and the marker stays, to go forward again
    holder.conn = null
    holder.error = 'gone'
    await resumeNetworkRecreates(app)
    expect(markers()).toEqual([{ network: 'p-shop', phase: 'forward' }])
    expect(warnings).toContain('cannot finish a network recreate: trying again at the next start')
    holder.conn = { docker: fake } as never
    holder.error = null
    const report = await api.projects.network({ id: s.pid })
    expect(report.unfinishedRecreate).toEqual({ startedAt: expect.any(Number) })
    expect(report.recreating).toBe(false)

    // the next start: the new networks, as the user asked for, with every container back
    await resumeNetworkRecreates(app)
    expect(fake.network('p-shop')).toMatchObject({ IPAM: { Config: [{ Subnet: NEW.containers }] } })
    expect(fake.network('p-shop_names')).toMatchObject({ IPAM: { Config: [{ Subnet: NEW.names }] } })
    expect(Object.keys(s.api2.endpoints).sort()).toEqual(['p-shop', 'p-shop_names'])
    expect(markers()).toEqual([])
    expect(listAudit(db, 1)[0]).toMatchObject({ action: 'network.recreate' })
  })

  it('goes on putting the old networks back when a stop came while it did', async () => {
    const s = await cutShort()
    db.run("UPDATE network_recreates SET phase = 'rollback'")
    // the stop was a reboot: the api's active container, which ran, is stopped, and Docker could not start it again
    s.api2.State = 'exited'
    fake.calls.length = 0
    await resumeNetworkRecreates(app)
    expect(fake.network('p-shop')).toMatchObject({ IPAM: { Config: [{ Subnet: '172.18.0.0/16' }] } })
    expect(fake.network('p-shop_names')).toMatchObject({ IPAM: { Config: [{ Subnet: '172.19.0.0/16' }] } })
    expect(Object.keys(s.api2.endpoints).sort()).toEqual(['p-shop', 'p-shop_names'])
    expect(s.api2.endpoints['p-shop_names']).toMatchObject({ GwPriority: 1 })
    // started again on the old networks put back, once it is on both
    expect(s.api2.State).toBe('running')
    expect(fake.calls.filter((c) => c.startsWith('start'))).toEqual(['start shop-api-2'])
    expect(fake.calls.indexOf('start shop-api-2')).toBeGreaterThan(
      fake.calls.indexOf('connect shop-api-2 p-shop_names'),
    )
    expect([s.api1.State, s.db1.State]).toEqual(['exited', 'exited'])
    expect(markers()).toEqual([])
    expect(listAudit(db, 1)[0]).toMatchObject({
      action: 'network.recreate_failed',
      detail: expect.stringContaining('put back as they were at the next start; started again shop-api-2'),
    })
    expect((await api.projects.network({ id: s.pid })).state.state).toBe('differs')
  })

  it('rolls back a forward marker whose block Docker now refuses', async () => {
    const s = await cutShort()
    fake.createErrors.set('p-shop', dockerError(403, 'Pool overlaps with other one on this address space'))
    s.api2.State = 'exited'
    await resumeNetworkRecreates(app)
    expect(fake.network('p-shop')).toMatchObject({ IPAM: { Config: [{ Subnet: '172.18.0.0/16' }] } })
    expect(s.db1.endpoints['p-shop']).toMatchObject({ NetworkID: fake.network('p-shop')?.Id })
    // what ran is started again on the old networks, as after a forward that went through
    expect(s.api2.State).toBe('running')
    expect(markers()).toEqual([])
    expect(listAudit(db, 1)[0]?.detail).toContain('Pool overlaps with other one on this address space')
    expect(listAudit(db, 1)[0]?.detail).toContain(
      'put back as they were at the next start; started again shop-api-2',
    )
  })

  it('lists the containers it left off the networks, and Recreate network puts them back now', async () => {
    const s = await cutShort()
    // neither network is there, nor is any container on one: the preview lists the marker's containers
    const preview = await api.networks.recreatePreview({ kind: 'project', id: s.pid })
    expect(preview).toMatchObject({ unfinished: true, refusals: [], halves: NEW })
    expect(preview.containers.map((c) => [c.name, c.ours, c.service, c.state, c.ip, c.namesIp])).toEqual([
      ['shop-api-1', true, 'shop/api', 'exited', null, null],
      ['shop-api-2', true, 'shop/api', 'running', null, null],
      ['shop-db-1', true, 'shop/db', 'exited', null, null],
    ])
    // their services count as for any recreate: one busy refuses it (held here by another exclusive hold)
    const held = gate()
    const holding = engine.exclusive([s.db.id], () => held.wait)
    expect((await api.networks.recreatePreview({ kind: 'project', id: s.pid })).refusals).toEqual([
      'shop/db is deploying or busy: try again once it is done',
    ])
    held.open()
    await holding
    // and it puts every container back on the networks it was on, with its aliases and priorities
    const result = await api.networks.recreate({ kind: 'project', id: s.pid })
    expect(result.containers).toEqual(['shop-api-1', 'shop-api-2', 'shop-db-1'])
    expect(result.state.state).toBe('in-sync')
    expect(fake.network('p-shop')).toMatchObject({ IPAM: { Config: [{ Subnet: NEW.containers }] } })
    expect(fake.network('p-shop_names')).toMatchObject({ IPAM: { Config: [{ Subnet: NEW.names }] } })
    expect(s.api2.endpoints['p-shop']).toMatchObject({
      NetworkID: fake.network('p-shop')?.Id,
      Aliases: ['api', 'api.shop.internal'],
    })
    expect(s.api2.endpoints['p-shop']?.GwPriority).toBeUndefined()
    expect(s.api2.endpoints['p-shop_names']).toMatchObject({
      NetworkID: fake.network('p-shop_names')?.Id,
      Aliases: ['api', 'api.shop.internal'],
      GwPriority: 1,
    })
    expect(Object.keys(s.api1.endpoints)).toEqual(['p-shop'])
    expect(s.db1.endpoints['p-shop']).toMatchObject({ NetworkID: fake.network('p-shop')?.Id })
    expect(markers()).toEqual([])
    expect(listAudit(db, 1)[0]).toMatchObject({
      action: 'network.recreate',
      target: 'shop',
      detail: expect.stringContaining('containers shop-api-1, shop-api-2, shop-db-1'),
    })
  })

  /** The marker's containers, as it holds them: name, whether each ran when the recreate began. */
  const markedRunning = () =>
    (
      JSON.parse(db.get<{ c: string }>('SELECT containers AS c FROM network_recreates')?.c ?? '[]') as {
        name: string
        running: boolean
      }[]
    ).map((c) => [c.name, c.running])

  /** Sets what the marker says of whether these containers ran, as a stop of another moment would have left it. */
  function markRunning(names: string[]) {
    const row = db.get<{ c: string }>('SELECT containers AS c FROM network_recreates')
    const list = JSON.parse(row?.c ?? '[]') as { name: string; running: boolean }[]
    for (const c of list) if (names.includes(c.name)) c.running = true
    db.run('UPDATE network_recreates SET containers = :c', { c: JSON.stringify(list) })
  }

  it('starts again what ran when the recreate began, once the networks are back after a reboot', async () => {
    const s = await cutShort()
    // the marker says what ran: the api's active container; its older one and the db's were stopped
    expect(markedRunning()).toEqual([
      ['shop-api-1', false],
      ['shop-api-2', true],
      ['shop-db-1', false],
    ])
    // the host restarts in the middle: Docker stops every container, and cannot start the api's again (its restart
    // policy says to) while its networks are missing. A container someone else created, which a marker could name
    // too, is stopped as well
    s.api2.State = 'exited'
    const stranger: FakeContainer = {
      Id: newDockerId(),
      Name: 'stranger',
      State: 'exited',
      StartedAt: 'x',
      Labels: { 'com.example.app': 'other' },
      endpoints: {},
    }
    fake.containers.push(stranger)
    const row = db.get<{ c: string }>('SELECT containers AS c FROM network_recreates')
    db.run('UPDATE network_recreates SET containers = :c', {
      c: JSON.stringify([
        ...JSON.parse(row?.c ?? '[]'),
        { id: stranger.Id, name: 'stranger', networks: {}, running: true },
      ]),
    })
    fake.calls.length = 0

    await resumeNetworkRecreates(app)
    expect(s.api2.State).toBe('running')
    expect(Object.keys(s.api2.endpoints).sort()).toEqual(['p-shop', 'p-shop_names'])
    // once it is back on both networks, so it starts on the new ones
    expect(fake.calls.filter((c) => c.startsWith('start'))).toEqual(['start shop-api-2'])
    expect(fake.calls.indexOf('start shop-api-2')).toBeGreaterThan(
      fake.calls.indexOf('connect shop-api-2 p-shop_names'),
    )
    // what was stopped before stays stopped, and so does what Space station did not create
    expect([s.api1.State, s.db1.State, stranger.State]).toEqual(['exited', 'exited', 'exited'])
    expect(markers()).toEqual([])
    expect(listAudit(db, 1)[0]).toMatchObject({
      action: 'network.recreate',
      detail: expect.stringContaining('finished at the next start; started again shop-api-2'),
    })
  })

  it("Recreate network starts them too, but never a stopped service's container or one that is not active", async () => {
    const s = await cutShort()
    s.api2.State = 'exited'
    // as if each had run: the api's older container (not its active one) and the db's, whose service was stopped since
    markRunning(['shop-api-1', 'shop-db-1'])
    db.run("UPDATE services SET desired_state = 'stopped' WHERE id = :id", { id: s.db.id })
    fake.calls.length = 0

    // the recreate that finishes it keeps what the marker says ran: the api's container is stopped now. It answers
    // what it started, for the toast
    expect(await api.networks.recreate({ kind: 'project', id: s.pid })).toMatchObject({
      containers: ['shop-api-1', 'shop-api-2', 'shop-db-1'],
      started: ['shop-api-2'],
      notStarted: [],
    })
    expect(fake.calls.filter((c) => c.startsWith('start'))).toEqual(['start shop-api-2'])
    expect([s.api1.State, s.api2.State, s.db1.State]).toEqual(['exited', 'running', 'exited'])
    expect(listAudit(db, 1)[0]?.detail).toContain('started again shop-api-2')

    // a recreate where nothing stopped starts nothing
    db.run('UPDATE projects SET network = :n', { n: JSON.stringify({ subnet: '10.43.0.0/24' }) })
    fake.calls.length = 0
    expect(await api.networks.recreate({ kind: 'project', id: s.pid })).toMatchObject({
      started: [],
      notStarted: [],
    })
    expect(fake.calls.filter((c) => c.startsWith('start'))).toEqual([])
    expect(listAudit(db, 1)[0]?.detail).not.toContain('started again')
  })

  /** Makes Docker refuse to start any container, as a host port taken since would (`why` is called first). */
  function refuseStarts(why = () => dockerError(500, 'port is already allocated')): () => void {
    const start = fake.getContainer.bind(fake)
    fake.getContainer = (id: string) => ({
      ...start(id),
      start: async () => {
        throw why()
      },
    })
    return () => {
      fake.getContainer = start
    }
  }

  it('Recreate network answers a container Docker will not start, and the toast warns of it', async () => {
    const s = await cutShort()
    s.api2.State = 'exited'
    const restore = refuseStarts()
    const noted = vi.spyOn(states, 'startRefused')
    try {
      const r = await api.networks.recreate({ kind: 'project', id: s.pid })
      expect(r).toMatchObject({ started: [], notStarted: ['shop-api-2: port is already allocated'] })
      // no event tells of it: its service's page says why, with Docker's answer
      expect(noted).toHaveBeenCalledExactlyOnceWith(
        s.api2.Id,
        expect.objectContaining({ statusCode: 500, message: 'port is already allocated' }),
      )
      expect(recreatedText(r)).toEqual({
        title: 'Network recreated, but a container did not start',
        description:
          '3 containers reconnected in place: shop-api-1, shop-api-2, shop-db-1. Could not start shop-api-2: port is already allocated.',
        warning: true,
      })
    } finally {
      noted.mockRestore()
      restore()
    }
    expect(s.api2.State).toBe('exited')
  })

  it('reports a container that cannot start as another network of it is gone', async () => {
    const s = await cutShort()
    s.api2.State = 'exited'
    // a shared network it is on was pruned: Docker answers the start with 404 while the container is still there
    const restore = refuseStarts(() => dockerError(404, 'network s-data not found'))
    try {
      expect(await api.networks.recreate({ kind: 'project', id: s.pid })).toMatchObject({
        started: [],
        notStarted: ['shop-api-2: network s-data not found'],
      })
    } finally {
      restore()
    }
    expect(listAudit(db, 1)[0]?.detail).toContain('could not start shop-api-2: network s-data not found')
  })

  it('has nothing to report of a container removed just before its start', async () => {
    const s = await cutShort()
    s.api2.State = 'exited'
    const restore = refuseStarts(() => {
      fake.containers = fake.containers.filter((c) => c !== s.api2)
      return dockerError(404, `No such container: ${s.api2.Id}`)
    })
    try {
      expect(await api.networks.recreate({ kind: 'project', id: s.pid })).toMatchObject({
        started: [],
        notStarted: [],
      })
    } finally {
      restore()
    }
  })

  it("Recreate network's error, when it puts the networks back, says what it could not start", async () => {
    const s = await cutShort()
    s.api2.State = 'exited'
    fake.createErrors.set('p-shop', dockerError(403, 'Pool overlaps with other one on this address space'))
    const restore = refuseStarts()
    try {
      await expect(api.networks.recreate({ kind: 'project', id: s.pid })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringMatching(
          /Pool overlaps with other one on this address space[\s\S]*\nCould not start: shop-api-2: port is already allocated$/,
        ),
      })
    } finally {
      restore()
    }
    expect(s.api2.State).toBe('exited')
    expect(markers()).toEqual([])
  })

  it('reports a container Docker will not start, and still clears the marker', async () => {
    const s = await cutShort()
    s.api2.State = 'exited'
    const start = fake.getContainer.bind(fake)
    fake.getContainer = (id: string) => {
      const c = start(id)
      return {
        ...c,
        start: async () => {
          throw dockerError(500, 'driver failed programming external connectivity: port is already allocated')
        },
      }
    }
    try {
      await resumeNetworkRecreates(app)
    } finally {
      fake.getContainer = start
    }
    expect(s.api2.State).toBe('exited')
    expect(markers()).toEqual([])
    expect(warnings).toContain('cannot start containers again after a network recreate')
    expect(listAudit(db, 1)[0]?.detail).toContain(
      'could not start shop-api-2: driver failed programming external connectivity: port is already allocated',
    )
  })

  it('is forgotten with its project', async () => {
    const s = await cutShort()
    await api.projects.delete({ id: s.pid, deleteServices: true, confirm: 'shop' })
    expect(markers()).toEqual([])
  })

  it('applies the settings saved since it began, with their addresses on the networks as labels', async () => {
    const s = await cutShort()
    // saved while it was left unfinished: the next start applies these, not those of when it began
    await api.projects.setNetwork({ id: s.pid, settings: { subnet: '10.43.0.0/24' } })
    await resumeNetworkRecreates(app)
    expect(fake.network('p-shop')).toMatchObject({
      IPAM: { Config: [{ Subnet: '10.43.0.0/25' }] },
      Labels: { [LABEL.project]: 'shop', [LABEL.subnet]: '10.43.0.0/25' },
    })
    expect(fake.network('p-shop')?.Labels).not.toHaveProperty(LABEL.gateway)
    expect(fake.network('p-shop_names')).toMatchObject({
      IPAM: { Config: [{ Subnet: '10.43.0.128/25' }] },
      Labels: { [LABEL.subnet]: '10.43.0.128/25' },
    })
    expect(Object.keys(s.api2.endpoints).sort()).toEqual(['p-shop', 'p-shop_names'])
    expect(markers()).toEqual([])
    expect(listAudit(db, 1)[0]?.detail).toContain('p-shop 172.18.0.0/16 → 10.43.0.0/25')
    expect((await api.projects.network({ id: s.pid })).state).toMatchObject({ state: 'in-sync' })
  })

  it('applies the settings it began with when those saved since cannot be read, rather than leave them missing', async () => {
    const s = await cutShort()
    db.run("UPDATE projects SET network = '{bad' WHERE id = :id", { id: s.pid })
    await resumeNetworkRecreates(app)
    expect(fake.network('p-shop')).toMatchObject({ IPAM: { Config: [{ Subnet: NEW.containers }] } })
    expect(fake.network('p-shop_names')).toMatchObject({ IPAM: { Config: [{ Subnet: NEW.names }] } })
    expect(Object.keys(s.api2.endpoints).sort()).toEqual(['p-shop', 'p-shop_names'])
    expect(Object.keys(s.db1.endpoints).sort()).toEqual(['p-shop', 'p-shop_names'])
    expect(markers()).toEqual([])
    expect(warnings).toContain(
      'the network settings cannot be read: the unfinished recreate applies those it began with',
    )
  })

  it("a project delete while it runs waits for it, then leaves neither the marker nor the project's networks", async () => {
    const s = await cutShort()
    const creating = gate()
    fake.createGate = creating.wait
    const resuming = resumeNetworkRecreates(app)
    for (let i = 0; i < 50 && !fake.calls.includes('create p-shop'); i++)
      await new Promise((r) => setTimeout(r, 2))
    // the delete removes the services (the resume finds their containers gone), then waits for the network locks
    const deleting = api.projects.delete({ id: s.pid, deleteServices: true, confirm: 'shop' })
    for (let i = 0; i < 50 && db.get("SELECT 1 AS x FROM projects WHERE slug = 'shop'"); i++)
      await new Promise((r) => setTimeout(r, 2))
    expect(db.get("SELECT 1 AS x FROM projects WHERE slug = 'shop'")).toBeUndefined()
    fake.createGate = null
    creating.open()
    await resuming
    await deleting
    // what the resume created again went with the project, and so did its marker
    expect(fake.network('p-shop')).toBeUndefined()
    expect(fake.network('p-shop_names')).toBeUndefined()
    expect(markers()).toEqual([])
    expect(fake.calls).toContain('remove p-shop')
  })

  it('finds the marker gone when a delete held the locks first', async () => {
    await cutShort()
    fake.calls.length = 0
    let resuming: Promise<void> = Promise.resolve()
    await withNetworkLocks(['p-shop', 'p-shop_names'], async () => {
      // it reads the marker at once, then waits for the locks
      resuming = resumeNetworkRecreates(app)
      await new Promise((r) => setTimeout(r, 5))
      // meanwhile a delete of the project, under those locks, forgets it
      db.run('DELETE FROM network_recreates')
    })
    await resuming
    expect(fake.calls.filter((c) => c.startsWith('create'))).toEqual([])
  })

  it('drops the marker of a project that is gone, creating nothing', async () => {
    // a stop between the delete of the project's row and of its marker
    const s = await cutShort()
    db.run('DELETE FROM deployments')
    db.run('DELETE FROM services')
    db.run('DELETE FROM projects WHERE id = :id', { id: s.pid })
    fake.calls.length = 0
    await resumeNetworkRecreates(app)
    expect(fake.calls.filter((c) => c.startsWith('create'))).toEqual([])
    expect(markers()).toEqual([])
    expect(warnings).toContain('dropped the unfinished recreate of a network whose record is gone')
  })
})

describe('the dialog (apps/web/src/lib/network-settings.ts)', () => {
  it('offers a recreate when the networks differ or one did not finish, not while one runs, and says what it does', () => {
    expect(canRecreate('differs', false)).toBe(true)
    expect(canRecreate('in-sync', true)).toBe(true)
    for (const state of ['in-sync', 'not-created', 'foreign', 'unknown'] as const)
      expect(canRecreate(state, false)).toBe(false)
    expect(canRecreate('differs', false, true)).toBe(false)
    expect(canRecreate('differs', true, true)).toBe(false)
    // the next start goes forward first (drive() leaves the marker so), as the note says
    expect(UNFINISHED_TEXT).toMatch(
      /tries it again at its next start, and puts the old networks back if that fails/,
    )
    // what it does in one line, the containers counted; the restarts it may need after all, folded away
    expect(recreateSummary(3)).toBe(
      'Reconnects 3 containers in place, each with a new address. Nothing restarts. Open connections over these networks drop.',
    )
    expect(recreateSummary(1)).toBe(
      'Reconnects 1 container in place, with a new address. Nothing restarts. Open connections over these networks drop.',
    )
    expect(recreateSummary(0)).toBe('No container is on these networks, so none is reconnected.')
    // finishing one a restart cut short starts again what ran when it began (startAgain)
    expect(recreateSummary(2, true)).toBe(
      'Reconnects 2 containers in place, each with a new address. Nothing restarts. Containers that were running when it began are started again. Open connections over these networks drop.',
    )
    expect(recreateSummary(0, true)).toMatch(/started again\.$/)
    expect(RECREATE_CAVEATS.join(' ')).toMatch(/may need a restart/)
    expect(RECREATE_CAVEATS.join(' ')).toMatch(/until its service restarts/)
    expect(
      recreateContainerText({
        ours: true,
        service: 'shop/api',
        state: 'running',
        ip: '172.18.0.2',
        namesIp: '172.19.0.2',
      }),
    ).toBe('shop/api · running · 172.18.0.2 · private names 172.19.0.2')
    expect(
      recreateContainerText({ ours: true, service: null, state: 'exited', ip: null, namesIp: null }),
    ).toBe('a container of Space station · stopped')
    expect(
      recreateContainerText({
        ours: false,
        service: null,
        state: 'running',
        ip: '172.18.0.9',
        namesIp: null,
      }),
    ).toBe('not created by Space station · running · 172.18.0.9')
    // the states as the refusals name them
    expect(
      ['running', 'paused', 'restarting', 'created', 'exited', 'removing', 'dead'].map(containerStateText),
    ).toEqual([
      'running',
      'paused',
      'restarting',
      'never started',
      'stopped',
      'being removed',
      'being removed',
    ])
    expect(recreatedText({ containers: ['shop-api-2', 'shop-db-1'], started: [], notStarted: [] })).toEqual({
      title: 'Network recreated',
      description: '2 containers reconnected in place: shop-api-2, shop-db-1.',
      warning: false,
    })
    expect(recreatedText({ containers: [], started: [], notStarted: [] }).description).toBe(
      'No container was on it.',
    )
    // finishing one a restart cut short: what it started again, and what Docker would not start
    expect(
      recreatedText({
        containers: ['shop-api-2', 'shop-db-1', 'shop-web-1'],
        started: ['shop-api-2'],
        notStarted: ['shop-db-1: port is already allocated', 'shop-web-1: no such image'],
      }),
    ).toEqual({
      title: 'Network recreated, but 2 containers did not start',
      description:
        '3 containers reconnected in place: shop-api-2, shop-db-1, shop-web-1. Started again: shop-api-2. Could not start shop-db-1: port is already allocated; shop-web-1: no such image.',
      warning: true,
    })
  })
})
