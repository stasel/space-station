import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type ServiceSpec } from '@space-station/shared'
import type Docker from 'dockerode'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { Bus, type Change } from '#/bus.ts'
import {
  EDGE_NETWORK,
  projectNamesNetwork,
  projectNetwork,
  sharedNamesNetwork,
  volumeName,
} from '#/core/naming.ts'
import { getService } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { CALL_TIMEOUT_MS } from '#/docker/client.ts'
import { LABEL } from '#/docker/labels.ts'
import { ContainerStates } from '#/docker/state.ts'
import {
  type ActiveDeployment,
  detectDrift,
  type ExpectedContainer,
  expectedContainer,
} from '#/engine/drift.ts'
import { Engine } from '#/engine/engine.ts'
import { containerCreateOptions, desiredNetworksForActive } from '#/engine/spec-to-container.ts'
import { SecretBox } from '#/security/secretbox.ts'

const MB = 1024 * 1024
const IMAGE = `sha256:${'a'.repeat(64)}`
const CID = `c0ffee${'0'.repeat(58)}`
/** The image's own variables: Docker merges them into the container's. */
const IMAGE_ENV = [
  'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  'NGINX_VERSION=1.29.3',
]

/** A proxied web port, a Postgres port on the host, a volume and a bind mount, a shared network and limits. */
function webSpec(patch: Partial<ServiceSpec> = {}): ServiceSpec {
  const base = defaultSpec({ type: 'image', image: 'nginx:1.29' })
  return {
    ...base,
    variables: { SECRET: { value: 'hunter2', secret: true, buildArg: false } },
    ports: [{ containerPort: 5432, protocol: 'tcp', hostPort: 15432, hostIp: '' }],
    routes: [
      { domainId: 'dom_example', subdomain: 'www', containerPort: 80, bufferRequests: false, http3: true },
    ],
    mounts: [
      { type: 'volume', volume: 'data', target: '/data', readOnly: false },
      { type: 'bind', source: '/srv/conf', target: '/etc/conf', readOnly: true },
    ],
    networking: { ...base.networking, shared: ['backend'] },
    resources: { ...base.resources, cpus: 0.5, memoryMb: 128, pidsLimit: 200 },
    ...patch,
  }
}

/** What the deployment of `spec` says the active container looks like. */
function expectedFor(spec: ServiceSpec, o: { lanIp?: string; desired?: 'running' | 'stopped' } = {}) {
  const create = containerCreateOptions({
    instanceId: 'inst-1',
    projectSlug: 'shop',
    serviceSlug: 'web',
    serviceId: 'svc_web0001',
    deploymentId: 'dep_web0003',
    seq: 3,
    spec,
    env: { SECRET: 'hunter2', GREETING: 'hello' },
    image: IMAGE,
    serverLanIp: o.lanIp ?? '10.0.0.5',
  })
  return {
    create,
    name: create.name,
    networks: desiredNetworksForActive(spec, 'shop', 'web'),
    desiredState: o.desired ?? 'running',
  } satisfies ExpectedContainer
}

const parse = (env: string[]) => env.map((e) => [e.slice(0, e.indexOf('=')), e] as const)

/** What Docker reports for the container as the deployment created it (and the names networks joined). */
function reported(x: ExpectedContainer, id = CID): Docker.ContainerInspectInfo {
  const hc = x.create.HostConfig ?? {}
  // the container's variables override the image's of the same name
  const env = new Map([...parse(IMAGE_ENV), ...parse(x.create.Env ?? [])])
  return {
    Id: id,
    Name: `/${x.name}`,
    Image: x.create.Image,
    RestartCount: 0,
    State: {
      Status: x.desiredState === 'running' ? 'running' : 'exited',
      Running: x.desiredState === 'running',
      Paused: false,
      Restarting: false,
      OOMKilled: false,
      ExitCode: 0,
      StartedAt: new Date().toISOString(),
      FinishedAt: '0001-01-01T00:00:00Z',
    },
    Config: {
      Hostname: x.create.Hostname ?? id.slice(0, 12),
      Env: [...env.values()],
      // the image's labels are merged in too
      Labels: { maintainer: 'NGINX Docker Maintainers', ...x.create.Labels },
    },
    // Docker reports unset limits as 0 and the process limit as null
    HostConfig: {
      ...hc,
      NanoCpus: hc.NanoCpus ?? 0,
      Memory: hc.Memory ?? 0,
      PidsLimit: hc.PidsLimit ?? null,
    },
    NetworkSettings: {
      Networks: Object.fromEntries(
        [...x.networks].map(([net, aliases]) => [net, { Aliases: [...aliases].reverse() }]),
      ),
    },
  } as unknown as Docker.ContainerInspectInfo
}

// ── the comparison ──────────────────────────────────────────────────────────────────────────────────────────────

