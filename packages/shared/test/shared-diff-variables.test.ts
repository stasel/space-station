import { describe, expect, it } from 'vitest'
import {
  defaultSpec,
  describeNewService,
  diffSpecs,
  type PortSpec,
  type ResolveScope,
  resolveServiceEnv,
  type ServiceSpec,
  type Source,
} from '../src/index.ts'

const DOMAIN = 'dom_1234567890'
const ctx = { domainName: (id: string) => (id === DOMAIN ? 'example.com' : undefined) }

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

  it('before the ports, mounts and networking', () => {
    const s = github({ rootDir: 'apps/api' })
    const port: PortSpec = { containerPort: 8080, protocol: 'tcp', name: '', proxy: [], host: null }
    expect(rows({ ...s, variables, ports: [port], networking: { mode: 'bridge', shared: ['mon'] } })).toEqual(
      [
        ['source', 'Source'],
        ['source', 'Root directory'],
        ['variables', 'Variables'],
        ['ports', 'Port 8080/tcp'],
        ['networking', 'Shared network mon'],
      ],
    )
  })
})

describe('a port label in the review', () => {
  const port = (over: Partial<PortSpec> = {}): PortSpec => ({
    containerPort: 8080,
    protocol: 'tcp',
    name: '',
    proxy: [{ domainId: DOMAIN, subdomain: 'app' }],
    host: null,
    ...over,
  })
  const spec = (ports: PortSpec[]): ServiceSpec => ({
    ...defaultSpec({ type: 'image', image: 'nginx:1' }),
    ports,
  })

  it('shows, so a label-only edit has a visible before and after', () => {
    expect(diffSpecs(spec([port()]), spec([port({ name: 'admin UI' })]), ctx)).toEqual([
      {
        section: 'ports',
        label: 'Port 8080/tcp',
        kind: 'changed',
        before: 'proxy app.example.com',
        after: 'proxy app.example.com · label "admin UI"',
        impact: 'live',
      },
    ])
    const changes = diffSpecs(spec([port({ name: 'a', proxy: [] })]), spec([port({ name: 'b', proxy: [] })]))
    expect(changes.map((c) => [c.before, c.after, c.impact])).toEqual([
      ['private · label "a"', 'private · label "b"', 'live'],
    ])
  })

  it('shows for a new service, after the exposure', () => {
    const s = spec([port({ name: 'pg', proxy: [], host: { hostPort: 15432, hostIp: '' } })])
    expect(describeNewService(s, ctx).map((c) => [c.label, c.after])).toEqual([
      ['Source', 'nginx:1'],
      ['Port 8080/tcp', 'host LAN IP:15432 · label "pg"'],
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
