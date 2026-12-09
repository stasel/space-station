import { describe, expect, it } from 'vitest'
import {
  type ExposedPort,
  HTTP_PORT_PREFERENCE,
  isLikelyHttpPort,
  NON_HTTP_PORTS,
  type PortReference,
  portReference,
  suggestHttpPort,
} from '../src/index.ts'

const tcp = (...ports: number[]): ExposedPort[] => ports.map((port) => ({ port, protocol: 'tcp' }))
const udp = (...ports: number[]): ExposedPort[] => ports.map((port) => ({ port, protocol: 'udp' }))

describe('isLikelyHttpPort', () => {
  it('knows the ports web servers and frameworks default to', () => {
    for (const p of [80, 3000, 4000, 5000, 8000, 8080, 8081]) expect(isLikelyHttpPort(p)).toBe(true)
  })

  it('is false for HTTPS, other and well-known non-HTTP ports', () => {
    for (const p of [443, 8443, 22, 5432, 6379, 9000, 1025, 0, 65536]) expect(isLikelyHttpPort(p)).toBe(false)
  })
})

describe('suggestHttpPort', () => {
  it("suggests the proxied row's own port, even when a likelier one exists", () => {
    expect(suggestHttpPort(tcp(80, 8080), { port: 9000, protocol: 'tcp' })).toBe(9000)
    expect(suggestHttpPort([], { port: 1234, protocol: 'tcp' })).toBe(1234)
  })

  it('looks past an own port that cannot be HTTP: UDP or well-known non-HTTP', () => {
    expect(suggestHttpPort(tcp(5432, 8080), { port: 5432, protocol: 'tcp' })).toBe(8080)
    expect(suggestHttpPort(tcp(3000), { port: 3000, protocol: 'udp' })).toBe(3000)
    expect(suggestHttpPort(tcp(6379), { port: 6379, protocol: 'tcp' })).toBeNull()
  })

  it('prefers 80, 8080, 3000, 8000, 5000, 8081, 4000 in that order among several ports', () => {
    expect(HTTP_PORT_PREFERENCE).toEqual([80, 8080, 3000, 8000, 5000, 8081, 4000])
    // each preferred port beats every port after it, whatever order the candidates come in
    for (let i = 0; i < HTTP_PORT_PREFERENCE.length; i++) {
      const rest = HTTP_PORT_PREFERENCE.slice(i)
      expect(suggestHttpPort(tcp(...[...rest].reverse(), 9999))).toBe(HTTP_PORT_PREFERENCE[i])
    }
    expect(suggestHttpPort(tcp(443, 3000, 22))).toBe(3000)
    expect(suggestHttpPort(tcp(8443, 4000))).toBe(4000)
  })

  it('never points a subdomain at an HTTPS port it was not put on: the proxy forwards plain HTTP', () => {
    // caddy or nginx with 80 in the table: the spare 443 speaks TLS
    expect(suggestHttpPort(tcp(443))).toBeNull()
    expect(suggestHttpPort(tcp(443, 8443))).toBeNull()
    expect(suggestHttpPort([...tcp(443), ...udp(443)])).toBeNull()
    expect(suggestHttpPort(tcp(443, 80))).toBe(80)
    expect(suggestHttpPort(tcp(8443, 9000))).toBe(9000)
    // a row the user put on 443 keeps it
    expect(suggestHttpPort(tcp(80), { port: 443, protocol: 'tcp' })).toBe(443)
  })

  it('takes the only candidate, but does not guess among several unknown ports', () => {
    expect(suggestHttpPort(tcp(9000))).toBe(9000)
    expect(suggestHttpPort(tcp(9000, 9000))).toBe(9000)
    expect(suggestHttpPort(tcp(9000, 9001))).toBeNull()
  })

  it('never suggests a well-known non-HTTP port or a UDP port', () => {
    for (const p of Object.keys(NON_HTTP_PORTS).map(Number)) {
      expect(suggestHttpPort(tcp(p))).toBeNull()
      expect(suggestHttpPort([], { port: p, protocol: 'tcp' })).toBeNull()
    }
    // gitea: SSH and the web UI
    expect(suggestHttpPort(tcp(22, 3000))).toBe(3000)
    expect(suggestHttpPort(udp(80, 8080))).toBeNull()
    expect(suggestHttpPort([...udp(80), ...tcp(5432)])).toBeNull()
  })

  it('is null for no candidates, and ignores invalid numbers', () => {
    expect(suggestHttpPort([])).toBeNull()
    expect(suggestHttpPort([], null)).toBeNull()
    expect(suggestHttpPort(tcp(0, 70000, 1.5))).toBeNull()
    expect(suggestHttpPort(tcp(0, 8080))).toBe(8080)
  })
})

