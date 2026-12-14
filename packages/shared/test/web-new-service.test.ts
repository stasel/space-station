import { describe, expect, it } from 'vitest'
import {
  EXPOSED_RANGE_MIN,
  type ExposedPort,
  groupExposedPorts,
  MAX_PORTS,
  type PortMapping,
  RESERVED_SERVICE_SLUGS,
  type ResolveScope,
  resolveServiceEnv,
  serviceSpecSchema,
  slugify,
  slugSchema,
  specSectionSchema,
} from '../src/index.ts'

const scope = (vars: Record<string, string>, slug: string): ResolveScope => ({
  vars,
  builtins: { SPACE_STATION_SERVICE: slug, SPACE_STATION_PRIVATE_DOMAIN: `${slug}.p.internal` },
})

describe('a service slugged "shared"', () => {
  it('resolves its own variables, not the shared ones', () => {
    const services = new Map([
      [
        'shared',
        scope(
          {
            REDIS_ARGS: '--save 60 1',
            LOG_LEVEL: 'debug',
            HOST: '${{SPACE_STATION_PRIVATE_DOMAIN}}',
            SELF: '${{LOG_LEVEL}}',
            FROM_SHARED: '${{shared.LOG_LEVEL}}',
          },
          'shared',
        ),
      ],
    ])
    const r = resolveServiceEnv('shared', { shared: { LOG_LEVEL: 'info' }, services })
    expect(r.errors).toEqual([])
    expect(r.env).toMatchObject({
      REDIS_ARGS: '--save 60 1',
      LOG_LEVEL: 'debug',
      HOST: 'shared.p.internal',
      SELF: 'debug',
      // ${{shared.KEY}} still means the project's shared variables
      FROM_SHARED: 'info',
    })
    expect([...r.dependsOn.shared]).toEqual(['LOG_LEVEL'])
  })

  it('reports a missing own key as missing in this service', () => {
    const services = new Map([['shared', scope({ A: '${{NOPE}}' }, 'shared')]])
    const r = resolveServiceEnv('shared', { shared: { NOPE: 'x' }, services })
    expect(r.errors).toEqual([{ key: 'A', message: '${{NOPE}} is not defined in this service' }])
  })

  it('keeps the shared variables apart for other services too', () => {
    const services = new Map([
      ['shared', scope({ PORT: '6379' }, 'shared')],
      ['api', scope({ A: '${{shared.PORT}}' }, 'api')],
    ])
    const r = resolveServiceEnv('api', { shared: {}, services })
    expect(r.errors).toEqual([{ key: 'A', message: '${{shared.PORT}} is not defined in shared variables' }])
  })

  it('names shared variables as shared.KEY in a circular reference', () => {
    const services = new Map([['api', scope({ A: '${{shared.X}}' }, 'api')]])
    const r = resolveServiceEnv('api', { shared: { X: '${{Y}}', Y: '${{X}}' }, services })
    expect(r.errors).toEqual([
      { key: 'A', message: 'Circular reference: api.A → shared.X → shared.Y → shared.X' },
    ])
  })

  it('cannot be created any more: "shared" is a reserved service slug', () => {
    expect(slugSchema.safeParse('shared').success).toBe(true)
    expect(RESERVED_SERVICE_SLUGS.has(slugify('Shared'))).toBe(true)
    expect(RESERVED_SERVICE_SLUGS.has('global')).toBe(true)
    expect(RESERVED_SERVICE_SLUGS.has('shared-cache')).toBe(false)
  })
})

describe('grouping an image EXPOSE list', () => {
  const tcp = (...ports: number[]): ExposedPort[] => ports.map((port) => ({ port, protocol: 'tcp' }))
  const udp = (...ports: number[]): ExposedPort[] => ports.map((port) => ({ port, protocol: 'udp' }))
  const range = (start: number, end: number, protocol: 'tcp' | 'udp'): ExposedPort[] =>
    Array.from({ length: end - start + 1 }, (_, i) => ({ port: start + i, protocol }))

  it('turns a TURN relay range into one range instead of 16,384 ports', () => {
    const exposed = [...tcp(3478), ...udp(3478), ...range(49152, 65535, 'udp')]
    expect(exposed).toHaveLength(16_386)
    expect(groupExposedPorts(exposed)).toEqual({
      ports: [...tcp(3478), ...udp(3478)],
      ranges: [{ start: 49152, end: 65535, protocol: 'udp' }],
    })
  })

  it('keeps short runs of neighbouring ports as single ports', () => {
    // rabbitmq: 5671/5672 and 15691/15692 are separate services, not a range
    const exposed = tcp(25672, 15692, 15691, 5672, 5671, 4369)
    expect(groupExposedPorts(exposed)).toEqual({
      ports: tcp(4369, 5671, 5672, 15691, 15692, 25672),
      ranges: [],
    })
    expect(groupExposedPorts(range(8000, 7999 + EXPOSED_RANGE_MIN - 1, 'tcp')).ranges).toEqual([])
    expect(groupExposedPorts(range(8000, 7999 + EXPOSED_RANGE_MIN, 'tcp'))).toEqual({
      ports: [],
      ranges: [{ start: 8000, end: 7999 + EXPOSED_RANGE_MIN, protocol: 'tcp' }],
    })
  })

  it('groups per protocol and sorts by port', () => {
    // ejabberd: 140 entries, two of them ranges
    const exposed = [
      ...tcp(5222, 5269, 5280, 5443),
      ...range(50000, 50099, 'tcp'),
      ...range(4369, 4399, 'tcp'),
      ...udp(3478),
    ]
    expect(groupExposedPorts(exposed)).toEqual({
      ports: [...udp(3478), ...tcp(5222, 5269, 5280, 5443)],
      ranges: [
        { start: 4369, end: 4399, protocol: 'tcp' },
        { start: 50000, end: 50099, protocol: 'tcp' },
      ],
    })
  })

  it('drops duplicates and numbers that are not ports', () => {
    const exposed = [...tcp(80, 80, 0, 70_000, Number.NaN, 1.5), ...udp(53)]
    expect(groupExposedPorts(exposed)).toEqual({ ports: [...udp(53), ...tcp(80)], ranges: [] })
  })
})

describe('the port limit', () => {
  const ports = (n: number): PortMapping[] =>
    Array.from({ length: n }, (_, i) => ({
      containerPort: 1000 + i,
      protocol: 'tcp',
      hostPort: 11000 + i,
      hostIp: '',
    }))

  it('allows MAX_PORTS port mappings in an edit and no more, but loads a stored spec with more', () => {
    expect(MAX_PORTS).toBe(64)
    const spec = (n: number) => ({ source: { type: 'image', image: 'nginx:1' }, ports: ports(n) })
    expect(specSectionSchema.safeParse({ section: 'ports', value: ports(MAX_PORTS) }).success).toBe(true)
    expect(specSectionSchema.safeParse({ section: 'ports', value: ports(MAX_PORTS + 1) }).success).toBe(false)
    expect(serviceSpecSchema.safeParse(spec(MAX_PORTS + 1)).success).toBe(true)
  })
})