describe('detectDrift', () => {
  it('finds nothing in a container as its deployment made it', () => {
    const x = expectedFor(webSpec())
    expect(detectDrift(x, reported(x), IMAGE_ENV)).toEqual([])
    // with the names networks of the private DNS names, the edge network and the shared network
    expect([...x.networks.keys()].sort()).toEqual(
      [
        projectNetwork('shop'),
        projectNamesNetwork('shop'),
        's-backend',
        sharedNamesNetwork('backend'),
        EDGE_NETWORK,
      ].sort(),
    )

    // what Docker adds on its own: API 1.44 lists the short ID among the aliases, the daemon's default ulimits,
    // "unlimited" processes as -1, and 0.0.0.0 for a port published on every interface
    const all = expectedFor(webSpec({ resources: { ...webSpec().resources, pidsLimit: null } }), {
      lanIp: '',
    })
    const r = reported(all)
    r.NetworkSettings.Networks[projectNetwork('shop')] = {
      Aliases: ['web', 'web.shop.internal', CID.slice(0, 12)],
    } as never
    r.HostConfig.Ulimits = [{ Name: 'core', Soft: 0, Hard: 0 }]
    r.HostConfig.PidsLimit = -1
    r.HostConfig.PortBindings = { '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '15432' }] }
    expect(detectDrift(all, r, IMAGE_ENV)).toEqual([])
  })

  it("compares only the variables Space station set, and never shows a variable's value", () => {
    const x = expectedFor(webSpec())
    const r = reported(x)
    r.Config.Env = [
      ...IMAGE_ENV,
      'SECRET=not-hunter2',
      // GREETING is missing; EXTRA is set by neither the deployment nor the image
      'EXTRA=1',
    ]
    const items = detectDrift(x, r, IMAGE_ENV)
    expect(items).toEqual([
      {
        field: 'env',
        expected: 'as deployed',
        actual: '3 differ',
        message:
          'Variables differ: SECRET (another value), GREETING (missing), EXTRA (not in the deployment)',
      },
    ])
    expect(JSON.stringify(items)).not.toMatch(/hunter2|=1/)

    // without the image's variables, one the deployment does not set may be the image's: only the panel's count
    expect(detectDrift(x, r, null)[0]?.message).toBe(
      'Variables differ: SECRET (another value), GREETING (missing)',
    )
  })

  it("compares Space station's labels only, not the image's nor those naming the deployment that made the container", () => {
    const x = expectedFor(webSpec())
    const r = reported(x)
    // a live update keeps the container of an earlier deployment
    r.Config.Labels[LABEL.deployment] = 'dep_web0002'
    r.Config.Labels[LABEL.seq] = '2'
    delete r.Config.Labels.maintainer
    expect(detectDrift(x, r, IMAGE_ENV)).toEqual([])

    r.Config.Labels[LABEL.serviceId] = 'svc_other01'
    expect(detectDrift(x, r, IMAGE_ENV)).toEqual([
      {
        field: 'labels',
        expected: 'as deployed',
        actual: LABEL.serviceId,
        message: `Labels differ: ${LABEL.serviceId}`,
      },
    ])
  })

  it('sees the limits and restart policy that docker update changed', () => {
    const x = expectedFor(webSpec())
    const r = reported(x)
    // `docker update --memory 256m --memory-swap 256m --cpus 1 --restart no`
    Object.assign(r.HostConfig, {
      Memory: 256 * MB,
      MemorySwap: 256 * MB,
      NanoCpus: 1e9,
      RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
    })
    expect(detectDrift(x, r, IMAGE_ENV)).toEqual([
      {
        field: 'restart-policy',
        expected: 'unless-stopped',
        actual: 'no',
        message: 'Restart policy is no; the deployment says unless-stopped',
      },
      {
        field: 'resources',
        expected: '0.5 CPUs',
        actual: '1 CPUs',
        message: 'CPU limit is 1 CPUs; the deployment says 0.5 CPUs',
      },
      // the swap limit goes with the memory limit: one item, not two
      {
        field: 'resources',
        expected: '128 MB',
        actual: '256 MB',
        message: 'Memory limit is 256 MB; the deployment says 128 MB',
      },
    ])

    // a limit added to a container that had none
    const none = expectedFor(webSpec({ resources: defaultSpec({ type: 'image', image: 'x' }).resources }))
    const r2 = reported(none)
    r2.HostConfig.Memory = 64 * MB
    expect(detectDrift(none, r2, IMAGE_ENV).map((i) => i.message)).toEqual([
      'Memory limit is 64 MB; the deployment says none',
    ])
  })

  it('offers no redeploy for a limit the kernel of the server does not have', () => {
    const base = defaultSpec({ type: 'image', image: 'x' }).resources
    const x = expectedFor(
      webSpec({ resources: { ...base, cpus: 0.5, memoryMb: 512, memoryReservationMb: 256, pidsLimit: 200 } }),
    )
    const none = { memory: false, swap: false, pids: false }
    // without the memory cgroup Docker creates the container without the limits, and with unlimited swap
    const r = reported(x)
    Object.assign(r.HostConfig, { Memory: 0, MemoryReservation: 0, MemorySwap: -1, PidsLimit: null })
    expect(detectDrift(x, r, IMAGE_ENV, null, none)).toEqual([
      {
        field: 'resources',
        expected: '512 MB',
        actual: 'none',
        message: "Memory limit is none: this server's kernel does not support memory limits",
        fixable: false,
      },
      {
        field: 'resources',
        expected: '256 MB',
        actual: 'none',
        message: "Memory reservation is none: this server's kernel does not support memory limits",
        fixable: false,
      },
      {
        field: 'resources',
        expected: '200',
        actual: 'none',
        message: "Process limit is none: this server's kernel does not support process limits",
        fixable: false,
      },
    ])
    // where the kernel has them, or Docker did not say, a redeploy sets them again
    for (const kernel of [{ memory: true, swap: true, pids: true }, null])
      expect(detectDrift(x, r, IMAGE_ENV, null, kernel).map((i) => [i.message, i.fixable])).toEqual([
        ['Memory limit is none; the deployment says 512 MB', undefined],
        ['Memory reservation is none; the deployment says 256 MB', undefined],
        ['Process limit is none; the deployment says 200', undefined],
      ])

    // without swap accounting only the swap part is dropped
    const swap = reported(x)
    swap.HostConfig.MemorySwap = -1
    expect(detectDrift(x, swap, IMAGE_ENV, null, { memory: true, swap: false, pids: true })).toEqual([
      {
        field: 'resources',
        expected: '512 MB',
        actual: 'unlimited swap',
        message: "Memory + swap limit is unlimited swap: this server's kernel does not support swap limits",
        fixable: false,
      },
    ])

    // a limit the deployment does not have is one a redeploy removes
    const free = expectedFor(webSpec({ resources: base }))
    const limited = reported(free)
    limited.HostConfig.PidsLimit = 50
    expect(detectDrift(free, limited, IMAGE_ENV, null, none).map((i) => [i.message, i.fixable])).toEqual([
      ['Process limit is 50; the deployment says none', undefined],
    ])
  })

  it('compares the ulimits Space station set, not those the daemon adds', () => {
    const x = expectedFor(webSpec())
    x.create.HostConfig = { ...x.create.HostConfig, Ulimits: [{ Name: 'nofile', Soft: 65536, Hard: 65536 }] }
    const r = reported(x)
    r.HostConfig.Ulimits = [
      { Name: 'nproc', Soft: 1, Hard: 1 },
      { Name: 'nofile', Soft: 65536, Hard: 65536 },
    ]
    expect(detectDrift(x, r, IMAGE_ENV)).toEqual([])
    r.HostConfig.Ulimits = [{ Name: 'nofile', Soft: 1024, Hard: 4096 }]
    expect(detectDrift(x, r, IMAGE_ENV)).toEqual([
      {
        field: 'ulimits',
        expected: 'nofile 65536',
        actual: 'nofile 1024 soft, 4096 hard',
        message: 'Ulimit nofile is 1024 soft, 4096 hard; the deployment says 65536',
      },
    ])
  })

  it('compares published ports and mounts, in any order', () => {
    // the container was deployed while the server's LAN IP was 10.0.0.4
    const then = expectedFor(webSpec(), { lanIp: '10.0.0.4' })
    const now = expectedFor(webSpec(), { lanIp: '10.0.0.5' })
    const r = reported(then)
    r.HostConfig.Mounts = [...(r.HostConfig.Mounts ?? [])].reverse()
    expect(detectDrift(then, r, IMAGE_ENV)).toEqual([])
    expect(detectDrift(now, r, IMAGE_ENV)).toEqual([
      {
        field: 'ports',
        expected: '10.0.0.5:15432 → 5432/tcp',
        actual: '10.0.0.4:15432 → 5432/tcp',
        message:
          'Published ports are 10.0.0.4:15432 → 5432/tcp; the deployment says 10.0.0.5:15432 → 5432/tcp',
      },
    ])

    // Docker Desktop reports a bind mount's host path as its VM sees it: under /host_mnt, macOS's /var as /private/var
    const mac = expectedFor(
      webSpec({
        mounts: [
          { type: 'bind', source: '/srv/conf', target: '/etc/conf', readOnly: true },
          { type: 'bind', source: '/var/folders/x/T/data', target: '/data', readOnly: false },
        ],
      }),
    )
    const desktop = reported(mac)
    desktop.HostConfig.Mounts = desktop.HostConfig.Mounts?.map((m) => ({
      ...m,
      Source: `/host_mnt${m.Source?.startsWith('/var/') ? '/private' : ''}${m.Source}`,
    }))
    expect(detectDrift(mac, desktop, IMAGE_ENV)).toEqual([])
    desktop.HostConfig.Mounts = desktop.HostConfig.Mounts?.map((m) => ({ ...m, Source: `${m.Source}2` }))
    expect(detectDrift(mac, desktop, IMAGE_ENV).map((i) => i.field)).toEqual(['mounts'])

    r.HostConfig.Mounts = r.HostConfig.Mounts?.filter((m) => m.Type === 'volume')
    expect(detectDrift(then, r, IMAGE_ENV)).toEqual([
      expect.objectContaining({
        field: 'mounts',
        expected: `/srv/conf → /etc/conf (read-only), ${volumeName('data')} → /data`,
        actual: `${volumeName('data')} → /data`,
      }),
    ])
  })

  it('compares networks and aliases with what the active container should be on', () => {
    const x = expectedFor(webSpec())
    const r = reported(x)
    const nets = r.NetworkSettings.Networks
    // `docker network disconnect p-shop_names …`, `docker network connect monitoring …`, and an alias lost
    delete nets[projectNamesNetwork('shop')]
    nets.monitoring = { Aliases: null } as never
    nets['s-backend'] = { ...nets['s-backend'], Aliases: [] } as never
    expect(detectDrift(x, r, IMAGE_ENV)).toEqual([
      {
        field: 'networks',
        expected: 's-backend: web.shop.internal',
        actual: 's-backend: none',
        message: 'Its names on s-backend are none; the deployment says web.shop.internal',
      },
      {
        field: 'networks',
        expected: projectNamesNetwork('shop'),
        actual: 'not connected',
        message: `Not on ${projectNamesNetwork('shop')}, so its private names may also lead to a starting container`,
      },
      {
        field: 'networks',
        expected: 'not connected',
        actual: 'monitoring',
        message: 'Connected to monitoring, which its deployment does not use',
      },
    ])

    // the names network does not exist (Docker could not create it): a redeploy would not change that
    // the networks this install created, with the subnet Docker gave each
    const own = new Map<string, string | null>([
      [projectNetwork('shop'), '172.25.0.0/25'],
      ['s-backend', '172.30.0.0/16'],
      [sharedNamesNetwork('backend'), '172.31.0.0/16'],
      [EDGE_NETWORK, '172.29.0.0/16'],
    ])
    expect(
      detectDrift(x, r, IMAGE_ENV, own).filter((i) => i.expected === projectNamesNetwork('shop')),
    ).toEqual([
      {
        field: 'networks',
        expected: projectNamesNetwork('shop'),
        actual: 'missing',
        message: `Space station could not create ${projectNamesNetwork('shop')} (Docker's address pools may be used up, or a network of that name is not Space station's), so its private names may also lead to a starting container`,
        fixable: false,
      },
    ])
    // with a subnet in the project's settings, its addresses come from there when its pair has the lower half (or is
    // not there): another network may have taken them since the save, which is what the user must change
    const planned = {
      subnet: '172.25.0.128/25',
      pair: { name: projectNetwork('shop'), subnet: '172.25.0.0/25' },
    }
    const missingNames = (own: ReadonlyMap<string, string | null>) =>
      detectDrift(
        { ...x, namesSubnets: new Map([[projectNamesNetwork('shop'), planned]]) },
        r,
        IMAGE_ENV,
        own,
      ).filter((i) => i.expected === projectNamesNetwork('shop'))
    const fromSettings = [
      {
        field: 'networks',
        expected: projectNamesNetwork('shop'),
        actual: 'missing',
        message: `Space station could not create ${projectNamesNetwork('shop')}, so its private names may also lead to a starting container. It is created with 172.25.0.128/25, the upper half of the subnet in the project's settings, which another network may have taken since: change the subnet there, then recreate the network. Or a Docker network of that name is not Space station's.`,
        fixable: false,
      },
    ]
    expect(missingNames(own)).toEqual(fromSettings)
    const withoutPair = new Map(own)
    withoutPair.delete(projectNetwork('shop'))
    expect(missingNames(withoutPair)).toEqual(fromSettings)
    // its pair has other addresses (a subnet saved after it was created, not recreated yet): Docker picked the twin's
    // addresses, as without settings, so the settings' half is not what failed
    expect(missingNames(new Map([...own, [projectNetwork('shop'), '172.18.0.0/16']]))).toEqual(
      detectDrift(x, r, IMAGE_ENV, own).filter((i) => i.expected === projectNamesNetwork('shop')),
    )
    // it exists: the container was taken off it, which a redeploy fixes
    own.set(projectNamesNetwork('shop'), '172.25.0.128/25')
    expect(detectDrift(x, r, IMAGE_ENV, own)).toEqual(detectDrift(x, r, IMAGE_ENV))

    // host mode: the host network only, and no names
    const host = expectedFor(webSpec({ networking: { mode: 'host', shared: [] }, ports: [] }))
    const h = reported(host)
    h.NetworkSettings.Networks = { host: {} } as never
    expect(host.networks.size).toBe(0)
    expect(detectDrift(host, h, IMAGE_ENV)).toEqual([])
  })

  it('compares running or stopped with the service, and the name, image and hostname', () => {
    const x = expectedFor(webSpec())
    const r = reported(x)
    Object.assign(r.State, { Status: 'exited', Running: false, ExitCode: 0 })
    r.Name = '/renamed'
    r.Image = `sha256:${'b'.repeat(64)}`
    r.Config.Hostname = 'web'
    expect(detectDrift(x, r, IMAGE_ENV)).toEqual([
      { field: 'state', expected: 'running', actual: 'exited', message: 'Should be running, but is exited' },
      {
        field: 'name',
        expected: 'shop-web-3',
        actual: 'renamed',
        message: 'Renamed to renamed; the proxy reaches it as shop-web-3',
      },
      {
        field: 'image',
        expected: 'aaaaaaaaaaaa',
        actual: 'bbbbbbbbbbbb',
        message: 'Runs another image than its deployment',
      },
      {
        field: 'hostname',
        expected: 'web.shop.internal',
        actual: 'web',
        message: 'Hostname is web; the deployment says web.shop.internal',
      },
    ])

    // started outside the panel while the service is stopped
    const stopped = expectedFor(webSpec(), { desired: 'stopped' })
    const s = reported({ ...stopped, desiredState: 'running' })
    expect(detectDrift(stopped, s, IMAGE_ENV).map((i) => i.message)).toEqual([
      'Should be stopped, but is running',
    ])
    expect(detectDrift(stopped, reported(stopped), IMAGE_ENV)).toEqual([])

    expect(detectDrift(x, null, IMAGE_ENV)).toEqual([
      {
        field: 'container',
        expected: 'shop-web-3',
        actual: 'none',
        message: 'The container of the active deployment is gone',
      },
    ])
  })

  it('expects restart policy no of a stopped service, and accepts unless-stopped, which Docker keeps down too', () => {
    const always = webSpec({ deploy: { ...webSpec().deploy, restartPolicy: 'always' } })
    const stopped = expectedFor(always, { desired: 'stopped' })
    const r = reported(stopped)
    // as Stop leaves it
    r.HostConfig.RestartPolicy = { Name: 'no' }
    expect(detectDrift(stopped, r, IMAGE_ENV)).toEqual([])
    // Docker keeps a stopped unless-stopped container down too
    r.HostConfig.RestartPolicy = { Name: 'unless-stopped' }
    expect(detectDrift(stopped, r, IMAGE_ENV)).toEqual([])
    // the deployment's 'always': Docker starts it again when the daemon restarts, and a redeploy would start it too
    r.HostConfig.RestartPolicy = { Name: 'always' }
    expect(detectDrift(stopped, r, IMAGE_ENV)).toEqual([
      {
        field: 'restart-policy',
        expected: 'no',
        actual: 'always',
        message:
          'Restart policy is always, so Docker starts the stopped service again when it restarts; Start and then Stop it to fix that',
        fixable: false,
      },
    ])
    // running, the deployment's policy is expected
    const running = expectedFor(always)
    const now = reported(running)
    now.HostConfig.RestartPolicy = { Name: 'no' }
    expect(detectDrift(running, now, IMAGE_ENV).map((i) => i.message)).toEqual([
      'Restart policy is no; the deployment says always',
    ])
  })
})

// ── the periodic check and startup recovery, with a real database, Engine and state tracker ───────────────────

const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })

