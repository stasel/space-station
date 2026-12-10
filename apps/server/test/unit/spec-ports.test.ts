import { chooseStrategy, defaultSpec, diffSpecs, type ServiceSpec } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import { containerCreateOptions, containerFingerprint } from '#/engine/spec-to-container.ts'
import { mapping, route } from '../../../../packages/shared/test/fixtures/ports.ts'

// Port mappings, HTTP addresses and capabilities on the server: a change needs a new container exactly when the
// container's fingerprint changes, and a list Docker takes as a set changes neither in another order. No database,
// no Docker.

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
/**
 * Added and dropped capabilities, with a memory limit (a live change) of `memoryMb`. Every one has a limit: removing
 * one needs a new container (removesLiveLimit), which the engine sees apart from the fingerprint.
 */
const caps = (capAdd: string[], capDrop: string[], memoryMb = 256): ServiceSpec => ({
  ...base,
  resources: { ...base.resources, memoryMb },
  advanced: { ...base.advanced, capAdd, capDrop },
})

describe('the impact of a change to mappings, HTTP addresses or capabilities', () => {
  /**
   * Valid specs that differ only in their mappings, HTTP addresses, network mode or capabilities, a few only in their
   * order.
   */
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
    capabilities: caps(['NET_ADMIN', 'SYS_TIME'], ['MKNOD', 'CHOWN']),
    'capabilities, reordered': caps(['SYS_TIME', 'NET_ADMIN'], ['CHOWN', 'MKNOD']),
    'capabilities, reordered, another memory limit': caps(['SYS_TIME', 'NET_ADMIN'], ['MKNOD', 'CHOWN'], 512),
    'another capability': caps(['NET_ADMIN'], ['MKNOD', 'CHOWN']),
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

describe('capabilities in another order', () => {
  it('keep the fingerprint, so a live change with them is live in the review and in the deploy', () => {
    const before = caps(['NET_ADMIN', 'SYS_TIME'], ['MKNOD', 'CHOWN'])
    // NET_ADMIN unticked and ticked again in the picker goes to the end; the memory limit goes up
    const after = caps(['SYS_TIME', 'NET_ADMIN'], ['CHOWN', 'MKNOD'], 512)
    const changes = diffSpecs(before, after)
    expect(changes.map((c) => [c.label, c.impact])).toEqual([['Memory limit', 'live']])
    // the review predicts it from the diff; the engine goes live only when the fingerprints match
    expect(
      chooseStrategy(
        changes.some((c) => c.impact === 'restart'),
        after,
        before,
      ),
    ).toBe('live')
    const fp = (s: ServiceSpec) => containerFingerprint(s, { A: '1' }, 'sha256:img')
    expect(fp(after)).toBe(fp(before))
    // another set is another container
    expect(fp(caps(['NET_ADMIN'], ['MKNOD', 'CHOWN']))).not.toBe(fp(before))
  })
})
