import { describe, expect, it } from 'vitest'
import {
  canStartFirst,
  defaultHttpCheckPort,
  defaultSpec,
  diffSpecs,
  MAX_PORTS,
  MAX_ROUTES,
  type ServiceSpec,
  sameSpec,
  serviceSpecObject,
  serviceSpecSchema,
  specSectionSchema,
  specWarnings,
} from '../src/index.ts'
import { DOMAIN_ID, mapping, OTHER_DOMAIN_ID, route } from './fixtures/ports.ts'

const source = { type: 'image', image: 'postgres:18' } as const
const base = defaultSpec(source)
const spec = (patch: Partial<ServiceSpec>): ServiceSpec => ({ ...base, ...patch })
const issues = (s: unknown) =>
  serviceSpecSchema.safeParse(s).error?.issues.map((i) => [i.path.join('.'), i.message]) ?? []

describe('port mappings and HTTP addresses', () => {
  it('fill in TCP and the LAN IP', () => {
    const s = serviceSpecObject.parse({ source, ports: [{ containerPort: 5432, hostPort: 15432 }] })
    expect(s.ports).toEqual([mapping(5432, 15432)])
    expect(defaultSpec(source)).toMatchObject({ ports: [], routes: [] })
  })

  it('come out of a parse as they went in', () => {
    const fresh = spec({ ports: [mapping(5432, 15432), mapping(5432, 25432)], routes: [route('www', 80)] })
    expect(serviceSpecObject.parse(fresh)).toEqual(fresh)
    expect(serviceSpecObject.parse(JSON.parse(JSON.stringify(fresh)))).toEqual(fresh)
  })

  it('reject a malformed row instead of dropping it', () => {
    for (const row of [
      { containerPort: 80 },
      { containerPort: 80, protocol: 'tcp', hostIp: '' },
      { containerPort: 80, hostPort: 'eighty' },
      { containerPort: 80, hostPort: 70000 },
      { containerPort: 80, hostPort: 8080, hostIp: 'lan' },
    ])
      expect(serviceSpecObject.safeParse({ source, ports: [row] }).success, JSON.stringify(row)).toBe(false)
    expect(
      serviceSpecObject.safeParse({ source, routes: [{ domainId: DOMAIN_ID, subdomain: 'app' }] }).success,
    ).toBe(false)
  })

  it('may map one container port to several host ports, and one host port per address and protocol', () => {
    expect(
      issues(
        spec({
          ports: [
            mapping(5432, 15432),
            mapping(5432, 25432, { hostIp: '127.0.0.1' }),
            mapping(53, 53),
            mapping(53, 53, { protocol: 'udp' }),
            mapping(80, 8080, { hostIp: '127.0.0.1' }),
            mapping(81, 8080, { hostIp: '::1' }),
          ],
        }),
      ),
    ).toEqual([])
  })

  it('refuse a host port used twice', () => {
    expect(issues(spec({ ports: [mapping(5432, 15432), mapping(5433, 15432)] }))).toEqual([
      ['ports.1.hostPort', 'Host port 15432/tcp is used twice'],
    ])
    expect(issues(spec({ ports: [mapping(80), mapping(80)] }))).toEqual([
      ['ports.1.hostPort', 'Host port 80/tcp is used twice'],
    ])
  })

  it('in host network mode, need the container port as the host port and ignore the address', () => {
    const host = (ports: ServiceSpec['ports']) => spec({ networking: { mode: 'host', shared: [] }, ports })
    expect(issues(host([mapping(8123), mapping(5353, 5353, { protocol: 'udp' })]))).toEqual([])
    expect(issues(host([mapping(8123, 18123)]))).toEqual([
      [
        'ports.0.hostPort',
        'In host network mode the app opens its ports on the server itself: use 8123 as the host port too',
      ],
    ])
    expect(issues(host([mapping(8123), mapping(8123, 8123, { hostIp: '127.0.0.1' })]))).toEqual([
      ['ports.1.hostPort', 'Host port 8123/tcp is used twice'],
    ])
  })

  it('refuse a hostname used twice, saying where it goes when that is another port', () => {
    expect(issues(spec({ routes: [route('app', 80), route('app', 80)] }))).toEqual([
      ['routes.1.subdomain', 'This hostname is listed twice'],
    ])
    expect(issues(spec({ routes: [route('app', 80), route('app', 8080)] }))).toEqual([
      ['routes.1.subdomain', 'This hostname already goes to port 80'],
    ])
    expect(
      issues(spec({ routes: [route('app', 80), route('app', 80, OTHER_DOMAIN_ID), route('www', 80)] })),
    ).toEqual([])
  })

  it('limit how many there are on input only: a stored spec always loads', () => {
    const ports = Array.from({ length: MAX_PORTS + 1 }, (_, i) => mapping(1000 + i))
    const routes = Array.from({ length: MAX_ROUTES + 1 }, (_, i) => route(`app${i}`, 80))
    expect(MAX_PORTS).toBe(64)
    expect(MAX_ROUTES).toBe(64)
    expect(specSectionSchema.safeParse({ section: 'ports', value: ports.slice(0, MAX_PORTS) }).success).toBe(
      true,
    )
    expect(specSectionSchema.safeParse({ section: 'ports', value: ports }).success).toBe(false)
    expect(
      specSectionSchema.safeParse({ section: 'routes', value: routes.slice(0, MAX_ROUTES) }).success,
    ).toBe(true)
    expect(specSectionSchema.safeParse({ section: 'routes', value: routes }).success).toBe(false)
    expect(serviceSpecObject.safeParse({ source, ports, routes }).success).toBe(true)
    expect(issues({ source, ports, routes })).toEqual([])
  })

  it('stage as two sections', () => {
    expect(
      specSectionSchema.parse({ section: 'ports', value: [{ containerPort: 5432, hostPort: 15432 }] }),
    ).toEqual({
      section: 'ports',
      value: [mapping(5432, 15432)],
    })
    expect(specSectionSchema.parse({ section: 'routes', value: [route('app', 3000)] })).toEqual({
      section: 'routes',
      value: [route('app', 3000)],
    })
  })
})

