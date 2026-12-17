import { defaultSpec, type ServiceSpec, SLUG_RE } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import {
  EDGE_NETWORK,
  INTERNAL_NETWORK,
  isNamesNetwork,
  projectNamesNetwork,
  projectNetwork,
  sharedNamesNetwork,
  sharedNetwork,
} from '#/core/naming.ts'
import { ensureNetwork, syncNames } from '#/engine/infra.ts'
import {
  containerCreateOptions,
  containerFingerprint,
  containerHostname,
  desiredNetworksForActive,
  NAMES_PRIORITY,
  namesNetworksFor,
  networksFor,
} from '#/engine/spec-to-container.ts'

// The private names (`db`, `db.shop.internal`) of a service lead only to its active container: the names networks
// carry them for the active container, and every active container asks those first (endpoint priority). The engine
// side (when a container joins and leaves them) is in engine-deploy-run.test.ts; Docker's own behaviour in
// test/docker/private-dns.test.ts.

const base = defaultSpec({ type: 'image', image: 'nginx:alpine' })
const spec = (shared: string[] = [], proxied = false): ServiceSpec => ({
  ...base,
  networking: { mode: 'bridge', shared },
  routes: proxied
    ? [
        {
          domainId: 'dom_1234567890',
          subdomain: 'www',
          containerPort: 80,
          bufferRequests: false,
          http3: true,
        },
      ]
    : [],
})
const hostMode: ServiceSpec = { ...base, networking: { mode: 'host', shared: [] } }

describe('names network names', () => {
  it('are their own: never a project, shared or panel network, nor each other', () => {
    expect(projectNamesNetwork('shop')).toBe('p-shop_names')
    expect(sharedNamesNetwork('shop')).toBe('s-shop_names')
    // slugs have no "_", so no slug makes p-<slug> or s-<slug> end in _names
    expect(SLUG_RE.test('shop_names')).toBe(false)
    for (const slug of ['shop', 'names', 'p', 's', 'edge', 'internal', 'a-names', 'x-edge']) {
      for (const names of [projectNamesNetwork(slug), sharedNamesNetwork(slug)]) {
        expect(isNamesNetwork(names)).toBe(true)
        expect(names).not.toBe(EDGE_NETWORK)
        expect(names).not.toBe(INTERNAL_NETWORK)
        for (const other of ['shop', 'names', slug, `${slug}-names`])
          expect([projectNetwork(other), sharedNetwork(other)]).not.toContain(names)
      }
      expect(projectNamesNetwork(slug)).not.toBe(sharedNamesNetwork(slug))
    }
    for (const other of ['p-shop', 's-shop', EDGE_NETWORK, INTERNAL_NETWORK, 'shop_names', 'p-Shop_names'])
      expect(isNamesNetwork(other)).toBe(false)
  })
})

describe('the networks of a service container', () => {
  it('are created with the private names on the project and shared networks, as before', () => {
    expect(Object.fromEntries(networksFor(spec(['data'], true), 'shop', 'db'))).toEqual({
      'p-shop': ['db', 'db.shop.internal'],
      's-data': ['db.shop.internal'],
      [EDGE_NETWORK]: [],
    })
    const o = containerCreateOptions({
      instanceId: 'inst',
      projectSlug: 'shop',
      serviceSlug: 'db',
      serviceId: 'svc_1234567890',
      deploymentId: 'dep_1234567890',
      seq: 3,
      spec: spec(['data']),
      env: {},
      image: 'sha256:abc',
      serverLanIp: '',
    })
    // a new container is on no names network: it joins them when it becomes active
    expect(Object.keys(o.NetworkingConfig?.EndpointsConfig ?? {})).toEqual(['p-shop', 's-data'])
    expect(o.Hostname).toBe('db.shop.internal')
    expect(containerHostname(spec(), 'shop', 'db')).toBe('db.shop.internal')
  })

  it('of the active one add the names networks: both names on the project one, the full name on a shared one', () => {
    expect(Object.fromEntries(namesNetworksFor(spec(['data', 'logs']), 'shop', 'db'))).toEqual({
      'p-shop_names': ['db', 'db.shop.internal'],
      's-data_names': ['db.shop.internal'],
      's-logs_names': ['db.shop.internal'],
    })
    expect(Object.fromEntries(desiredNetworksForActive(spec(['data'], true), 'shop', 'db'))).toEqual({
      'p-shop': ['db', 'db.shop.internal'],
      's-data': ['db.shop.internal'],
      [EDGE_NETWORK]: [],
      'p-shop_names': ['db', 'db.shop.internal'],
      's-data_names': ['db.shop.internal'],
    })
    expect(namesNetworksFor(hostMode, 'shop', 'db').size).toBe(0)
    expect(desiredNetworksForActive(hostMode, 'shop', 'db').size).toBe(0)
  })

  it('never enter the fingerprint, so a container is never recreated for them', () => {
    const env = { A: '1' }
    const fp = containerFingerprint(spec(), env, 'sha256:abc')
    expect(containerFingerprint(spec(['data', 'logs']), env, 'sha256:abc')).toBe(fp)
    expect(containerFingerprint(spec(['data']), env, 'sha256:abc')).toBe(fp)
  })
})

