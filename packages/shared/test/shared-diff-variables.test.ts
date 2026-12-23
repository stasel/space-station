import { describe, expect, it } from 'vitest'
import {
  defaultSpec,
  describeNewService,
  diffSpecs,
  type ResolveScope,
  resolveServiceEnv,
  type ServiceSpec,
  type Source,
} from '../src/index.ts'
import { DOMAIN_ID, mapping, route } from './fixtures/ports.ts'

const ctx = { domainName: (id: string) => (id === DOMAIN_ID ? 'example.com' : undefined) }

const github = (over: Partial<Extract<Source, { type: 'github' }>> = {}): ServiceSpec =>
  defaultSpec({
    type: 'github',
    repo: 'acme/shop',
    branch: 'main',
    commit: null,
    rootDir: '',
    dockerfile: 'Dockerfile',
    target: '',
    ...over,
  })

const labels = (changes: { label: string }[]) => changes.map((c) => c.label)

describe('diffSpecs: the Source entry of a GitHub service', () => {
  it('is left out when only a build setting changes, which has its own entry', () => {
    const before = github()
    for (const [over, label] of [
      [{ rootDir: 'apps/api' }, 'Root directory'],
      [{ dockerfile: 'deploy/Dockerfile.prod' }, 'Dockerfile path'],
      [{ target: 'runtime' }, 'Build target'],
    ] as const) {
      const changes = diffSpecs(before, github(over))
      expect(labels(changes)).toEqual([label])
    }
  })

  it('is listed when the repository, branch or pinned commit changes', () => {
    const before = github()
    expect(diffSpecs(before, github({ branch: 'dev' }))).toEqual([
      {
        section: 'source',
        label: 'Source',
        kind: 'changed',
        before: 'github.com/acme/shop · main',
        after: 'github.com/acme/shop · dev',
        impact: 'restart',
      },
    ])
    const pinned = github({ commit: 'a'.repeat(40) })
    expect(diffSpecs(before, pinned).map((c) => [c.label, c.after])).toEqual([
      ['Source', 'github.com/acme/shop · main @ aaaaaaa (pinned)'],
    ])
    // another pinned commit with the same short SHA is still a change (it needs a new build)
    expect(
      diffSpecs(pinned, github({ commit: `${'a'.repeat(39)}b` })).map((c) => [c.label, c.impact]),
    ).toEqual([['Source', 'restart']])
    expect(labels(diffSpecs(before, github({ repo: 'acme/other', rootDir: 'x' })))).toEqual([
      'Source',
      'Root directory',
    ])
    expect(labels(diffSpecs(before, defaultSpec({ type: 'image', image: 'nginx:1' })))).toEqual(['Source'])
  })
})

describe('describeNewService: where the variables go', () => {
  const variables = { A: { value: 'a', secret: false, buildArg: false } }
  const rows = (s: ServiceSpec) => describeNewService(s, ctx).map((c) => [c.section, c.label])

  it('after the build settings and the deploy settings of a GitHub service', () => {
    const s = github({ rootDir: 'apps/api' })
    expect(rows({ ...s, variables, deploy: { ...s.deploy, user: 'app' } })).toEqual([
      ['source', 'Source'],
      ['source', 'Root directory'],
      ['deploy', 'User'],
      ['variables', 'Variables'],
    ])
  })

  it('after the build settings when nothing else is set', () => {
    const s = github({ rootDir: 'apps/api', target: 'runtime' })
    expect(rows({ ...s, variables })).toEqual([
      ['source', 'Source'],
      ['source', 'Root directory'],
      ['source', 'Build target'],
      ['variables', 'Variables'],
    ])
  })

  it('before the port mappings, HTTP addresses, mounts and networking', () => {
    const s = github({ rootDir: 'apps/api' })
    expect(
      rows({
        ...s,
        variables,
        ports: [mapping(8080)],
        routes: [route('app', 8080)],
        networking: { mode: 'bridge', shared: ['mon'] },
      }),
    ).toEqual([
      ['source', 'Source'],
      ['source', 'Root directory'],
      ['variables', 'Variables'],
      ['ports', 'Host port 8080/tcp'],
      ['routes', 'HTTP app.example.com'],
      ['networking', 'Shared network mon'],
    ])
  })
})