describe('the diff of port mappings and HTTP addresses', () => {
  const domainName = (id: string) => ({ [DOMAIN_ID]: 'example.com', [OTHER_DOMAIN_ID]: 'example.org' })[id]
  const rows = (a: ServiceSpec, b: ServiceSpec) =>
    diffSpecs(a, b, { domainName }).map((c) => [c.section, c.label, c.before, c.after, c.impact])

  it('lists a mapping by its host port and an HTTP address by its hostname', () => {
    expect(
      rows(
        base,
        spec({
          ports: [
            mapping(5432, 15432),
            mapping(5432, 25432, { hostIp: '127.0.0.1' }),
            mapping(80, 8080, { hostIp: '::1' }),
          ],
          routes: [route('app', 3000)],
        }),
      ),
    ).toEqual([
      ['ports', 'Host port 15432/tcp', null, 'container port 5432', 'restart'],
      ['ports', 'Host port 127.0.0.1:25432/tcp', null, 'container port 5432', 'restart'],
      // an IPv6 address in brackets, so that the port stays apart from it
      ['ports', 'Host port [::1]:8080/tcp', null, 'container port 80', 'restart'],
      ['routes', 'HTTP app.example.com', null, 'port 3000', 'live'],
    ])
  })

  it('shows a new container port of a host port or hostname as a change', () => {
    const before = spec({ ports: [mapping(5432, 15432)], routes: [route('app', 3000)] })
    const after = spec({ ports: [mapping(5433, 15432)], routes: [route('app', 8080)] })
    expect(rows(before, after)).toEqual([
      ['ports', 'Host port 15432/tcp', 'container port 5432', 'container port 5433', 'restart'],
      ['routes', 'HTTP app.example.com', 'port 3000', 'port 8080', 'live'],
    ])
    expect(rows(after, base).map(([, label, , , impact]) => [label, impact])).toEqual([
      ['Host port 15432/tcp', 'restart'],
      ['HTTP app.example.com', 'live'],
    ])
  })

  it('applies mappings live in host network mode, where they only name the ports the app opens', () => {
    const host = (ports: ServiceSpec['ports']) => spec({ networking: { mode: 'host', shared: [] }, ports })
    expect(rows(host([]), host([mapping(8123)]))).toEqual([
      ['ports', 'Host port 8123/tcp', null, 'opened by the app (host network)', 'live'],
    ])
  })

  it('leaves out the address of a mapping in host network mode, where it is not used', () => {
    const host = (ports: ServiceSpec['ports']) => spec({ networking: { mode: 'host', shared: [] }, ports })
    // an address kept from bridge mode, and the same port added again in host mode
    const kept = host([mapping(8123, 8123, { hostIp: '0.0.0.0' })])
    const added = host([mapping(8123)])
    expect(sameSpec(kept, added)).toBe(true)
    expect(rows(kept, added)).toEqual([])
    // switching to host mode names the port without the address it had
    const bridge = spec({ ports: [mapping(8123, 8123, { hostIp: '0.0.0.0' })] })
    expect(rows(bridge, kept).filter(([section]) => section === 'ports')).toEqual([
      ['ports', 'Host port 0.0.0.0:8123/tcp', 'container port 8123', null, 'restart'],
      ['ports', 'Host port 8123/tcp', null, 'opened by the app (host network)', 'restart'],
    ])
  })

  it('compares both as sets, except for the first HTTP address', () => {
    const a = spec({ ports: [mapping(1), mapping(2)], routes: [route('a', 80), route('b', 80)] })
    const reordered = spec({ ports: [mapping(2), mapping(1)], routes: a.routes })
    expect(sameSpec(a, reordered)).toBe(true)
    expect(rows(a, reordered)).toEqual([])
    const first = spec({ ports: a.ports, routes: [route('b', 80), route('a', 80)] })
    expect(sameSpec(a, first)).toBe(false)
    expect(rows(a, first)).toEqual([
      ['routes', 'First HTTP address', 'a.example.com', 'b.example.com', 'live'],
    ])
  })

  it('starts a new container first only without mappings', () => {
    expect(canStartFirst(spec({ routes: [route('app', 80)] }))).toBe(true)
    expect(canStartFirst(spec({ ports: [mapping(5432, 15432, { hostIp: '127.0.0.1' })] }))).toBe(false)
  })
})