// ── ensureNetwork and syncNames against an in-memory Docker ────────────────────────────────────────────────────

const dockerError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })

interface Endpoint {
  Aliases?: string[]
  GwPriority?: number
}

class FakeDocker {
  readonly calls: string[] = []
  readonly networks = new Map<string, { Labels: Record<string, string>; Internal: boolean }>()
  readonly containers = new Map<string, Map<string, Endpoint>>()
  /** Networks whose connect fails. */
  readonly broken = new Set<string>()

  getContainer(id: string) {
    return {
      inspect: async () => {
        const nets = this.containers.get(id)
        if (!nets) throw dockerError(404, 'no such container')
        return { Id: id, NetworkSettings: { Networks: Object.fromEntries(nets) } }
      },
    }
  }

  getNetwork(name: string) {
    return {
      inspect: async () => {
        const n = this.networks.get(name)
        if (!n) throw dockerError(404, 'no such network')
        return { Name: name, Labels: n.Labels }
      },
      connect: async (o: { Container: string; EndpointConfig: Endpoint }) => {
        if (this.broken.has(name)) throw dockerError(500, 'connect failed')
        this.calls.push(`connect ${name} ${o.Container}`)
        this.containers.get(o.Container)?.set(name, o.EndpointConfig)
      },
      disconnect: async (o: { Container: string }) => {
        this.calls.push(`disconnect ${name} ${o.Container}`)
        this.containers.get(o.Container)?.delete(name)
      },
    }
  }

  async createNetwork(o: { Name: string; Labels: Record<string, string>; Internal?: boolean }) {
    this.calls.push(`create ${o.Name}`)
    this.networks.set(o.Name, { Labels: o.Labels, Internal: !!o.Internal })
  }
}

/** `shared`: the shared networks the panel has a record of (rows of the Networks page). */
function setup(shared: string[] = ['data']) {
  const docker = new FakeDocker()
  const holder = new DockerHolder()
  holder.conn = { docker } as never
  holder.error = null
  const db = {
    all: (sql: string) => {
      expect(sql).toBe('SELECT slug FROM networks')
      return shared.map((slug) => ({ slug }))
    },
    // no network has address settings: Docker picks (network-settings.test.ts has those that do)
    get: () => undefined,
  }
  const app = { docker: holder, db, instanceId: 'inst' } as unknown as App
  return { app, docker, holder }
}

const ours = { 'space-station.managed': 'true', 'space-station.instance': 'inst' }
const active = (shared: string[] = []) => ({ spec: spec(shared), projectSlug: 'shop', serviceSlug: 'db' })

describe('ensureNetwork', () => {
  it('makes names networks internal (no gateway, never the default route) and only those', async () => {
    const { app, docker } = setup()
    await ensureNetwork(app, 'p-shop_names', { 'space-station.project': 'shop' })
    await ensureNetwork(app, 'p-shop', { 'space-station.project': 'shop' })
    expect(docker.networks.get('p-shop_names')).toEqual({
      Labels: {
        ...ours,
        'space-station.role': 'network',
        'space-station.network': 'p-shop_names',
        'space-station.project': 'shop',
      },
      Internal: true,
    })
    expect(docker.networks.get('p-shop')?.Internal).toBe(false)
  })

  it('refuses a names network Space station did not create', async () => {
    const { app, docker } = setup()
    docker.networks.set('p-shop_names', { Labels: { 'space-station.managed': 'true' }, Internal: false })
    await expect(ensureNetwork(app, 'p-shop_names')).rejects.toThrow(/was not created by this Space station/)
  })
})

