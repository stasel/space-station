import { describe, expect, it } from 'vitest'
import {
  defaultSpec,
  type PortSpec,
  type ServiceSpec,
  serviceSpecSchema,
  specWarnings,
} from '../src/index.ts'

const base = defaultSpec({ type: 'image', image: 'nginx:alpine' })
const proxied = (containerPort: number, ...subdomains: string[]): PortSpec => ({
  containerPort,
  protocol: 'tcp',
  name: '',
  proxy: subdomains.map((subdomain) => ({ domainId: 'dom_1234567890', subdomain })),
  host: null,
})
const issues = (spec: ServiceSpec) =>
  serviceSpecSchema.safeParse(spec).error?.issues.map((i) => [i.path.join('.'), i.message]) ?? []

describe('proxied hostnames of one service', () => {
  it('rejects a hostname proxied to two ports: Caddy would only route the first', () => {
    expect(issues({ ...base, ports: [proxied(80, 'app'), proxied(8080, 'app')] })).toEqual([
      ['ports.1.proxy.0', 'This hostname already goes to port 80'],
    ])
  })
  it('still rejects a hostname listed twice on one port, and allows different hostnames', () => {
    expect(issues({ ...base, ports: [proxied(80, 'app', 'app')] })).toEqual([
      ['ports.0.proxy.1', 'Duplicate hostname'],
    ])
    expect(issues({ ...base, ports: [proxied(80, 'app'), proxied(8080, 'admin')] })).toEqual([])
  })
})

describe('host ports without an IP', () => {
  const exposed = (hostIp: string): ServiceSpec => ({
    ...base,
    ports: [{ ...proxied(5432), host: { hostPort: 5432, hostIp } }],
  })
  it('are flagged as published on every interface while no server LAN IP is set', () => {
    expect(specWarnings(exposed(''), { serverLanIp: '' })).toEqual([
      {
        level: 'danger',
        path: 'ports',
        message:
          'Port 5432 is published on every interface because no server LAN IP is set (Settings); Docker bypasses ufw/firewalld rules',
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