describe('what the settings suggest and warn about', () => {
  it('points an HTTP health check at the first HTTP address, else at the likeliest TCP mapping', () => {
    expect(defaultHttpCheckPort(spec({ routes: [route('app', 3000)], ports: [mapping(80)] }))).toBe(3000)
    // an address on a port that speaks something else is skipped
    expect(defaultHttpCheckPort(spec({ routes: [route('db', 5432), route('app', 8000)] }))).toBe(8000)
    expect(
      defaultHttpCheckPort(
        spec({ ports: [mapping(22), mapping(8080, 18080), mapping(53, 53, { protocol: 'udp' })] }),
      ),
    ).toBe(8080)
    expect(defaultHttpCheckPort(spec({ ports: [mapping(9000), mapping(9001)] }))).toBe(9000)
    expect(defaultHttpCheckPort(spec({ ports: [mapping(53, 53, { protocol: 'udp' })] }))).toBe(80)
    expect(defaultHttpCheckPort(base)).toBe(80)
  })

  it('points an HTTP health check of an internal service at the ports its image exposes', () => {
    // no mapping and no HTTP address: the image's EXPOSE list (or a scan) is all there is
    expect(defaultHttpCheckPort(base, [{ port: 3000, protocol: 'tcp' }])).toBe(3000)
    expect(
      defaultHttpCheckPort(base, [
        { port: 22, protocol: 'tcp' },
        { port: 8080, protocol: 'tcp' },
      ]),
    ).toBe(8080)
    expect(defaultHttpCheckPort(base, [{ port: 9000, protocol: 'tcp' }])).toBe(9000)
    expect(defaultHttpCheckPort(base, [{ port: 53, protocol: 'udp' }])).toBe(80)
    // a mapping still comes first among ports alike, and an HTTP address before both
    expect(defaultHttpCheckPort(spec({ ports: [mapping(9000)] }), [{ port: 9001, protocol: 'tcp' }])).toBe(
      9000,
    )
    expect(
      defaultHttpCheckPort(spec({ routes: [route('app', 4000)] }), [{ port: 80, protocol: 'tcp' }]),
    ).toBe(4000)
    // the port the user mapped wins over an EXPOSE 80 the image took over from its base, though 80 ranks higher
    expect(defaultHttpCheckPort(spec({ ports: [mapping(3000)] }), [{ port: 80, protocol: 'tcp' }])).toBe(3000)
    // mappings that suggest nothing (SSH; two ports alike) leave it to the image's ports
    expect(defaultHttpCheckPort(spec({ ports: [mapping(22)] }), [{ port: 8080, protocol: 'tcp' }])).toBe(8080)
    expect(
      defaultHttpCheckPort(spec({ ports: [mapping(9000), mapping(9001)] }), [{ port: 80, protocol: 'tcp' }]),
    ).toBe(80)
  })

  it('warns per mapping and per HTTP address', () => {
    const w = specWarnings(
      spec({
        ports: [mapping(5432, 15432, { hostIp: '0.0.0.0' }), mapping(6379)],
        routes: [route('db', 5432), route('db2', 5432, OTHER_DOMAIN_ID), route('app', 3000)],
      }),
      { serverLanIp: '' },
    ).map((x) => [x.level, x.path, x.message])
    expect(w).toEqual([
      [
        'warning',
        'ports',
        'Host port 15432 is published on every interface; Docker bypasses ufw/firewalld rules',
      ],
      [
        'danger',
        'ports',
        'Host port 6379 is published on every interface because no server LAN IP is set (Settings); Docker bypasses ufw/firewalld rules',
      ],
      [
        'warning',
        'routes',
        'Port 5432 usually speaks PostgreSQL, not HTTP. Map it to a host port instead of giving it an HTTP address',
      ],
    ])
    // host network mode: the mappings publish nothing (the host network warning says the ports are open)
    expect(
      specWarnings(spec({ networking: { mode: 'host', shared: [] }, ports: [mapping(8123)] }), {
        serverLanIp: '',
      }).map((x) => x.path),
    ).toEqual(['networking.mode'])
  })
})
