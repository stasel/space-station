import { describe, expect, it } from 'vitest'
import {
  defaultSpec,
  diffSpecs,
  type Mount,
  type ServiceSpec,
  sameSpec,
  serviceSpecObject,
} from '../src/index.ts'
import { DOMAIN_ID, mapping, route } from './fixtures/ports.ts'

// A staged edit that only reorders lists whose order has no effect is no change; one that changes which hostname
// comes first (SPACE_STATION_PUBLIC_DOMAIN, the health check's Host header) is, and the diff says so.

/** HTTP addresses of the subdomains, all to one port. */
const routes = (containerPort: number, ...subdomains: string[]) =>
  subdomains.map((s) => route(s, containerPort))
const volume = (name: string, target: string, readOnly = false): Mount => ({
  type: 'volume',
  volume: name,
  target,
  readOnly,
})
const spec = (over: Partial<ServiceSpec> = {}): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'nginx:alpine' }),
  ...over,
})
const networks = (...shared: string[]) => ({ mode: 'bridge' as const, shared })
const ctx = { domainName: () => 'example.com' }

describe('sameSpec', () => {
  const applied = spec({
    ports: [mapping(443, 8443), mapping(53, 5353), mapping(53, 5353, { protocol: 'udp' })],
    routes: routes(80, 'app'),
    mounts: [volume('data', '/data'), volume('cache', '/cache'), volume('logs', '/var/log')],
    networking: networks('monitoring', 'backend'),
    variables: {
      A: { value: '1', secret: false, buildArg: false },
      B: { value: '2', secret: true, buildArg: false },
    },
  })

  it('ignores the order of port mappings, mounts, shared networks and variables', () => {
    const reordered = spec({
      ports: [mapping(53, 5353, { protocol: 'udp' }), mapping(53, 5353), mapping(443, 8443)],
      routes: routes(80, 'app'),
      mounts: [volume('logs', '/var/log'), volume('data', '/data'), volume('cache', '/cache')],
      networking: networks('backend', 'monitoring', 'backend'),
      variables: {
        B: { value: '2', secret: true, buildArg: false },
        A: { value: '1', secret: false, buildArg: false },
      },
    })
    expect(sameSpec(applied, reordered)).toBe(true)
    expect(diffSpecs(applied, reordered, ctx)).toEqual([])
  })

  it('ignores the order of HTTP addresses as long as the first one stays first', () => {
    const a = spec({ routes: [...routes(80, 'app', 'www', 'shop'), ...routes(8080, 'admin', 'api')] })
    const b = spec({
      routes: [
        ...routes(80, 'app', 'shop'),
        ...routes(8080, 'api'),
        ...routes(80, 'www'),
        ...routes(8080, 'admin'),
      ],
    })
    expect(sameSpec(a, b)).toBe(true)
    expect(diffSpecs(a, b, ctx)).toEqual([])
  })

  it('counts a changed value', () => {
    expect(
      sameSpec(applied, {
        ...applied,
        ports: [mapping(443, 9443), mapping(53, 5353), mapping(53, 5353, { protocol: 'udp' })],
      }),
    ).toBe(false)
    expect(sameSpec(applied, { ...applied, routes: routes(8080, 'app') })).toBe(false)
    expect(
      sameSpec(applied, {
        ...applied,
        mounts: [volume('data', '/data'), volume('cache', '/cache', true), volume('logs', '/var/log')],
      }),
    ).toBe(false)
    expect(sameSpec(applied, { ...applied, networking: networks('monitoring') })).toBe(false)
  })

  it('counts a reorder that changes the first HTTP address, to the same port or another one', () => {
    const a = spec({ routes: [...routes(80, 'app', 'www'), ...routes(8080, 'admin')] })
    const samePort = spec({ routes: [...routes(80, 'www', 'app'), ...routes(8080, 'admin')] })
    const otherPort = spec({ routes: [...routes(8080, 'admin'), ...routes(80, 'app', 'www')] })
    expect(sameSpec(a, samePort)).toBe(false)
    expect(sameSpec(a, otherPort)).toBe(false)
    expect(diffSpecs(a, samePort, ctx)).toEqual([
      {
        section: 'routes',
        label: 'First HTTP address',
        kind: 'changed',
        before: 'app.example.com',
        after: 'www.example.com',
        impact: 'live',
      },
    ])
    expect(diffSpecs(a, otherPort, ctx).map((c) => [c.label, c.before, c.after])).toEqual([
      ['First HTTP address', 'app.example.com', 'admin.example.com'],
    ])
  })

  it('does not list the first HTTP address again when an entry of its own already shows it', () => {
    const a = spec({ routes: routes(80, 'app') })
    expect(diffSpecs(a, spec({ routes: routes(80, 'web') }), ctx).map((c) => c.label)).toEqual([
      'HTTP app.example.com',
      'HTTP web.example.com',
    ])
    expect(diffSpecs(a, spec({ routes: routes(80, 'web', 'app') }), ctx).map((c) => c.label)).toEqual([
      'HTTP web.example.com',
    ])
  })

  it("lists an HTTP address's proxy options as a live change of it, and loads an address stored without them", () => {
    const a = spec({ routes: routes(3000, 'speed') })
    const tuned = spec({ routes: [{ ...route('speed', 3000), bufferRequests: true, http3: false }] })
    expect(sameSpec(a, tuned)).toBe(false)
    expect(diffSpecs(a, tuned, ctx)).toEqual([
      {
        section: 'routes',
        label: 'HTTP speed.example.com',
        kind: 'changed',
        before: 'port 3000',
        after: 'port 3000, buffers uploads, no HTTP/3',
        impact: 'live',
      },
    ])
    // what a build before the options stored: the defaults, so no change
    const stored = serviceSpecObject.parse({
      ...a,
      routes: [{ domainId: DOMAIN_ID, subdomain: 'speed', containerPort: 3000 }],
    })
    expect(stored.routes).toEqual([route('speed', 3000)])
    expect(sameSpec(a, stored)).toBe(true)
  })

  it('keeps the order of commands, entrypoints and health check commands', () => {
    const a = spec()
    const cmd = (command: string[]) => ({ ...a, deploy: { ...a.deploy, command } })
    expect(sameSpec(cmd(['serve', '--port', '80']), cmd(['--port', '80', 'serve']))).toBe(false)
    const entry = (entrypoint: string[]) => ({ ...a, deploy: { ...a.deploy, entrypoint } })
    expect(sameSpec(entry(['tini', '--']), entry(['--', 'tini']))).toBe(false)
    const check = (command: string[]) => ({
      ...a,
      deploy: { ...a.deploy, healthcheck: { type: 'command' as const, command, intervalSeconds: 10 } },
    })
    expect(sameSpec(check(['curl', '-f', 'localhost']), check(['localhost', '-f', 'curl']))).toBe(false)
  })
})