class FakeDocker {
  calls: string[] = []
  containers = new Map<string, Docker.ContainerInspectInfo>()
  /** Stops that wait until the test lets them finish, by container id. */
  holds = new Map<string, Promise<void>>()
  /** The networks Docker lists for the instance filter (null: listing fails). */
  networks: { Name: string; Labels: Record<string, string> }[] | null = null

  /** The image inspects wait for this, when set. */
  imageHold: Promise<void> | null = null

  /** What `docker info` says of the kernel's limits. */
  kernel = { MemoryLimit: true, SwapLimit: true, PidsLimit: true }

  async info() {
    return this.kernel
  }

  async listNetworks() {
    if (!this.networks) throw dockerError(500, 'cannot list networks')
    return structuredClone(this.networks)
  }

  getContainer(id: string) {
    const find = () => {
      const c = this.containers.get(id)
      if (!c) throw dockerError(404, 'no such container')
      return c
    }
    return {
      id,
      inspect: async () => {
        this.calls.push(`inspect ${id}`)
        return structuredClone(find())
      },
      update: async (o: { RestartPolicy?: { Name: string } }) => {
        this.calls.push(`update ${id} ${o.RestartPolicy?.Name ?? ''}`)
        if (o.RestartPolicy) find().HostConfig.RestartPolicy = o.RestartPolicy
      },
      stop: async () => {
        this.calls.push(`stop ${id}`)
        await this.holds.get(id)
        Object.assign(find().State, { Status: 'exited', Running: false })
      },
      start: async () => {
        this.calls.push(`start ${id}`)
        Object.assign(find().State, { Status: 'running', Running: true })
      },
    }
  }

