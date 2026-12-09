import { describe, expect, it } from 'vitest'
import { defaultSpec, type ServiceSpec, serviceSpecSchema, specWarnings } from '../src/index.ts'
import { mapping, route } from './fixtures/ports.ts'

const base = defaultSpec({ type: 'image', image: 'nginx:alpine' })
const issues = (spec: ServiceSpec) =>
  serviceSpecSchema.safeParse(spec).error?.issues.map((i) => [i.path.join('.'), i.message]) ?? []

describe('HTTP addresses of one service', () => {
  it('rejects a hostname that goes to two ports: Caddy would only route the first', () => {
    expect(issues({ ...base, routes: [route('app', 80), route('app', 8080)] })).toEqual([
      ['routes.1.subdomain', 'This hostname already goes to port 80'],
    ])
  })
  it('still rejects a hostname listed twice for one port, and allows different hostnames', () => {
    expect(issues({ ...base, routes: [route('app', 80), route('app', 80)] })).toEqual([
      ['routes.1.subdomain', 'This hostname is listed twice'],
    ])
    expect(issues({ ...base, routes: [route('app', 80), route('admin', 8080)] })).toEqual([])
  })
})

describe('host ports without an IP', () => {
  const exposed = (hostIp: string): ServiceSpec => ({
    ...base,
    ports: [mapping(5432, 5432, { hostIp })],
  })
  it('are flagged as published on every interface while no server LAN IP is set', () => {
    expect(specWarnings(exposed(''), { serverLanIp: '' })).toEqual([
      {
        level: 'danger',
        path: 'ports',
        message:
          'Host port 5432 is published on every interface because no server LAN IP is set (Settings); Docker bypasses ufw/firewalld rules',
      },
    ])
  })
  it('are fine once a LAN IP is set, or when the settings are not known', () => {
    expect(specWarnings(exposed(''), { serverLanIp: '192.168.1.10' })).toEqual([])
    expect(specWarnings(exposed(''))).toEqual([])
  })
  it('do not double the warning of an explicit 0.0.0.0', () => {
    expect(specWarnings(exposed('0.0.0.0'), { serverLanIp: '' }).map((w) => w.level)).toEqual(['warning'])
  })
})
