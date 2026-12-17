import { describe, expect, it } from 'vitest'
import { defaultSpec, describeNewService, SECRET_MASK, type ServiceSpec } from '../src/index.ts'

// The review of a staged new service lists what it is created with, not only its image.

const DOMAIN = 'dom_1234567890'
const ctx = { domainName: (id: string) => (id === DOMAIN ? 'example.com' : undefined) }
const spec = (over: Partial<ServiceSpec> = {}): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'postgres:18' }),
  ...over,
})
const rows = (s: ServiceSpec) => describeNewService(s, ctx).map((c) => [c.section, c.label, c.after])

describe('describeNewService', () => {
  it('lists only the source of a service with every setting at its default', () => {
    expect(rows(spec())).toEqual([['source', 'Source', 'postgres:18']])
    const github = defaultSpec({
      type: 'github',
      repo: 'acme/shop',
      branch: 'main',
      commit: null,
      rootDir: '',
      dockerfile: 'Dockerfile',
      target: '',
    })
    expect(rows(github)).toEqual([['source', 'Source', 'github.com/acme/shop · main']])
  })

  it('lists the build settings of a GitHub service that are not the default', () => {
    const github = defaultSpec({
      type: 'github',
      repo: 'acme/shop',
      branch: 'main',
      commit: null,
      rootDir: 'apps/api',
      dockerfile: 'deploy/Dockerfile.prod',
      target: 'runtime',
    })
    expect(rows(github)).toEqual([
      ['source', 'Source', 'github.com/acme/shop · main'],
      ['source', 'Root directory', 'apps/api'],
      ['source', 'Dockerfile path', 'deploy/Dockerfile.prod'],
      ['source', 'Build target', 'runtime'],
    ])
  })

  it('shows each port mapping by its host port and each HTTP address by its hostname', () => {
    const s = spec({
      ports: [
        { containerPort: 8080, protocol: 'tcp', hostPort: 15432, hostIp: '' },
        { containerPort: 9000, protocol: 'udp', hostPort: 9000, hostIp: '127.0.0.1' },
      ],
      routes: [
        { domainId: DOMAIN, subdomain: 'app', containerPort: 3000, bufferRequests: false, http3: true },
        { domainId: DOMAIN, subdomain: '@', containerPort: 3000, bufferRequests: false, http3: true },
      ],
    })
    expect(rows(s)).toEqual([
      ['source', 'Source', 'postgres:18'],
      ['ports', 'Host port 15432/tcp', 'container port 8080'],
      ['ports', 'Host port 127.0.0.1:9000/udp', 'container port 9000'],
      ['routes', 'HTTP app.example.com', 'port 3000'],
      ['routes', 'HTTP example.com', 'port 3000'],
    ])
  })

  it('shows volumes and bind mounts', () => {
    const s = spec({
      mounts: [
        { type: 'volume', volume: 'pgdata', target: '/var/lib/postgresql', readOnly: false },
        { type: 'bind', source: '/srv/backups', target: '/backups', readOnly: true },
      ],
    })
    expect(rows(s).slice(1)).toEqual([
      ['mounts', 'Mount /var/lib/postgresql', 'volume pgdata → /var/lib/postgresql'],
      ['mounts', 'Mount /backups', '/srv/backups → /backups (read-only)'],
    ])
  })

  it('counts the variables and the secrets among them, and never shows a value', () => {
    const s = spec({
      variables: {
        POSTGRES_USER: { value: 'app-user', secret: false, buildArg: false },
        POSTGRES_PASSWORD: { value: 'hunter2-very-secret', secret: true, buildArg: false },
        PGDATA: { value: '/var/lib/postgresql/data', secret: false, buildArg: false },
      },
    })
    const out = describeNewService(s, ctx)
    expect(out.map((c) => [c.label, c.after])).toEqual([
      ['Source', 'postgres:18'],
      ['Variables', '3 (1 secret)'],
    ])
    const text = JSON.stringify(out)
    for (const value of ['app-user', 'hunter2-very-secret', '/var/lib/postgresql/data', SECRET_MASK])
      expect(text).not.toContain(value)
    expect(rows(spec({ variables: { A: { value: 'a', secret: false, buildArg: false } } })).slice(1)).toEqual(
      [['variables', 'Variables', '1']],
    )
  })

  it('shows the resource limits that are set, and other settings that are not the default', () => {
    const base = spec()
    const s = spec({
      resources: {
        ...base.resources,
        cpus: 1.5,
        memoryMb: 512,
        pidsLimit: 200,
        ulimits: [{ name: 'nofile', soft: 65536, hard: 65536 }],
        shmSizeMb: 256,
      },
      deploy: { ...base.deploy, healthcheck: { type: 'http', port: 8080, path: '/healthz' } },
      networking: { mode: 'bridge', shared: ['monitoring'] },
      advanced: { ...base.advanced, privileged: true },
      variables: { A: { value: 'a', secret: true, buildArg: false } },
      ports: [{ containerPort: 8080, protocol: 'tcp', hostPort: 18080, hostIp: '' }],
    })
    // diffSpecs' order: deploy settings and resources, variables, ports, HTTP addresses, mounts, networking, advanced
    expect(rows(s)).toEqual([
      ['source', 'Source', 'postgres:18'],
      ['deploy', 'Health check', 'HTTP GET :8080/healthz'],
      ['resources', 'CPU limit', '1.5 cores'],
      ['resources', 'Memory limit', '512 MB'],
      ['resources', 'Process limit', '200'],
      ['resources', 'Open files limit', '65536'],
      ['resources', '/dev/shm size', '256 MB'],
      ['variables', 'Variables', '1 (1 secret)'],
      ['ports', 'Host port 18080/tcp', 'container port 8080'],
      ['networking', 'Shared network monitoring', 'attached'],
      ['advanced', 'Privileged', 'on'],
    ])
  })

  it('marks every entry as added, with nothing before', () => {
    const s = spec({
      resources: { ...spec().resources, memoryMb: 256 },
      mounts: [{ type: 'volume', volume: 'data', target: '/data', readOnly: false }],
    })
    for (const c of describeNewService(s, ctx)) expect([c.kind, c.before]).toEqual(['added', null])
  })
})