  getImage(id: string) {
    return {
      inspect: async () => {
        this.calls.push(`image ${id}`)
        await this.imageHold
        return { Id: id, Config: { Env: IMAGE_ENV } }
      },
    }
  }

  async listContainers() {
    return []
  }

  async getEvents() {
    throw new Error('no events here')
  }
}

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

/** Lets every callback that is already due run. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r))
}

/** Project shop with service api: deployment dep_api0001 is active, its container running as deployed. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'panel-reconciler-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
  const db = new Db(join(dir, 'space-station.db'))
  cleanup.push(() => db.close())
  const docker = new FakeDocker()
  const holder = new DockerHolder()
  holder.conn = { docker } as never
  holder.error = null
  const settings = new Settings(db)
  const app = {
    cfg: { dataDir: dir },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus: new Bus(),
    settings,
    docker: holder,
    instanceId: settings.get('instanceId'),
  } as unknown as App
  const states = new ContainerStates(app)
  const engine = new Engine(app, states)
  const changes: Change[] = []
  app.bus.onChange((c) => changes.push(c))
  const t = Date.now()
  db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', :t, :t)`,
    {
      t,
    },
  )
  const spec = webSpec({ ports: [], variables: {} })
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, active_deployment_id, next_seq, created_at, updated_at)
     VALUES ('svc_api0001', 'prj_shop', 'api', 'api', :spec, 'dep_api0001', 3, :t, :t)`,
    { spec: storeSpec(app.box, spec), t },
  )
  const deployment = (id: string, seq: number, status: string, containerId: string) =>
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, image_id, container_id, container_name, created_at)
       VALUES (:id, 'svc_api0001', :seq, :status, 'apply', :spec, :env, :img, :cid, :name, :t)`,
      {
        id,
        seq,
        status,
        spec: storeSpec(app.box, spec),
        env: app.box.seal(JSON.stringify({ GREETING: 'hello' })),
        img: IMAGE,
        cid: containerId,
        name: `shop-api-${seq}`,
        t: t + seq,
      },
    )
  deployment('dep_api0001', 1, 'active', 'cid_api1')
  const row = db.get<ActiveDeployment>(
    `SELECT d.*, 'prj_shop' AS project_id, 'shop' AS project_slug, 'api' AS service_slug, 'running' AS desired_state
     FROM deployments d WHERE d.id = 'dep_api0001'`,
  ) as ActiveDeployment
  docker.containers.set('cid_api1', reported(expectedContainer(app, row), 'cid_api1'))
  const svc = () => getService(app, 'svc_api0001') ?? (null as never)
  /** What the drift check expects of the active container now. */
  const expected = () => expectedContainer(app, row)
  const serviceChanges = () => changes.filter((c) => c.kind === 'service').length
  return { app, docker, engine, changes, deployment, svc, serviceChanges, expected }
}

