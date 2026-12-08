import { describe, expect, it } from 'vitest'
import {
  defaultSpec,
  diffSpecs,
  type Mount,
  type PortSpec,
  type ServiceSpec,
  sameSpec,
} from '../src/index.ts'

// A staged edit that only reorders lists whose order has no effect is no change; one that changes which hostname
// comes first (SPACE_STATION_PUBLIC_DOMAIN, the health check's Host header) is, and the diff says so.

const DOMAIN = 'dom_1234567890'
const port = (containerPort: number, subdomains: string[] = [], hostPort?: number): PortSpec => ({
  containerPort,
  protocol: 'tcp',
  name: '',
  proxy: subdomains.map((subdomain) => ({ domainId: DOMAIN, subdomain })),
  host: hostPort ? { hostPort, hostIp: '' } : null,
})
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
    ports: [port(80, ['app']), port(443, [], 8443), port(53, [], 5353)],
    mounts: [volume('data', '/data'), volume('cache', '/cache'), volume('logs', '/var/log')],
    networking: networks('monitoring', 'backend'),
    variables: {
      A: { value: '1', secret: false, buildArg: false },
      B: { value: '2', secret: true, buildArg: false },
    },
  })

  it('ignores the order of ports, mounts, shared networks and variables', () => {
    const reordered = spec({
      ports: [port(53, [], 5353), port(80, ['app']), port(443, [], 8443)],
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

  it('ignores the order of hostnames as long as the first one stays first', () => {
    const a = spec({ ports: [port(80, ['app', 'www', 'shop']), port(8080, ['admin', 'api'])] })
    const b = spec({ ports: [port(80, ['app', 'shop', 'www']), port(8080, ['api', 'admin'])] })
    expect(sameSpec(a, b)).toBe(true)
    expect(diffSpecs(a, b, ctx)).toEqual([])
  })

  it('counts a changed value', () => {
    expect(
      sameSpec(applied, { ...applied, ports: [port(80, ['app']), port(443, [], 9443), port(53, [], 5353)] }),
    ).toBe(false)
    expect(
      sameSpec(applied, {
        ...applied,
        mounts: [volume('data', '/data'), volume('cache', '/cache', true), volume('logs', '/var/log')],
      }),
    ).toBe(false)
    expect(sameSpec(applied, { ...applied, networking: networks('monitoring') })).toBe(false)
  })

  it('counts a reorder that changes the first hostname, within a port or across ports', () => {
    const a = spec({ ports: [port(80, ['app', 'www']), port(8080, ['admin'])] })
    const withinPort = spec({ ports: [port(80, ['www', 'app']), port(8080, ['admin'])] })
    const acrossPorts = spec({ ports: [port(8080, ['admin']), port(80, ['app', 'www'])] })
    expect(sameSpec(a, withinPort)).toBe(false)
    expect(sameSpec(a, acrossPorts)).toBe(false)
    expect(diffSpecs(a, withinPort, ctx)).toEqual([
      {
        section: 'ports',
        label: 'First public hostname',
        kind: 'changed',
        before: 'app.example.com',
        after: 'www.example.com',
        impact: 'live',
      },
    ])
    expect(diffSpecs(a, acrossPorts, ctx).map((c) => [c.label, c.before, c.after])).toEqual([
      ['First public hostname', 'app.example.com', 'admin.example.com'],
    ])
  })

  it('does not list the first hostname again when a port entry already shows it', () => {
    const a = spec({ ports: [port(80, ['app'])] })
    expect(diffSpecs(a, spec({ ports: [port(80, ['web'])] }), ctx).map((c) => c.label)).toEqual([
      'Port 80/tcp',
    ])
    expect(diffSpecs(a, spec({ ports: [port(80, ['web', 'app'])] }), ctx).map((c) => c.label)).toEqual([
      'Port 80/tcp',
    ])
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
