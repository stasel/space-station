import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type ServiceSpec } from '@space-station/shared'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { EDGE_NETWORK, INTERNAL_NETWORK } from '#/core/naming.ts'
import { storeSpec } from '#/core/specs.ts'
import { listAudit } from '#/db/audit.ts'
import { migrate } from '#/db/migrate.ts'
import { Db } from '#/db/sqlite.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import { ensureNetwork } from '#/engine/infra.ts'
import { withProjectLocks } from '#/engine/locks.ts'
import { networkSettingsFor } from '#/engine/networks.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'
import {
  dockerAddressesText,
  draftChanged,
  draftOf,
  draftProblems,
  fieldProblems,
  halvesText,
  hasErrors,
  saveDisabled,
  savedText,
  settingsOf,
  stateMark,
  stateText,
} from '../../../web/src/lib/network-settings.ts'
import { usageMark } from '../../../web/src/lib/usage.ts'

// A network's address settings (engine/networks.ts): saved freely before Docker has the networks, which the first
// deploy then creates with the two halves of the block; once they exist a change is stored but pending, and Docker
// keeps their addresses (nothing is recreated here), the other network of the pair created later included. A save
// and a deploy's create never cross. What is wrong with settings beyond their own rules (overlaps with Docker's
// networks and other settings, the LAN IP), who is on a network, and whether Docker matches the settings. The
// migration that adds the settings, on a database of the version before. A throwaway database and a fake Docker.

const INSTANCE = 'network-settings-test'
type Labels = Record<string, string>
const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })

interface FakeNetwork {
  Labels: Labels | null
  Internal: boolean
  IPAM: { Config: { Subnet?: string; Gateway?: string; IPRange?: string }[] }
}

interface FakeContainer {
  Id: string
  Names: string[]
  State: string
  Labels: Labels
  /** By network name: the container's address there ('' while stopped). */
  networks: Record<string, string>
  /** Docker's NetworkMode: the project network, or `host`. */
  mode?: string
}

/** A gate: `wait` resolves once `open` is called. */
function gate() {
  let open!: () => void
  const wait = new Promise<void>((r) => {
    open = r
  })
  return { wait, open }
}

class FakeDocker {
  calls: string[] = []
  /** The reads asked, by method: calls lists only what changes Docker. */
  reads: string[] = []
  networks = new Map<string, FakeNetwork>()
  containers: FakeContainer[] = []
  /** Held before a create and before a list of the networks answers, when set. */
  createGate: Promise<void> | null = null
  listGate: Promise<void> | null = null
  /** What the next create throws, when set. */
  createError: Error | null = null
  /** The daemon's `default-address-pools` as `docker info` gives them; none: Docker's own defaults apply. */
  pools: { Base: string; Size: number }[] | undefined = undefined
  /** What info() throws, when set. */
  infoError: Error | null = null
  /** Where Docker would put a network that does not say: the next of 172.18–31.0.0/16. */
  #next = 18

  getNetwork(name: string) {
    return {
      inspect: async () => {
        const n = this.networks.get(name)
        if (!n) throw dockerError(404, `network ${name} not found`)
        return { Name: name, ...n }
      },
      remove: async () => {
        this.calls.push(`remove ${name}`)
      },
    }
  }

  async listNetworks() {
    this.reads.push('listNetworks')
    await this.listGate
    return [...this.networks].map(([Name, n]) => ({ Name, ...n }))
  }

  async createNetwork(o: {
    Name: string
    Labels: Labels
    Internal: boolean
    IPAM?: { Driver: string; Config: { Subnet: string; Gateway?: string; IPRange?: string }[] }
  }) {
    this.calls.push(`create ${o.Name}`)
    await this.createGate
    const err = this.createError
    this.createError = null
    if (err) throw err
    const config = o.IPAM?.Config[0]
    const picked = `172.${this.#next++}.0.0/16`
    this.networks.set(o.Name, {
      Labels: o.Labels,
      Internal: o.Internal,
      IPAM: {
        Config: [
          config
            ? { Gateway: config.Gateway ?? config.Subnet.replace(/0\/\d+$/, '1'), ...config }
            : { Subnet: picked, Gateway: picked.replace(/0\/16$/, '1') },
        ],
      },
    })
    return { id: o.Name, options: o }
  }

  async info() {
    this.reads.push('info')
    if (this.infoError) throw this.infoError
    return { ServerVersion: '28.0.0', ...(this.pools ? { DefaultAddressPools: this.pools } : {}) }
  }

  /** As Docker filters: a container on any of the networks, carrying every one of the labels (`key=value`). */
  async listContainers(opts: { all?: boolean; filters?: { network?: string[]; label?: string[] } }) {
    this.reads.push('listContainers')
    const networks = opts.filters?.network
    const labels = (opts.filters?.label ?? []).map((l) => l.split('=') as [string, string])
    return this.containers
      .filter(
        (c) =>
          (opts.all || c.State === 'running') &&
          (!networks || networks.some((n) => n in c.networks)) &&
          labels.every(([k, v]) => c.Labels[k] === v),
      )
      .map((c) => ({
        Id: c.Id,
        Names: c.Names,
        State: c.State,
        Labels: c.Labels,
        HostConfig: { NetworkMode: c.mode ?? Object.keys(c.networks)[0] ?? 'bridge' },
        NetworkSettings: {
          Networks: Object.fromEntries(Object.entries(c.networks).map(([n, ip]) => [n, { IPAddress: ip }])),
        },
      }))
  }
}

const silent = () => {}
const log = { info: silent, warn: silent, error: silent, debug: silent, trace: silent, fatal: silent }
;(log as Record<string, unknown>).child = () => log
const dir = mkdtempSync(join(tmpdir(), 'panel-network-settings-'))
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), log as never)
const db = new Db(join(dir, 'space-station.db'))
const box = new SecretBox(randomBytes(32))
const holder = new DockerHolder()
const changes: string[] = []
let lanIp = ''
/** The status and active container the engine reports, by service id. */
const statuses = new Map<string, { status: string; container: string | null }>()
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
  settings: { get: (key: string) => (key === 'serverLanIp' ? lanIp : null) },
  docker: holder,
  instanceId: INSTANCE,
  engine: {
    status: (svc: { id: string }) => {
      const s = statuses.get(svc.id)
      return { status: s?.status ?? 'new', active: s?.container ? { container_id: s.container } : null }
    },
  },
} as unknown as App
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
  statuses.clear()
  lanIp = ''
  db.run('DELETE FROM deployments')
  db.run('DELETE FROM services')
  db.run('DELETE FROM projects')
  db.run('DELETE FROM networks')
})