describe('the drift check', () => {
  it("knows the addresses the project's settings give its names network, for the message when it is missing", () => {
    const { app, expected } = setup()
    expect(expected().namesSubnets).toEqual(new Map())
    app.db.run(`UPDATE projects SET network = :n WHERE id = 'prj_shop'`, {
      n: JSON.stringify({ subnet: '172.25.0.0/24' }),
    })
    expect(expected().namesSubnets).toEqual(
      new Map([
        [
          projectNamesNetwork('shop'),
          { subnet: '172.25.0.128/25', pair: { name: projectNetwork('shop'), subnet: '172.25.0.0/25' } },
        ],
      ]),
    )
  })

  it('reports drift once, through the bus, changes nothing, and forgets it once the container changes', async () => {
    const { docker, engine, svc, serviceChanges } = setup()
    await engine.drift.checkAll()
    expect(engine.status(svc()).drift).toBeNull()
    expect(serviceChanges()).toBe(0)
    expect(docker.calls).toEqual(['inspect cid_api1', `image ${IMAGE}`])

    // `docker update --memory 256m` behind the panel's back
    const c = docker.containers.get('cid_api1') as Docker.ContainerInspectInfo
    Object.assign(c.HostConfig, { Memory: 256 * MB, MemorySwap: 256 * MB })
    docker.calls.length = 0
    await engine.drift.checkAll()
    expect(engine.status(svc()).drift).toMatchObject({
      deploymentId: 'dep_api0001',
      items: [{ field: 'resources', message: 'Memory limit is 256 MB; the deployment says 128 MB' }],
    })
    expect(serviceChanges()).toBe(1)
    // read-only: it inspected the container, and nothing else (the image's variables were read once, before)
    expect(docker.calls).toEqual(['inspect cid_api1'])

    // the same drift again: nothing new to tell
    await engine.drift.checkAll()
    expect(serviceChanges()).toBe(1)

    // a start (or a deploy) changes the container: the report is dropped until the next check looks again
    await engine.start('svc_api0001', 'admin')
    expect(engine.status(svc()).drift).toBeNull()
    expect(serviceChanges()).toBeGreaterThan(1)
  })

  it('asks Docker which limits the kernel has, for one missing from every container', async () => {
    const { docker, engine, svc } = setup()
    docker.kernel = { MemoryLimit: false, SwapLimit: false, PidsLimit: true }
    const c = docker.containers.get('cid_api1') as Docker.ContainerInspectInfo
    Object.assign(c.HostConfig, { Memory: 0, MemorySwap: -1 })
    const report = [expect.objectContaining({ field: 'resources', actual: 'none', fixable: false })]
    await engine.drift.checkAll()
    expect(engine.status(svc()).drift?.items).toEqual(report)
    engine.drift.forget('svc_api0001')
    await engine.drift.check('svc_api0001')
    expect(engine.status(svc()).drift?.items).toEqual(report)
  })

  it('says that mounts differ without their paths when one of them reaches a secret', async () => {
    const { app, docker, engine, svc } = setup()
    const spec = webSpec({
      ports: [],
      variables: {},
      mounts: [{ type: 'bind', source: '${{shared.ROOT}}/files', target: '/data', readOnly: false }],
    })
    const root = (secret: boolean) =>
      app.db.run(`UPDATE projects SET shared_vars = :v WHERE id = 'prj_shop'`, {
        v: storeVars(app.box, { ROOT: { value: '/srv/hidden', secret, buildArg: false } }),
      })
    const stored = { s: storeSpec(app.box, spec) }
    app.db.run(`UPDATE services SET spec = :s WHERE id = 'svc_api0001'`, stored)
    app.db.run(`UPDATE deployments SET spec = :s, mounts = :m WHERE id = 'dep_api0001'`, {
      ...stored,
      m: JSON.stringify([{ type: 'bind', source: '/srv/hidden/files', target: '/data', readOnly: false }]),
    })
    const c = docker.containers.get('cid_api1') as Docker.ContainerInspectInfo
    Object.assign(c.HostConfig, { Mounts: [] })
    const items = async () => {
      await engine.drift.checkAll()
      return engine.status(svc()).drift?.items
    }

    root(true)
    expect(await items()).toEqual([
      {
        field: 'mounts',
        expected: 'as deployed',
        actual: 'other mounts',
        message: 'Mounts differ from the deployment',
      },
    ])
    root(false)
    expect((await items())?.map((i) => i.message)).toEqual([
      'Mounts are none; the deployment says /srv/hidden/files → /data',
    ])
  })

  it('leaves out a service that is busy, and an action asked for meanwhile waits for the check', async () => {
    const { app, docker, engine, svc } = setup()
    Object.assign((docker.containers.get('cid_api1') as Docker.ContainerInspectInfo).HostConfig, {
      NanoCpus: 2e9,
    })
    let release = () => {}
    docker.holds.set('cid_api1', new Promise<void>((r) => (release = r)))
    const stopping = engine.stop('svc_api0001', 'admin')
    await settle()
    expect(engine.busy('svc_api0001')).toBe(true)

    docker.calls.length = 0
    await engine.drift.checkAll()
    expect(docker.calls).toEqual([])
    expect(await engine.drift.check('svc_api0001')).toBe(false)
    release()
    await stopping
    expect(engine.busy('svc_api0001')).toBe(false)

    // the service is stopped now, as is its container: only the CPU limit differs
    await engine.drift.checkAll()
    expect(engine.status(svc()).drift?.items.map((i) => i.field)).toEqual(['resources'])

    // only the active deployment's report counts
    app.db.run(`UPDATE services SET active_deployment_id = 'dep_other01' WHERE id = 'svc_api0001'`)
    expect(engine.status(svc()).drift).toBeNull()
  })

  it('gives up on an image inspect Docker never answers, so the next pass runs', async () => {
    const { docker, engine, svc } = setup()
    Object.assign((docker.containers.get('cid_api1') as Docker.ContainerInspectInfo).HostConfig, {
      NanoCpus: 2e9,
    })
    let fail = (_: Error) => {}
    docker.imageHold = new Promise<void>((_, reject) => (fail = reject))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const pass = engine.drift.checkAll()
      await settle()
      expect(docker.calls).toContain(`image ${IMAGE}`)
      await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS)
      await pass
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
    expect(engine.status(svc()).drift).toBeNull()
    // Docker's answer comes after all, as an error: nobody waits for it, and it must not end the process
    fail(dockerError(500, 'too late'))
    await settle()

    docker.imageHold = null
    await engine.drift.checkAll()
    expect(engine.status(svc()).drift?.items.map((i) => i.field)).toEqual(['resources'])
  })

  it('tells a names network that could not be created from a container taken off it', async () => {
    const { app, docker, engine, svc } = setup()
    const c = docker.containers.get('cid_api1') as Docker.ContainerInspectInfo
    delete c.NetworkSettings.Networks[projectNamesNetwork('shop')]
    const ours = (Name: string) => ({
      Name,
      Labels: { [LABEL.managed]: 'true', [LABEL.instance]: app.instanceId },
    })
    // a same-named network of another install is not the panel's
    docker.networks = [
      ours(projectNetwork('shop')),
      { Name: projectNamesNetwork('shop'), Labels: { [LABEL.managed]: 'true', [LABEL.instance]: 'other' } },
    ]
    await engine.drift.checkAll()
    expect(engine.status(svc()).drift?.items).toEqual([
      expect.objectContaining({ field: 'networks', actual: 'missing', fixable: false }),
    ])

    // it exists, as this install's: a redeploy puts the container back on it
    docker.networks = [ours(projectNetwork('shop')), ours(projectNamesNetwork('shop'))]
    await engine.drift.checkAll()
    expect(engine.status(svc()).drift?.items).toEqual([
      expect.objectContaining({ field: 'networks', actual: 'not connected' }),
    ])
    expect(engine.status(svc()).drift?.items[0]).not.toHaveProperty('fixable')

    // the networks cannot be listed: an ordinary network drift, as before
    docker.networks = null
    await engine.drift.checkAll()
    expect(engine.status(svc()).drift?.items.map((i) => i.actual)).toEqual(['not connected'])
  })

  it('takes the service lock: an action asked for during a check runs after it', async () => {
    const { docker, engine } = setup()
    const order: string[] = []
    let release = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const check = engine.whenIdle('svc_api0001', async () => {
      order.push('check')
      await gate
      order.push('check done')
      return 'ok'
    })
    await settle()
    const starting = engine.start('svc_api0001', 'admin').then(() => order.push('start'))
    await settle()
    expect(docker.calls.filter((x) => x.startsWith('start'))).toEqual([])
    release()
    expect(await check).toBe('ok')
    await starting
    expect(order).toEqual(['check', 'check done', 'start'])
  })
})