describe('syncNames', () => {
  it('puts the active container on its names networks with its private names and the names priority', async () => {
    const { app, docker } = setup()
    docker.containers.set('c1', new Map([['p-shop', { Aliases: ['db', 'db.shop.internal'] }]]))
    expect(await syncNames(app, 'c1', active(['data']))).toEqual({
      joined: ['p-shop_names', 's-data_names'],
      left: [],
      failed: [],
    })
    expect(Object.fromEntries(docker.containers.get('c1') ?? [])).toEqual({
      'p-shop': { Aliases: ['db', 'db.shop.internal'] },
      'p-shop_names': { Aliases: ['db', 'db.shop.internal'], GwPriority: NAMES_PRIORITY },
      's-data_names': { Aliases: ['db.shop.internal'], GwPriority: NAMES_PRIORITY },
    })
    expect(docker.networks.get('s-data_names')?.Labels['space-station.project']).toBe('shop')
    // already there: nothing to do
    docker.calls.length = 0
    expect(await syncNames(app, 'c1', active(['data']))).toEqual({ joined: [], left: [], failed: [] })
    expect(docker.calls).toEqual([])
  })

  it('leaves the names networks it no longer needs, and no other network', async () => {
    const { app, docker } = setup()
    const names = { Aliases: ['db.shop.internal'], GwPriority: NAMES_PRIORITY }
    docker.containers.set(
      'c1',
      new Map<string, Endpoint>([
        ['p-shop', {}],
        ['s-data', {}],
        [EDGE_NETWORK, {}],
        ['p-shop_names', names],
        ['s-data_names', names],
      ]),
    )
    expect(await syncNames(app, 'c1', active())).toEqual({ joined: [], left: ['s-data_names'], failed: [] })
    // not active (any more): off every names network
    expect(await syncNames(app, 'c1', null)).toEqual({ joined: [], left: ['p-shop_names'], failed: [] })
    expect([...(docker.containers.get('c1')?.keys() ?? [])]).toEqual(['p-shop', 's-data', EDGE_NETWORK])
  })

  it('never makes or joins the names network of a shared network Space station has no record of', async () => {
    // a deploy, live update or rollback of settings that name a shared network deleted since, say
    const { app, docker } = setup(['data'])
    docker.containers.set('c1', new Map([['p-shop', {}]]))
    expect(await syncNames(app, 'c1', active(['data', 'gone']))).toEqual({
      joined: ['p-shop_names', 's-data_names'],
      left: [],
      failed: ['s-gone_names: the shared network gone no longer exists'],
    })
    expect(docker.networks.has('s-gone_names')).toBe(false)
    expect(docker.calls).not.toContain('connect s-gone_names c1')
    // no record of any: only the project's names network
    const none = setup([])
    none.docker.containers.set('c1', new Map())
    expect((await syncNames(none.app, 'c1', active(['data']))).joined).toEqual(['p-shop_names'])
    expect(none.docker.networks.has('s-data_names')).toBe(false)
  })

  it('never throws: what it cannot do is reported, the rest still done', async () => {
    const { app, docker, holder } = setup()
    docker.containers.set('c1', new Map())
    docker.broken.add('p-shop_names')
    const r = await syncNames(app, 'c1', active(['data']))
    expect(r.joined).toEqual(['s-data_names'])
    expect(r.failed).toEqual(['p-shop_names: connect failed'])
    // a container that is gone is on no network
    expect(await syncNames(app, 'gone', active())).toEqual({ joined: [], left: [], failed: [] })
    holder.conn = null
    holder.error = 'connect ENOENT /var/run/docker.sock'
    expect((await syncNames(app, 'c1', null)).failed).toEqual([
      'names networks: connect ENOENT /var/run/docker.sock',
    ])
  })
})