let clock = 1
function project(slug: string): string {
  const id = `prj_${slug.padEnd(8, '0')}`
  db.run('INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES (:id, :slug, :slug, :t, :t)', {
    id,
    slug,
    t: clock++,
  })
  return id
}

const spec = (shared: string[] = [], mode: 'bridge' | 'host' = 'bridge'): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'busybox:1.37' }),
  networking: { mode, shared: mode === 'host' ? [] : shared },
})

function service(projectId: string, slug: string, o: { spec?: ServiceSpec; draft?: ServiceSpec }): string {
  const id = `svc_${slug.padEnd(8, '0')}`
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, draft, created_at, updated_at)
     VALUES (:id, :p, :slug, :slug, :spec, :draft, :t, :t)`,
    {
      id,
      p: projectId,
      slug,
      spec: o.spec ? storeSpec(box, o.spec) : null,
      draft: o.draft ? storeSpec(box, o.draft) : null,
      t: clock++,
    },
  )
  return id
}

/** A network Docker has, made by this install unless `labels` says otherwise. */
function dockerNetwork(name: string, subnet: string, o: { labels?: Labels | null; internal?: boolean } = {}) {
  fake.networks.set(name, {
    Labels: o.labels === undefined ? { ...baseLabels(INSTANCE, 'network'), [LABEL.network]: name } : o.labels,
    Internal: o.internal ?? false,
    IPAM: { Config: [{ Subnet: subnet, Gateway: subnet.replace(/0\/\d+$/, '1') }] },
  })
}

const created = (name: string) => fake.networks.get(name)

describe('a project network', () => {
  it('saves a subnet before its networks exist; the first deploy creates both halves', async () => {
    const id = project('shop')
    const saved = await api.projects.setNetwork({
      id,
      settings: { subnet: ' 10.20.0.0/24', gateway: '10.20.0.1' },
    })
    expect(saved).toMatchObject({
      outcome: 'saved',
      settings: { subnet: '10.20.0.0/24', gateway: '10.20.0.1' },
      state: { state: 'not-created', differences: [] },
      warnings: [],
    })
    expect(changes).toEqual(['networks'])
    expect(listAudit(db, 1)[0]).toMatchObject({
      action: 'project.network',
      target: 'shop',
      detail: "subnet Docker's choice → 10.20.0.0/24; gateway Docker's choice → 10.20.0.1",
    })

    // what a deploy and the activation of its container do
    await ensureNetwork(app, 'p-shop', { [LABEL.project]: 'shop' })
    await ensureNetwork(app, 'p-shop_names', { [LABEL.project]: 'shop' })
    expect(created('p-shop')).toMatchObject({
      Internal: false,
      IPAM: { Config: [{ Subnet: '10.20.0.0/25', Gateway: '10.20.0.1' }] },
    })
    expect(created('p-shop_names')).toMatchObject({
      Internal: true,
      IPAM: { Config: [{ Subnet: '10.20.0.128/25' }] },
    })
    const report = await api.projects.network({ id })
    expect(report).toMatchObject({
      settings: { subnet: '10.20.0.0/24', gateway: '10.20.0.1' },
      halves: { containers: '10.20.0.0/25', names: '10.20.0.128/25' },
      dockerNames: { network: 'p-shop', names: 'p-shop_names' },
      state: { state: 'in-sync', differences: [] },
    })
    expect(report.state.docker.network).toMatchObject({ subnet: '10.20.0.0/25', gateway: '10.20.0.1' })
  })

  it('creates a network without settings as before: Docker picks its addresses, and only the twin is internal', async () => {
    project('shop')
    const options: unknown[] = []
    const create = fake.createNetwork.bind(fake)
    fake.createNetwork = async (o) => {
      options.push(o)
      return create(o)
    }
    await ensureNetwork(app, 'p-shop')
    await ensureNetwork(app, 'p-shop_names')
    await ensureNetwork(app, EDGE_NETWORK)
    for (const o of options) expect(o).not.toHaveProperty('IPAM')
    expect(options.map((o) => (o as { Internal: boolean }).Internal)).toEqual([false, true, false])
    // a network of a project or shared network nobody has a record of, and Space station's own
    for (const name of ['p-gone', 's-gone_names', EDGE_NETWORK, INTERNAL_NETWORK])
      expect(networkSettingsFor(app, name)).toEqual({
        ipam: null,
        internal: name.endsWith('_names'),
        pair: null,
      })
  })

  it('stores a change once the networks exist, but Docker keeps their addresses: pending, nothing recreated', async () => {
    const id = project('shop')
    dockerNetwork('p-shop', '172.18.0.0/16')
    dockerNetwork('p-shop_names', '172.19.0.0/16', { internal: true })
    // Docker's own choice is what no settings ask for
    expect((await api.projects.network({ id })).state).toMatchObject({ state: 'in-sync', differences: [] })

    const saved = await api.projects.setNetwork({ id, settings: { subnet: '10.20.0.0/24' } })
    expect(saved.outcome).toBe('pending')
    expect(saved.state).toMatchObject({
      state: 'differs',
      differences: [
        'p-shop: Docker has the subnet 172.18.0.0/16, the settings 10.20.0.0/25',
        'p-shop_names: Docker has the subnet 172.19.0.0/16, the settings 10.20.0.128/25',
      ],
    })
    // stored, and nothing in Docker changed
    expect((await api.projects.network({ id })).settings).toEqual({ subnet: '10.20.0.0/24' })
    expect(fake.calls).toEqual([])
    expect(created('p-shop')?.IPAM.Config[0]?.Subnet).toBe('172.18.0.0/16')
    // a deploy uses the network as it is
    await ensureNetwork(app, 'p-shop')
    expect(fake.calls).toEqual([])
    expect(listAudit(db, 1)[0]?.detail).toBe(
      "subnet Docker's choice → 10.20.0.0/24; not applied yet: the Docker networks exist with other addresses",
    )
    // the same settings again change nothing
    changes.length = 0
    expect((await api.projects.setNetwork({ id, settings: { subnet: '10.20.0.0/24' } })).outcome).toBe(
      'unchanged',
    )
    expect(changes).toEqual([])
  })

  it('reads a subnet or gateway cleared after the networks were created as differing, to recreate', async () => {
    const id = project('shop')
    await api.projects.setNetwork({ id, settings: { subnet: '10.20.0.0/24', gateway: '10.20.0.5' } })
    await ensureNetwork(app, 'p-shop', { [LABEL.project]: 'shop' })
    await ensureNetwork(app, 'p-shop_names', { [LABEL.project]: 'shop' })
    // the networks say what their settings gave Docker: Docker reports what it picked just the same
    expect(created('p-shop')?.Labels).toMatchObject({
      [LABEL.subnet]: '10.20.0.0/25',
      [LABEL.gateway]: '10.20.0.5',
    })
    expect(created('p-shop_names')?.Labels).toMatchObject({ [LABEL.subnet]: '10.20.0.128/25' })
    expect(created('p-shop_names')?.Labels).not.toHaveProperty(LABEL.gateway)

    // the gateway left out: the first address, which Docker does not have
    const noGateway = await api.projects.setNetwork({ id, settings: { subnet: '10.20.0.0/24' } })
    expect(noGateway).toMatchObject({
      outcome: 'pending',
      state: {
        state: 'differs',
        differences: [
          'p-shop: Docker has the gateway 10.20.0.5 of earlier settings, the settings the first address, 10.20.0.1',
        ],
      },
    })
    // the subnet left out: Docker picks, which it did not
    const noSubnet = await api.projects.setNetwork({ id, settings: {} })
    expect(noSubnet).toMatchObject({
      outcome: 'pending',
      state: {
        state: 'differs',
        differences: [
          'p-shop: Docker has the subnet 10.20.0.0/25 of earlier settings, the settings leave it to Docker',
          'p-shop_names: Docker has the subnet 10.20.0.128/25 of earlier settings, the settings leave it to Docker',
        ],
      },
    })
    // and a gateway given as the first address is none to change once the settings leave it out
    await api.projects.setNetwork({ id, settings: { subnet: '10.20.0.0/24', gateway: '10.20.0.1' } })
    fake.networks.clear()
    await ensureNetwork(app, 'p-shop', { [LABEL.project]: 'shop' })
    await ensureNetwork(app, 'p-shop_names', { [LABEL.project]: 'shop' })
    expect((await api.projects.setNetwork({ id, settings: { subnet: '10.20.0.0/24' } })).state).toMatchObject(
      {
        state: 'in-sync',
        differences: [],
      },
    )
  })

  it('refuses settings against their rules, an overlap or the LAN IP, each problem on a line', async () => {
    const id = project('shop')
    const other = project('blog')
    await api.projects.setNetwork({ id: other, settings: { subnet: '10.30.0.0/16' } })
    networkOf('blog-net', '10.40.0.0/16')
    dockerNetwork('bridge', '172.17.0.0/16', { labels: {} })
    const refused = (subnet: string, gateway?: string) =>
      api.projects.setNetwork({ id, settings: { subnet, gateway } })
    await expect(refused('10.20.0.5/24', '10.20.0.200')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: '10.20.0.5/24 does not start at the first address of its block: use 10.20.0.0/24',
    })
    await expect(refused('10.20.0.0/24', '10.20.0.200')).rejects.toThrow(
      "Use an address of the containers' half, 10.20.0.0/25",
    )
    await expect(refused('10.30.4.0/24')).rejects.toThrow(
      'Overlaps the addresses of the project blog (10.30.0.0/16)',
    )
    await expect(refused('10.0.0.0/8')).rejects.toThrow(
      'Overlaps the addresses of the project blog (10.30.0.0/16)\nOverlaps the addresses of the shared network blog-net (10.40.0.0/16)',
    )
    await expect(refused('172.17.0.0/24')).rejects.toThrow(
      'Overlaps the Docker network bridge (172.17.0.0/16), which Space station did not create',
    )
    lanIp = '192.168.1.10'
    await expect(refused('192.168.0.0/16')).rejects.toThrow(
      "Holds the server's LAN IP 192.168.1.10: the server would send traffic for it to this network instead of your LAN",
    )
    // a warning saves, and says so
    expect(await refused('100.64.0.0/24')).toMatchObject({
      outcome: 'saved',
      warnings: [
        'Not inside a private range (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16): containers on this network can no longer reach the internet addresses in it',
      ],
    })
    // the project's own networks are no overlap of its own: here Docker already has the containers' half
    dockerNetwork('p-shop', '10.50.0.0/25')
    expect(await refused('10.50.0.0/24')).toMatchObject({ outcome: 'saved', state: { state: 'in-sync' } })
  })

  it('needs Docker to check a subnet, not to clear one', async () => {
    const id = project('shop')
    await api.projects.setNetwork({ id, settings: { subnet: '10.20.0.0/24' } })
    holder.conn = null
    holder.error = 'connect ENOENT /var/run/docker.sock'
    await expect(api.projects.setNetwork({ id, settings: { subnet: '10.21.0.0/24' } })).rejects.toMatchObject(
      {
        code: 'PRECONDITION_FAILED',
        message:
          "Cannot check the subnet against Docker's networks: Docker is unavailable: connect ENOENT /var/run/docker.sock. Try again once Docker is back.",
      },
    )
    // stored, but Docker could not say whether its networks exist with other addresses: never plain "saved"
    const cleared = await api.projects.setNetwork({ id, settings: { subnet: '' } })
    expect(cleared.outcome).toBe('unchecked')
    expect(cleared.state).toMatchObject({
      state: 'unknown',
      error: 'Docker is unavailable: connect ENOENT /var/run/docker.sock',
    })
    expect(listAudit(db, 1)[0]?.detail).toBe(
      "subnet 10.20.0.0/24 → Docker's choice; not checked against Docker, which could not be asked",
    )
    const report = await api.projects.network({ id })
    expect(report.settings).toEqual({})
    expect(report.state).toMatchObject({
      state: 'unknown',
      error: expect.stringContaining('Docker is unavailable'),
    })
  })
})

describe('the other network of a pair, created later', () => {
  it('gets its half only when the network that exists has the settings already', async () => {
    const id = project('shop')
    await api.projects.setNetwork({ id, settings: { subnet: '10.20.0.0/24' } })
    // the first deploy creates the network; its twin comes when a container is activated
    await ensureNetwork(app, 'p-shop')
    await ensureNetwork(app, 'p-shop_names')
    expect(created('p-shop_names')?.IPAM.Config[0]?.Subnet).toBe('10.20.0.128/25')
    expect((await api.projects.network({ id })).state.state).toBe('in-sync')
  })

  it('keeps a pending change pending: a twin created after it gets addresses Docker picks', async () => {
    const id = project('shop')
    // a first deploy that failed its health gate: the network, Docker's choice, and no twin
    dockerNetwork('p-shop', '172.18.0.0/16')
    const saved = await api.projects.setNetwork({ id, settings: { subnet: '10.20.0.0/24' } })
    expect(saved.outcome).toBe('pending')
    await ensureNetwork(app, 'p-shop_names')
    const twin = created('p-shop_names')
    expect(twin?.Internal).toBe(true)
    expect(twin?.IPAM.Config[0]?.Subnet).not.toBe('10.20.0.128/25')
    expect(twin?.IPAM.Config[0]?.Subnet).toMatch(/^172\./)
    // both differ from the settings, so recreating them applies the change to both at once
    expect((await api.projects.network({ id })).state).toMatchObject({
      state: 'differs',
      differences: [
        'p-shop: Docker has the subnet 172.18.0.0/16, the settings 10.20.0.0/25',
        expect.stringMatching(
          /^p-shop_names: Docker has the subnet 172\.\d+\.0\.0\/16, the settings 10\.20\.0\.128\/25$/,
        ),
      ],
    })
  })

  it('works the other way round: a network created after its twin, with other addresses than the settings', async () => {
    const { id } = await api.networks.create({ slug: 'data' })
    dockerNetwork('s-data_names', '172.19.0.0/16', { internal: true })
    await api.networks.update({ id, settings: { subnet: '10.20.0.0/24', internal: true } })
    await ensureNetwork(app, 's-data')
    // no addresses of the settings, but Internal, which is the network's own
    expect(created('s-data')?.IPAM.Config[0]?.Subnet).toMatch(/^172\./)
    expect(created('s-data')?.Internal).toBe(true)
  })

  it("holds the other network's lock: its create waits for the check", async () => {
    project('shop')
    const g = gate()
    fake.createGate = g.wait
    const network = ensureNetwork(app, 'p-shop')
    await new Promise((r) => setTimeout(r, 10))
    let done = false
    const twin = ensureNetwork(app, 'p-shop_names').finally(() => {
      done = true
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(fake.calls).toEqual(['create p-shop'])
    expect(done).toBe(false)
    g.open()
    await Promise.all([network, twin])
    expect(fake.calls).toEqual(['create p-shop', 'create p-shop_names'])
  })
})

describe('a create that Docker refuses', () => {
  it("says where the addresses are set, and passes Docker's own error on for a network without settings", async () => {
    const shop = project('shop')
    await api.projects.setNetwork({ id: shop, settings: { subnet: '10.20.0.0/24' } })
    fake.createError = dockerError(400, 'Pool overlaps with other one on this address space')
    await expect(ensureNetwork(app, 'p-shop')).rejects.toThrow(
      "Cannot create the network p-shop with the addresses 10.20.0.0/25: Pool overlaps with other one on this address space. Change the subnet in the project's settings.",
    )
    expect(created('p-shop')).toBeUndefined()

    await api.networks.create({ slug: 'data', settings: { subnet: '10.30.0.0/24' } })
    fake.createError = dockerError(400, 'Pool overlaps with other one on this address space')
    await expect(ensureNetwork(app, 's-data_names')).rejects.toThrow(
      'Cannot create the network s-data_names with the addresses 10.30.0.128/25: Pool overlaps with other one on this address space. Change the subnet in its settings on the Networks page.',
    )

    // no settings: Docker's error as it is
    project('blog')
    for (const name of ['p-blog', EDGE_NETWORK]) {
      const refused = dockerError(500, 'could not find an available, non-overlapping IPv4 address pool')
      fake.createError = refused
      await expect(ensureNetwork(app, name)).rejects.toBe(refused)
    }
  })
})

describe('a save and a deploy', () => {
  it('a create that started first finishes first: the save then finds the network and leaves it pending', async () => {
    const id = project('shop')
    const g = gate()
    fake.createGate = g.wait
    const deploy = ensureNetwork(app, 'p-shop')
    await new Promise((r) => setTimeout(r, 10))
    expect(fake.calls).toEqual(['create p-shop'])
    let done = false
    const save = api.projects.setNetwork({ id, settings: { subnet: '10.20.0.0/24' } }).finally(() => {
      done = true
    })
    await new Promise((r) => setTimeout(r, 10))
    // it waits for the create, which uses the settings it read before
    expect(done).toBe(false)
    g.open()
    await deploy
    const saved = await save
    expect(created('p-shop')?.IPAM.Config[0]?.Subnet).toBe('172.18.0.0/16')
    expect(saved.outcome).toBe('pending')
    expect(saved.state.state).toBe('differs')
  })

  it('a save that started first finishes first: the deploy then creates the network with what it saved', async () => {
    const id = project('shop')
    const g = gate()
    fake.listGate = g.wait
    const save = api.projects.setNetwork({ id, settings: { subnet: '10.20.0.0/24' } })
    await new Promise((r) => setTimeout(r, 10))
    const deploy = ensureNetwork(app, 'p-shop')
    await new Promise((r) => setTimeout(r, 10))
    expect(fake.calls).toEqual([])
    g.open()
    expect((await save).outcome).toBe('saved')
    await deploy
    expect(created('p-shop')?.IPAM.Config[0]?.Subnet).toBe('10.20.0.0/25')
  })

  it("a shared network's save waits for the projects that use it", async () => {
    const shop = project('shop')
    service(shop, 'api', { spec: spec(['data']) })
    const { id } = await api.networks.create({ slug: 'data' })
    const g = gate()
    const held = withProjectLocks(shop, () => g.wait)
    let done = false
    const save = api.networks.update({ id, settings: { subnet: '10.20.0.0/24' } }).finally(() => {
      done = true
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(done).toBe(false)
    g.open()
    await held
    expect((await save).saved?.outcome).toBe('saved')
  })
})

/** A shared network's record, with settings. */
function networkOf(slug: string, subnet: string) {
  db.run('INSERT INTO networks (id, slug, settings, created_at) VALUES (:id, :slug, :s, 1)', {
    id: `net_${slug.padEnd(8, '0')}`,
    slug,
    s: JSON.stringify({ subnet }),
  })
}

describe('a shared network', () => {
  it('takes its settings when created; Internal applies to the network, its twin is internal anyway', async () => {
    const { id, warnings } = await api.networks.create({
      slug: 'data',
      description: 'databases',
      settings: { subnet: '10.20.0.0/24', gateway: '10.20.0.1', ipRange: '10.20.0.64/26', internal: true },
    })
    expect(warnings).toEqual([])
    expect(listAudit(db, 1)[0]).toMatchObject({
      action: 'network.create',
      target: 'data',
      detail:
        "subnet Docker's choice → 10.20.0.0/24; gateway Docker's choice → 10.20.0.1; IP range Docker's choice → 10.20.0.64/26; internal on",
    })
    await ensureNetwork(app, 's-data')
    await ensureNetwork(app, 's-data_names')
    expect(created('s-data')).toMatchObject({
      Internal: true,
      IPAM: { Config: [{ Subnet: '10.20.0.0/25', Gateway: '10.20.0.1', IPRange: '10.20.0.64/26' }] },
    })
    expect(created('s-data_names')).toMatchObject({
      Internal: true,
      IPAM: { Config: [{ Subnet: '10.20.0.128/25' }] },
    })
    const [listed] = await api.networks.list()
    expect(listed).toMatchObject({
      id,
      slug: 'data',
      created: true,
      settings: { subnet: '10.20.0.0/24', internal: true },
      halves: { containers: '10.20.0.0/25', names: '10.20.0.128/25' },
      state: { state: 'in-sync' },
    })
    expect(listed).not.toHaveProperty('problems')

    // turning Internal off is stored; Docker keeps the network internal until it is recreated
    const { saved } = await api.networks.update({
      id,
      settings: { subnet: '10.20.0.0/24', gateway: '10.20.0.1', ipRange: '10.20.0.64/26' },
    })
    expect(saved?.state.differences).toEqual(['s-data: internal in Docker, not in the settings'])
    // dropping the IP range too
    const again = await api.networks.update({ id, settings: { subnet: '10.20.0.0/24' } })
    expect(again.saved?.state.differences).toEqual([
      's-data: Docker has the IP range 10.20.0.64/26, the settings none',
      's-data: internal in Docker, not in the settings',
    ])
  })

  it('refuses a taken slug and settings with errors; a description alone changes nothing else', async () => {
    await api.networks.create({ slug: 'data' })
    await expect(api.networks.create({ slug: 'data' })).rejects.toThrow('Network data already exists')
    await expect(
      api.networks.create({ slug: 'cache', settings: { ipRange: '10.20.0.0/26' } }),
    ).rejects.toThrow('Set a subnet first: the IP range is a part of it')
    expect((await api.networks.list()).map((n) => n.slug)).toEqual(['data'])
    const [data] = await api.networks.list()
    changes.length = 0
    expect(await api.networks.update({ id: data?.id ?? '', description: 'shared stores' })).toEqual({
      ok: true,
      saved: null,
    })
    expect(changes).toEqual(['networks'])
    expect((await api.networks.list())[0]).toMatchObject({ description: 'shared stores', settings: {} })
  })

  it('reads a same-named Docker network Space station did not create as taken, and a save says so', async () => {
    const { id } = await api.networks.create({ slug: 'data' })
    dockerNetwork('s-data', '172.30.0.0/16', { labels: null })
    const [listed] = await api.networks.list()
    expect(listed).toMatchObject({
      created: false,
      state: { state: 'foreign', differences: ['s-data is a Docker network Space station did not create'] },
    })
    // its addresses are no overlap of its own, but nothing is pending: deploys that need it fail
    const { saved } = await api.networks.update({ id, settings: { subnet: '172.30.0.0/24' } })
    expect(saved).toMatchObject({ outcome: 'foreign', state: { state: 'foreign' } })
    expect(listAudit(db, 1)[0]?.detail).toBe(
      "subnet Docker's choice → 172.30.0.0/24; a Docker network of its name was not created by Space station",
    )
    await expect(ensureNetwork(app, 's-data')).rejects.toThrow(
      'A Docker network named s-data already exists and was not created by this Space station',
    )
    expect(fake.calls).toEqual([])
  })
})

describe('networks.check', () => {
  it('says what is wrong with settings being typed, leaving out the network being edited', async () => {
    const id = project('shop')
    project('blog')
    await api.projects.setNetwork({ id: 'prj_blog0000', settings: { subnet: '10.30.0.0/24' } })
    dockerNetwork('p-shop', '10.20.0.0/25')
    expect(await api.networks.check({ kind: 'project', id, settings: { subnet: '10.20.0.0/24' } })).toEqual(
      [],
    )
    expect(
      await api.networks.check({ kind: 'project', id, settings: { subnet: '10.30.0.0/23', gateway: 'x' } }),
    ).toEqual([
      {
        field: 'gateway',
        level: 'error',
        message: 'Write the gateway as an IPv4 address, such as 10.20.0.1',
      },
      {
        field: 'subnet',
        level: 'error',
        message: 'Overlaps the addresses of the project blog (10.30.0.0/24)',
      },
    ])
    // a shared network about to be created, by the slug typed so far
    expect(
      (await api.networks.check({ kind: 'shared', slug: 'new', settings: { subnet: '10.20.0.0/24' } })).map(
        (p) => p.message,
      ),
    ).toEqual(['Overlaps the Docker network p-shop (10.20.0.0/25)'])
    // without Docker, a warning says what went unchecked
    holder.conn = null
    holder.error = 'down'
    expect(await api.networks.check({ kind: 'shared', settings: { subnet: '10.21.0.0/24' } })).toEqual([
      {
        field: 'subnet',
        level: 'warning',
        message: "Not checked against Docker's networks: Docker is unavailable: down",
      },
    ])
  })
})

describe('members', () => {
  it('lists the services on the network with their addresses, and the containers that are no member', async () => {
    const shop = project('shop')
    const api1 = service(shop, 'api', { spec: spec() })
    service(shop, 'new', { draft: spec() })
    service(shop, 'vpn', { spec: spec([], 'host') })
    const leaving = service(shop, 'moves', { spec: spec(), draft: spec([], 'host') })
    const gone = 'svc_dropped0'
    statuses.set(api1, { status: 'online', container: 'c-api-2' })
    statuses.set(leaving, { status: 'stopped', container: null })
    dockerNetwork('p-shop', '10.20.0.0/25')
    dockerNetwork('p-shop_names', '10.20.0.128/25', { internal: true })
    const svc = (serviceId: string): Labels => ({
      ...baseLabels(INSTANCE, 'service'),
      [LABEL.serviceId]: serviceId,
    })
    fake.containers = [
      // an earlier deployment of the api, kept stopped: not the one shown
      {
        Id: 'c-api-1',
        Names: ['/shop-api-1'],
        State: 'exited',
        Labels: svc(api1),
        networks: { 'p-shop': '' },
      },
      {
        Id: 'c-api-2',
        Names: ['/shop-api-2'],
        State: 'running',
        Labels: svc(api1),
        networks: { 'p-shop': '10.20.0.2', 'p-shop_names': '10.20.0.130' },
      },
      {
        Id: 'c-moves',
        Names: ['/shop-moves-1'],
        State: 'exited',
        Labels: svc(leaving),
        networks: { 'p-shop': '' },
      },
      // a probe helper: never listed
      {
        Id: 'c-probe',
        Names: ['/probe'],
        State: 'running',
        Labels: baseLabels(INSTANCE, 'probe'),
        networks: { 'p-shop': '10.20.0.9' },
      },
      // someone's own container, and one of a service that is no member
      { Id: 'c-mine', Names: ['/debug'], State: 'running', Labels: {}, networks: { 'p-shop': '10.20.0.3' } },
      {
        Id: 'c-other',
        Names: ['/shop-dropped-1'],
        State: 'running',
        Labels: svc(gone),
        networks: { 'p-shop': '10.20.0.4' },
      },
      // on another network only
      { Id: 'c-blog', Names: ['/blog'], State: 'running', Labels: {}, networks: { 'p-blog': '10.9.0.2' } },
    ]
    const report = await api.projects.network({ id: shop })
    expect(report.members).toEqual([
      {
        serviceId: api1,
        projectSlug: 'shop',
        serviceSlug: 'api',
        name: 'api',
        label: 'shop/api',
        status: 'online',
        via: 'applied',
        leaving: false,
        ip: '10.20.0.2',
        namesIp: '10.20.0.130',
      },
      expect.objectContaining({ serviceSlug: 'new', via: 'staged', status: 'new', ip: null, namesIp: null }),
      expect.objectContaining({
        serviceSlug: 'moves',
        via: 'applied',
        leaving: true,
        status: 'stopped',
        ip: null,
      }),
    ])
    expect(report.others).toEqual([
      { id: 'c-mine', name: 'debug', ip: '10.20.0.3', namesIp: null, why: 'not created by Space station' },
      {
        id: 'c-other',
        name: 'shop-dropped-1',
        ip: '10.20.0.4',
        namesIp: null,
        why: 'a container of a deleted service, which no longer uses this network',
      },
    ])
    // without Docker: the members by the records alone
    holder.conn = null
    const offline = await api.projects.network({ id: shop })
    expect(offline.members.map((m) => [m.serviceSlug, m.ip])).toEqual([
      ['api', null],
      ['new', null],
      ['moves', null],
    ])
    expect(offline.others).toEqual([])
  })

  it("lists a shared network's members across projects", async () => {
    const shop = project('shop')
    const blog = project('blog')
    service(shop, 'db', { spec: spec(['data']) })
    service(blog, 'web', { draft: spec(['data']) })
    service(blog, 'cms', { spec: spec() })
    await api.networks.create({ slug: 'data' })
    const [data] = await api.networks.list()
    expect(data?.members.map((m) => `${m.label} ${m.via}`)).toEqual(['shop/db applied', 'blog/web staged'])
    expect(data?.services).toEqual(['shop/db', 'blog/web'])
    expect(data?.state.state).toBe('not-created')
  })
})

describe('networks.projects', () => {
  it("lists every project's network with its report from one read of Docker, and a broken row as unreadable", async () => {
    const shop = project('shop')
    project('blog')
    const broken = project('broken')
    await api.projects.setNetwork({ id: shop, settings: { subnet: '10.20.0.0/24' } })
    db.run('UPDATE projects SET network = \'{"subnet":42}\' WHERE id = :id', { id: broken })
    const api1 = service(shop, 'api', { spec: spec() })
    statuses.set(api1, { status: 'online', container: 'c-api' })
    dockerNetwork('p-shop', '10.20.0.0/25')
    dockerNetwork('p-shop_names', '10.20.0.128/25', { internal: true })
    dockerNetwork('p-broken', '172.18.0.0/16')
    fake.containers = [
      {
        Id: 'c-api',
        Names: ['/shop-api-1'],
        State: 'running',
        Labels: { ...baseLabels(INSTANCE, 'service'), [LABEL.serviceId]: api1 },
        networks: { 'p-shop': '10.20.0.2', 'p-shop_names': '10.20.0.130' },
      },
    ]
    fake.reads.length = 0
    const rows = await api.networks.projects()
    expect(fake.reads).toEqual(['listNetworks', 'listContainers'])
    expect(rows.map((r) => [r.name, r.unreadable === null, r.state.state])).toEqual([
      ['blog', true, 'not-created'],
      ['broken', false, 'in-sync'],
      ['shop', true, 'in-sync'],
    ])
    const [blog, bad, shopRow] = rows
    expect(blog).toMatchObject({ slug: 'blog', settings: {}, halves: null, members: [], others: [] })
    expect(bad?.unreadable).toMatch(/^The network settings of the project broken cannot be read/)
    expect(bad).toMatchObject({ settings: {}, members: [], dockerNames: { network: 'p-broken' } })
    expect(shopRow).toMatchObject({
      id: shop,
      slug: 'shop',
      settings: { subnet: '10.20.0.0/24' },
      halves: { containers: '10.20.0.0/25', names: '10.20.0.128/25' },
      unfinishedRecreate: null,
      recreating: false,
    })
    expect(shopRow?.members.map((m) => [m.label, m.ip, m.namesIp])).toEqual([
      ['shop/api', '10.20.0.2', '10.20.0.130'],
    ])
    // without Docker: the settings still, Docker's side unknown
    holder.conn = null
    holder.error = 'down'
    const offline = await api.networks.projects()
    expect(offline.map((r) => r.state.state)).toEqual(['unknown', 'unknown', 'unknown'])
    expect(offline[2]?.settings).toEqual({ subnet: '10.20.0.0/24' })
  })
})

describe('services.addresses', () => {
  const svcLabels = (serviceId: string, instance = INSTANCE): Labels => ({
    ...baseLabels(instance, 'service'),
    [LABEL.serviceId]: serviceId,
  })

  it("gives the picked container's address on each project and shared network, never the proxy's", async () => {
    const shop = project('shop')
    const api1 = service(shop, 'api', { spec: spec(['data']) })
    const web = service(shop, 'web', { spec: spec() })
    statuses.set(api1, { status: 'online', container: 'c-api-2' })
    fake.containers = [
      // an earlier deployment, kept stopped, and one still running: the active one is picked
      {
        Id: 'c-api-1',
        Names: ['/shop-api-1'],
        State: 'exited',
        Labels: svcLabels(api1),
        networks: { 'p-shop': '' },
      },
      {
        Id: 'c-api-3',
        Names: ['/shop-api-3'],
        State: 'running',
        Labels: svcLabels(api1),
        networks: { 'p-shop': '10.20.0.9' },
      },
      {
        Id: 'c-api-2',
        Names: ['/shop-api-2'],
        State: 'running',
        Labels: svcLabels(api1),
        networks: {
          's-data': '10.30.0.2',
          's-data_names': '10.30.0.130',
          'p-shop': '10.20.0.2',
          'p-shop_names': '10.20.0.130',
          [EDGE_NETWORK]: '172.18.0.5',
          [INTERNAL_NETWORK]: '172.19.0.5',
        },
      },
      // another service's container, and one of another install with this service's id: not this service's
      {
        Id: 'c-web',
        Names: ['/shop-web-1'],
        State: 'running',
        Labels: svcLabels(web),
        networks: { 'p-shop': '10.20.0.3' },
      },
      {
        Id: 'c-elsewhere',
        Names: ['/x'],
        State: 'running',
        Labels: svcLabels(api1, 'another-install'),
        networks: { 'p-shop': '10.20.0.4' },
      },
    ]
    fake.reads.length = 0
    expect(await api.services.addresses({ id: api1 })).toEqual({
      unavailable: null,
      networks: [
        { network: 'p-shop', kind: 'project', slug: 'shop', ip: '10.20.0.2', namesIp: '10.20.0.130' },
        { network: 's-data', kind: 'shared', slug: 'data', ip: '10.30.0.2', namesIp: '10.30.0.130' },
      ],
    })
    expect(fake.reads).toEqual(['listContainers'])
    expect(fake.calls).toEqual([])
    // with no active container, one that runs
    statuses.clear()
    expect((await api.services.addresses({ id: api1 })).networks.map((n) => n.ip)).toEqual(['10.20.0.9'])
  })

  it('is empty without a container and in host network mode, and says when Docker cannot be asked', async () => {
    const shop = project('shop')
    const fresh = service(shop, 'new', { draft: spec() })
    const vpn = service(shop, 'vpn', { spec: spec([], 'host') })
    fake.containers = [
      {
        Id: 'c-vpn',
        Names: ['/shop-vpn-1'],
        State: 'running',
        Labels: svcLabels(vpn),
        networks: { host: '' },
        mode: 'host',
      },
    ]
    expect(await api.services.addresses({ id: fresh })).toEqual({ unavailable: null, networks: [] })
    expect(await api.services.addresses({ id: vpn })).toEqual({ unavailable: null, networks: [] })
    holder.conn = null
    holder.error = 'down'
    expect(await api.services.addresses({ id: vpn })).toEqual({
      unavailable: 'Docker is unavailable: down',
      networks: [],
    })
    await expect(api.services.addresses({ id: 'svc_missing0' })).rejects.toThrow('Service not found')
  })
})

describe('networks.suggest', () => {
  it("gives the first free block from 10.20.0.0 up, clear of Docker's networks and other settings", async () => {
    const shop = project('shop')
    const blog = project('blog')
    expect(await api.networks.suggest({ kind: 'shared', slug: 'new' })).toEqual({ subnet: '10.20.0.0/24' })
    expect(await api.networks.suggest({ kind: 'shared', prefix: 16 })).toEqual({ subnet: '10.20.0.0/16' })
    expect(await api.networks.suggest({ kind: 'shared', prefix: 13 })).toEqual({ subnet: '10.24.0.0/13' })
    // a Docker network and another project's settings take the next blocks
    dockerNetwork('p-shop', '10.20.0.0/25')
    await api.projects.setNetwork({ id: blog, settings: { subnet: '10.20.1.0/24' } })
    dockerNetwork('someone-elses', '10.20.2.0/23', { labels: null })
    expect(await api.networks.suggest({ kind: 'shared' })).toEqual({ subnet: '10.20.4.0/24' })
    expect(await api.networks.suggest({ kind: 'shared', prefix: 26 })).toEqual({ subnet: '10.20.0.128/26' })
    // a network's own addresses are no overlap, as networks.check has it
    expect(await api.networks.suggest({ kind: 'project', id: shop })).toEqual({ subnet: '10.20.0.0/24' })
    expect(await api.networks.suggest({ kind: 'project', id: blog })).toEqual({ subnet: '10.20.1.0/24' })
    // what it suggests, the check has nothing to say about
    const { subnet } = await api.networks.suggest({ kind: 'project', id: shop, prefix: 22 })
    expect(subnet).toBe('10.20.4.0/22')
    expect(await api.networks.check({ kind: 'project', id: shop, settings: { subnet } })).toEqual([])
    expect(fake.calls).toEqual([])
  })

  it("skips Docker's address pools and the /16 around the LAN IP", async () => {
    // Docker's own defaults: 172.17–31 and 192.168 are left out, 172.16.0.0/16 is free
    lanIp = '10.20.7.1'
    expect(await api.networks.suggest({ kind: 'shared' })).toEqual({ subnet: '10.21.0.0/24' })
    expect(fake.reads).toContain('info')
    lanIp = ''
    fake.pools = [
      { Base: '10.0.0.0/8', Size: 24 },
      { Base: 'fd00::/104', Size: 112 },
    ]
    expect(await api.networks.suggest({ kind: 'shared' })).toEqual({ subnet: '172.16.0.0/24' })
    // the daemon's own pools replace the defaults: 172.17.0.0/16 is free then
    fake.pools = [
      { Base: '10.0.0.0/8', Size: 24 },
      { Base: '172.16.0.0/16', Size: 24 },
    ]
    expect(await api.networks.suggest({ kind: 'shared', prefix: 16 })).toEqual({ subnet: '172.17.0.0/16' })
    fake.pools = [
      { Base: '10.0.0.0/8', Size: 24 },
      { Base: '172.16.0.0/12', Size: 24 },
      { Base: '192.168.0.0/16', Size: 24 },
    ]
    await expect(api.networks.suggest({ kind: 'shared' })).rejects.toThrow(
      "No free /24 block: Docker's networks and address pools, other networks' settings and the LAN take every one from 10.20.0.0 up",
    )
  })

  it('refuses without Docker, and a size outside /8 to /26', async () => {
    fake.pools = undefined
    // a /8 cannot start above 10.20.0.0: the one that holds it
    expect(await api.networks.suggest({ kind: 'shared', prefix: 8 })).toEqual({ subnet: '10.0.0.0/8' })
    fake.pools = [{ Base: '10.0.0.0/8', Size: 24 }]
    await expect(api.networks.suggest({ kind: 'shared', prefix: 8 })).rejects.toThrow('No free /8 block')
    await expect(api.networks.suggest({ kind: 'shared', prefix: 27 })).rejects.toThrow()
    await expect(api.networks.suggest({ kind: 'project', id: 'prj_missing0' })).rejects.toThrow(
      'Project not found',
    )
    fake.infoError = dockerError(500, 'info failed')
    await expect(api.networks.suggest({ kind: 'shared' })).rejects.toThrow('Cannot suggest a block: ')
    holder.conn = null
    holder.error = 'down'
    await expect(api.networks.suggest({ kind: 'shared' })).rejects.toThrow(
      'Cannot suggest a block: Docker is unavailable: down',
    )
  })
})

describe('stored settings', () => {
  it('fail a deploy rather than quietly creating the network without them when they cannot be read', async () => {
    const id = project('shop')
    db.run('UPDATE projects SET network = \'{"subnet":42}\' WHERE id = :id', { id })
    await expect(ensureNetwork(app, 'p-shop')).rejects.toThrow(
      'The network settings of the project shop cannot be read',
    )
    expect(fake.calls).toEqual([])
    await expect(api.projects.network({ id })).rejects.toThrow(
      'The network settings of the project shop cannot be read',
    )
  })

  it('default to {} (Docker picks) on a new database', () => {
    const cols = (table: string) =>
      db.all<{ name: string; dflt_value: string }>(`PRAGMA table_info(${table})`)
    expect(cols('projects').find((c) => c.name === 'network')?.dflt_value).toBe("'{}'")
    expect(cols('networks').find((c) => c.name === 'settings')?.dflt_value).toBe("'{}'")
  })
})

describe('the form (apps/web/src/lib/network-settings.ts)', () => {
  it('turns the fields into settings and back, and tells a change', () => {
    const draft = draftOf({ subnet: '10.20.0.0/24' })
    expect(draft).toEqual({
      mode: 'custom',
      subnet: '10.20.0.0/24',
      gateway: '',
      ipRange: '',
      internal: false,
    })
    expect(settingsOf({ ...draft, ipRange: '10.20.0.0/26', internal: true }, 'project')).toEqual({
      subnet: '10.20.0.0/24',
    })
    expect(draftChanged({ ...draft, gateway: ' ' }, { subnet: '10.20.0.0/24' }, 'project')).toBe(false)
    expect(draftChanged({ ...draft, internal: true }, { subnet: '10.20.0.0/24' }, 'project')).toBe(false)
    expect(draftChanged({ ...draft, internal: true }, { subnet: '10.20.0.0/24' }, 'shared')).toBe(true)
  })

  it("shows the rules at once, and the server's check only for the settings it checked", () => {
    const draft = draftOf({ subnet: '10.30.0.0/24', gateway: '10.30.0.200' })
    const overlap = {
      field: 'subnet' as const,
      level: 'error' as const,
      message: 'Overlaps the addresses of the project blog (10.30.0.0/16)',
    }
    const rule = "Use an address of the containers' half, 10.30.0.0/25"
    // nothing checked yet, or checked for what was typed before
    expect(draftProblems(draft, 'project', null).map((p) => p.message)).toEqual([rule])
    expect(
      draftProblems(draft, 'project', { settings: { subnet: '10.30.0.0/23' }, problems: [overlap] }).map(
        (p) => p.message,
      ),
    ).toEqual([rule])
    // the server repeats the rules: each once
    const checked = {
      settings: { subnet: '10.30.0.0/24', gateway: '10.30.0.200' },
      problems: [{ field: 'gateway' as const, level: 'error' as const, message: rule }, overlap],
    }
    const problems = draftProblems(draft, 'project', checked)
    expect(problems.map((p) => p.message)).toEqual([rule, overlap.message])
    expect(fieldProblems(problems, 'subnet')).toEqual([overlap])
    expect(hasErrors(problems)).toBe(true)
    expect(hasErrors([{ ...overlap, level: 'warning' }])).toBe(false)
  })

  it("saves a shared network's description while its unchanged stored subnet has a server error", () => {
    const overlap = {
      field: 'subnet' as const,
      level: 'error' as const,
      message: 'Overlaps the Docker network blog-net (10.30.0.0/16), which Space station did not create',
    }
    const form = { changed: false, extraChanged: false, problems: [overlap], pending: false }
    // the settings are not sent with the description: their error holds nothing back
    expect(saveDisabled({ ...form, extraChanged: true })).toBe(false)
    // changed settings with an error are held back, with the description or without
    expect(saveDisabled({ ...form, changed: true })).toBe(true)
    expect(saveDisabled({ ...form, changed: true, extraChanged: true })).toBe(true)
    expect(saveDisabled({ ...form, changed: true, problems: [{ ...overlap, level: 'warning' }] })).toBe(false)
    // nothing changed, or a save running
    expect(saveDisabled({ ...form, problems: [] })).toBe(true)
    expect(saveDisabled({ ...form, extraChanged: true, pending: true })).toBe(true)
  })

  it("says what the halves, the state, Docker's addresses and a member are", () => {
    expect(halvesText({ containers: '10.20.0.0/25', names: '10.20.0.128/25' })).toBe(
      'Containers: 10.20.0.0/25 · Private names: 10.20.0.128/25',
    )
    expect(halvesText(null)).toBe(
      'No subnet: Docker picks the addresses of the network and of its private names network',
    )
    expect(stateMark('not-created')).toEqual({ label: 'Not created yet', tone: 'muted' })
    expect(stateMark('in-sync')).toEqual({ label: 'In sync with Docker', tone: 'success' })
    expect(stateMark('differs')).toEqual({ label: 'Differs from Docker', tone: 'warning' })
    expect(stateMark('foreign')).toEqual({ label: 'Name taken in Docker', tone: 'danger' })
    expect(stateMark('unknown').label).toBe('Docker not reachable')
    // a pending change never reads as applied, nor as just saved when the page is opened later
    expect(stateText('differs', 'project')).toContain('nothing changed in Docker')
    expect(stateText('differs', 'project')).not.toMatch(/^Saved/)
    // in sync without settings too: Docker's choice is what none ask for
    expect(stateText('in-sync', 'project')).toBe("Docker's networks match these settings.")
    expect(stateText('not-created', 'project')).toBe(
      'Docker has neither network yet: the first deploy creates them with these settings.',
    )
    // a network Space station did not create never reads as "saved, deploys go on"
    expect(stateText('foreign', 'shared')).toContain('deploys that need the network fail')
    expect(savedText('pending').title).toBe('Saved, not applied yet')
    expect(savedText('foreign').title).toBe('Saved, but the name is taken in Docker')
    expect(savedText('unchecked').title).toBe('Saved, not checked against Docker')
    expect(savedText('saved')).toEqual({ title: 'Saved' })

    // the addresses Docker has, those it picked included
    const has = (subnet: string, o: Partial<{ gateway: string; internal: boolean; ours: boolean }> = {}) => ({
      subnet,
      gateway: o.gateway ?? null,
      ipRange: null,
      internal: o.internal ?? false,
      ours: o.ours ?? true,
    })
    expect(dockerAddressesText({ network: null, names: null })).toBeNull()
    expect(
      dockerAddressesText({
        network: has('172.18.0.0/16', { gateway: '172.18.0.1' }),
        names: has('172.19.0.0/16', { gateway: '172.19.0.1', internal: true }),
      }),
    ).toBe('In Docker: Containers 172.18.0.0/16, gateway 172.18.0.1 · Private names 172.19.0.0/16')
    expect(dockerAddressesText({ network: has('172.18.0.0/16', { ours: false }), names: null })).toBe(
      'In Docker: Containers 172.18.0.0/16, not created by Space station · Private names not created yet',
    )

    // a member reads as a volume's user does (lib/usage.ts)
    expect(usageMark({ via: 'applied', leaving: false })).toBeNull()
    expect(usageMark({ via: 'staged', leaving: false })).toEqual({ label: 'staged', tone: 'staged' })
    expect(usageMark({ via: 'applied', leaving: true })).toEqual({ label: 'removal staged', tone: 'danger' })
    expect(usageMark({ via: 'deployment', leaving: true })?.label).toBe('until the next deploy')
  })
})
