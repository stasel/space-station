import { defaultSpec, diffSpecs, type ServiceSpec } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import { containerCreateOptions, containerFingerprint } from '#/engine/spec-to-container.ts'
import { mapping, route } from '../../../../packages/shared/test/fixtures/ports.ts'

// Port mappings and HTTP addresses on the server: a change needs a new container exactly when the container's
// fingerprint changes. No database, no Docker.

const base = defaultSpec({ type: 'image', image: 'postgres:18' })
const bridge = (ports: ServiceSpec['ports'], routes: ServiceSpec['routes'] = []): ServiceSpec => ({
  ...base,
  ports,
  routes,
})
const host = (ports: ServiceSpec['ports'], routes: ServiceSpec['routes'] = []): ServiceSpec => ({
  ...bridge(ports, routes),
  networking: { mode: 'host', shared: [] },
})

describe('the impact of a change to mappings or HTTP addresses', () => {
  /** Valid specs that differ only in their mappings, HTTP addresses and network mode, a few only in their order. */
  const specs: Record<string, ServiceSpec> = {
    none: bridge([]),
    'one mapping': bridge([mapping(5432, 15432)]),
    'on loopback': bridge([mapping(5432, 15432, { hostIp: '127.0.0.1' })]),
    'another host port': bridge([mapping(5432, 15433)]),
    'another container port': bridge([mapping(5433, 15432)]),
    udp: bridge([mapping(5432, 15432, { protocol: 'udp' })]),
    'two on one port': bridge([mapping(5432, 15432), mapping(5432, 25432, { hostIp: '127.0.0.1' })]),
    'two on one port, reordered': bridge([
      mapping(5432, 25432, { hostIp: '127.0.0.1' }),
      mapping(5432, 15432),
    ]),
    'an address': bridge([], [route('app', 80)]),
    'the address to another port': bridge([], [route('app', 8080)]),
    'two addresses': bridge([], [route('app', 80), route('www', 80)]),
    'two addresses, reordered': bridge([], [route('www', 80), route('app', 80)]),
    'a mapping and an address': bridge([mapping(5432, 15432)], [route('app', 80)]),
    'host network': host([]),
    'host network, a port': host([mapping(8123)]),
    'host network, a port on loopback': host([mapping(8123, 8123, { hostIp: '127.0.0.1' })]),
    'host network, a port and an address': host([mapping(8123)], [route('home', 8123)]),
    'host network, udp': host([mapping(5353, 5353, { protocol: 'udp' })]),
  }
  const fp = (s: ServiceSpec) => containerFingerprint(s, { A: '1' }, 'sha256:img')

  it('is restart exactly when the container fingerprint changes', () => {
    const names = Object.keys(specs)
    let restarts = 0
    for (const a of names)
      for (const b of names) {
        const before = specs[a] as ServiceSpec
        const after = specs[b] as ServiceSpec
        const restart = diffSpecs(before, after).some((c) => c.impact === 'restart')
        expect(restart, `${a} → ${b}`).toBe(fp(before) !== fp(after))
        if (restart) restarts++
      }
    // the matrix has both outcomes
    expect(restarts).toBeGreaterThan(0)
    expect(restarts).toBeLessThan(names.length * names.length)
  })

  it('publishes exactly the mappings of a bridge container, and nothing in host network mode', () => {
    const lan = (s: ServiceSpec) =>
      containerCreateOptions({
        instanceId: 'inst',
        projectSlug: 'shop',
        serviceSlug: 'db',
        serviceId: 'svc_1234567890',
        deploymentId: 'dep_1234567890',
        seq: 1,
        spec: s,
        env: {},
        image: 'sha256:img',
        serverLanIp: '192.168.1.10',
      }).HostConfig?.PortBindings
    expect(lan(specs['two on one port'] as ServiceSpec)).toEqual({
      '5432/tcp': [
        { HostIp: '192.168.1.10', HostPort: '15432' },
        { HostIp: '127.0.0.1', HostPort: '25432' },
      ],
    })
    expect(lan(specs['an address'] as ServiceSpec)).toEqual({})
    expect(lan(specs['host network, a port'] as ServiceSpec)).toEqual({})
  })
})