describe('port mappings and HTTP addresses of a new service', () => {
  it('show where each host port and hostname goes', () => {
    const s: ServiceSpec = {
      ...defaultSpec({ type: 'image', image: 'nginx:1' }),
      ports: [mapping(5432, 15432), mapping(5432, 25432, { hostIp: '127.0.0.1' })],
      routes: [route('app', 8080)],
    }
    expect(describeNewService(s, ctx).map((c) => [c.label, c.after])).toEqual([
      ['Source', 'nginx:1'],
      ['Host port 15432/tcp', 'container port 5432'],
      ['Host port 127.0.0.1:25432/tcp', 'container port 5432'],
      ['HTTP app.example.com', 'port 8080'],
    ])
  })
})

describe('devices and tmpfs mounts in the review', () => {
  it('are named in words, with what differs from the usual', () => {
    const base = defaultSpec({ type: 'image', image: 'nginx:1' })
    const device = (hostPath: string, containerPath = hostPath, permissions = 'rwm') => ({
      hostPath,
      containerPath,
      permissions,
    })
    const next: ServiceSpec = {
      ...base,
      advanced: {
        ...base.advanced,
        devices: [device('/dev/ttyUSB0'), device('/dev/ttyUSB1', '/dev/ttyACM0', 'rw')],
        tmpfs: [
          { target: '/run', sizeMb: 64 },
          { target: '/tmp', sizeMb: null },
        ],
      },
    }
    const rows = (a: ServiceSpec, b: ServiceSpec) =>
      diffSpecs(a, b, ctx).map((c) => [c.label, c.before, c.after])
    const devices = '/dev/ttyUSB0, /dev/ttyUSB1 → /dev/ttyACM0 (rw)'
    const tmpfs = '/run, 64 MB; /tmp'
    expect(rows(base, next)).toEqual([
      ['Devices', '–', devices],
      ['tmpfs mounts', '–', tmpfs],
    ])
    expect(rows(next, base)).toEqual([
      ['Devices', devices, '–'],
      ['tmpfs mounts', tmpfs, '–'],
    ])
  })
})

describe('a reference to a service that does not exist', () => {
  const scope = (vars: Record<string, string>, slug: string): ResolveScope => ({
    vars,
    builtins: { SPACE_STATION_SERVICE: slug, SPACE_STATION_PRIVATE_DOMAIN: `${slug}.shop.internal` },
  })

  it('says that there is no such service, not that the key is missing in this one', () => {
    const r = resolveServiceEnv('api', {
      shared: { S: '${{cache.HOST}}' },
      services: new Map([
        [
          'api',
          scope({ DB: 'postgres://${{db.SPACE_STATION_PRIVATE_DOMAIN}}:5432', S: '${{shared.S}}' }, 'api'),
        ],
      ]),
    })
    expect(r.errors).toEqual([
      {
        key: 'DB',
        message:
          '${{db.SPACE_STATION_PRIVATE_DOMAIN}}: there is no service named db (it may be deleted or staged for deletion)',
      },
      {
        key: 'S',
        message:
          '${{cache.HOST}}: there is no service named cache (it may be deleted or staged for deletion)',
      },
    ])
    expect(r.dependsOn.services.size).toBe(0)
  })

  it('still finds a key with a dot in the same scope', () => {
    const r = resolveServiceEnv('api', {
      shared: { 'db.host': 'shared-db', S: '${{db.host}}' },
      services: new Map([['api', scope({ 'db.url': 'x', A: '${{db.url}}', B: '${{shared.S}}' }, 'api')]]),
    })
    expect(r.errors).toEqual([])
    expect(r.env).toMatchObject({ A: 'x', B: 'shared-db' })
  })

  it('keeps the existing messages for a missing key of an existing service', () => {
    const r = resolveServiceEnv('api', {
      shared: {},
      services: new Map([
        ['api', scope({ A: '${{db.PASSWORD}}', B: '${{NOPE}}' }, 'api')],
        ['db', scope({}, 'db')],
      ]),
    })
    expect(r.errors).toEqual([
      { key: 'A', message: '${{db.PASSWORD}} is not defined in service db' },
      { key: 'B', message: '${{NOPE}} is not defined in this service' },
    ])
  })
})