describe('recovering interrupted deployments at startup', () => {
  it('claims every service before it returns, so a later action waits for the recovery', async () => {
    const { app, docker, engine, deployment, svc, changes } = setup()
    // the panel stopped while deployment #2 ran: its container still runs, and takes its time to stop
    deployment('dep_api0002', 2, 'deploying', 'cid_api2')
    docker.containers.set('cid_api2', {
      ...structuredClone(docker.containers.get('cid_api1') as Docker.ContainerInspectInfo),
      Id: 'cid_api2',
      Name: '/shop-api-2',
      NetworkSettings: { Networks: { [projectNetwork('shop')]: { Aliases: ['api'] } } },
    } as never)
    let release = () => {}
    docker.holds.set('cid_api2', new Promise<void>((r) => (release = r)))

    const recovery = engine.recoverInterrupted()
    // synchronously, before the caller (bootstrap) awaits anything and listens
    expect(engine.status(svc()).status).toBe('recovering')
    expect(changes).toContainEqual({ kind: 'service', projectId: 'prj_shop', serviceId: 'svc_api0001' })
    expect(await engine.whenIdle('svc_api0001', async () => 'checked')).toBeUndefined()

    const started = engine.start('svc_api0001', 'admin')
    await settle()
    expect(docker.calls).toContain('stop cid_api2')
    expect(docker.calls).not.toContain('start cid_api1')
    expect(app.db.get('SELECT status FROM deployments WHERE id = :id', { id: 'dep_api0002' })).toEqual({
      status: 'deploying',
    })

    release()
    await recovery
    await started
    expect(docker.calls.indexOf('stop cid_api2')).toBeLessThan(docker.calls.indexOf('start cid_api1'))
    expect(app.db.get('SELECT status, error FROM deployments WHERE id = :id', { id: 'dep_api0002' })).toEqual(
      {
        status: 'failed',
        error: 'Interrupted by a Space station restart',
      },
    )
    expect(engine.status(svc()).status).not.toBe('recovering')
    expect(engine.busy('svc_api0001')).toBe(false)

    // nothing left to recover: a second pass (Docker reconnected) touches nothing
    docker.calls.length = 0
    await engine.recoverInterrupted()
    expect(docker.calls.filter((x) => !x.startsWith('inspect'))).toEqual([])
  })
})