describe('portReference', () => {
  const none = { ports: [], exposed: [] }
  const unused = { ports: [], routes: [] }
  const ref = (port: number, protocol: 'tcp' | 'udp', more: Partial<PortReference> = {}): PortReference => ({
    port,
    protocol,
    listening: false,
    exposed: false,
    loopbackOnly: false,
    forwarded: false,
    routed: false,
    ...more,
  })

  it('merges listening and exposed ports and marks which is which', () => {
    const found = {
      ports: [
        { port: 8080, protocol: 'tcp' as const, loopbackOnly: false },
        { port: 9090, protocol: 'tcp' as const, loopbackOnly: true },
      ],
      exposed: tcp(8080, 80),
    }
    expect(portReference(found, unused)).toEqual([
      ref(80, 'tcp', { exposed: true }),
      ref(8080, 'tcp', { listening: true, exposed: true }),
      ref(9090, 'tcp', { listening: true, loopbackOnly: true }),
    ])
  })

  it('keeps the ports mappings and HTTP addresses use, and says which, matching the protocol', () => {
    const found = {
      ports: [
        { port: 53, protocol: 'udp' as const, loopbackOnly: false },
        { port: 53, protocol: 'tcp' as const, loopbackOnly: false },
      ],
      exposed: tcp(80, 443),
    }
    const used = {
      ports: [
        { containerPort: 53, protocol: 'tcp' as const },
        { containerPort: 443, protocol: 'udp' as const },
        { containerPort: null, protocol: 'tcp' as const },
      ],
      routes: [{ containerPort: 80 }, { containerPort: 53 }, { containerPort: null }],
    }
    expect(portReference(found, used)).toEqual([
      ref(53, 'tcp', { listening: true, forwarded: true, routed: true }),
      ref(53, 'udp', { listening: true }),
      ref(80, 'tcp', { exposed: true, routed: true }),
      ref(443, 'tcp', { exposed: true }),
    ])
  })

  it('sorts by port with TCP before UDP, and is loopback-only only if every socket is', () => {
    const found = {
      ports: [
        { port: 5353, protocol: 'udp' as const, loopbackOnly: false },
        { port: 5353, protocol: 'tcp' as const, loopbackOnly: true },
        { port: 5353, protocol: 'tcp' as const, loopbackOnly: false },
        { port: 22, protocol: 'tcp' as const, loopbackOnly: true },
      ],
      exposed: [],
    }
    expect(portReference(found, unused).map((o) => [`${o.port}/${o.protocol}`, o.loopbackOnly])).toEqual([
      ['22/tcp', true],
      ['5353/tcp', false],
      ['5353/udp', false],
    ])
  })

  it('lists single exposed ports but not the ports of an exposed range nobody listens on', () => {
    const range = udp(...Array.from({ length: 100 }, (_, i) => 50000 + i))
    const found = {
      ports: [{ port: 50042, protocol: 'udp' as const, loopbackOnly: false }],
      exposed: [...range, ...tcp(8080, 8080)],
    }
    expect(portReference(found, unused)).toEqual([
      ref(8080, 'tcp', { exposed: true }),
      ref(50042, 'udp', { listening: true, exposed: true }),
    ])
  })

  it('takes ranges already grouped (as ports.exposed sends them) as exposed too', () => {
    const found = {
      ports: [
        { port: 50042, protocol: 'udp' as const, loopbackOnly: false },
        { port: 50043, protocol: 'tcp' as const, loopbackOnly: false },
      ],
      exposed: tcp(8080),
      ranges: [{ start: 50000, end: 50099, protocol: 'udp' as const }],
    }
    expect(portReference(found, unused)).toEqual([
      ref(8080, 'tcp', { exposed: true }),
      ref(50042, 'udp', { listening: true, exposed: true }),
      // the range is UDP only
      ref(50043, 'tcp', { listening: true }),
    ])
  })

  it('is empty when nothing was found', () => {
    expect(portReference(none, unused)).toEqual([])
    expect(portReference(none, { ports: [{ containerPort: 80, protocol: 'tcp' }], routes: [] })).toEqual([])
  })
})
