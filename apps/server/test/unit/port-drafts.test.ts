import { defaultSpec, serviceSpecSchema } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import { DOMAIN_ID, OTHER_DOMAIN_ID } from '../../../../packages/shared/test/fixtures/ports.ts'
import {
  type DraftMapping,
  type DraftRoute,
  hostIpValid,
  hostModeProblems,
  ipModeOf,
  mappingProblem,
  mappingsValid,
  newMapping,
  routeDomainProblem,
  routeProblem,
  routesValid,
  stagedMappings,
  stagedRoutes,
  withContainerPort,
} from '../../../web/src/lib/port-drafts.ts'

// The rules the port mappings and HTTP addresses editors apply while typing (apps/web/src/lib/port-drafts.ts): the
// same ones the server checks when a section is staged, so that what the editors call ready is accepted.

const base = defaultSpec({ type: 'image', image: 'nginx:alpine' })
const accepted = (ports: DraftMapping[], routes: DraftRoute[], hostMode = false) =>
  serviceSpecSchema.safeParse({
    ...base,
    networking: { ...base.networking, mode: hostMode ? 'host' : 'bridge' },
    ports: stagedMappings(ports, hostMode),
    routes: stagedRoutes(routes),
  }).success

describe('port mappings while they are edited', () => {
  it('start on the same port on both sides, on the LAN IP', () => {
    expect(newMapping(5432, 'udp')).toEqual({
      containerPort: 5432,
      protocol: 'udp',
      hostPort: 5432,
      hostIp: '',
    })
    expect(mappingsValid([newMapping()], false)).toBe(false)
  })

  it('have a host port that follows the container port while the two are the same, text that is no number included', () => {
    // as typed: nothing, a letter by mistake (NaN), nothing again, then the port
    const typed = [Number.NaN, null, 8080].reduce<DraftMapping>(
      (m, port) => withContainerPort(m, port, false),
      newMapping(),
    )
    expect(typed).toEqual(newMapping(8080))
    // a host port of its own stays, but not in host network mode, where a mapping has one port
    const own = { ...newMapping(5432), hostPort: 15432 }
    expect(withContainerPort(own, 5433, false)).toEqual({ ...own, containerPort: 5433 })
    expect(withContainerPort(own, 5433, true)).toEqual(newMapping(5433))
  })

  it('are ready when the numbers are ports and the address is one, as the server agrees', () => {
    const cases: [DraftMapping[], boolean][] = [
      [[newMapping(5432)], true],
      [[{ ...newMapping(5432), hostPort: 15432, hostIp: '127.0.0.1' }], true],
      [[{ ...newMapping(5432), hostPort: 0 }], false],
      [[{ ...newMapping(5432), hostPort: Number.NaN }], false],
      [[{ ...newMapping(5432), hostIp: 'localhost' }], false],
      // two host ports for one container port, and one host port per protocol
      [[newMapping(5432), { ...newMapping(5432), hostPort: 15432 }], true],
      [[newMapping(53), newMapping(53, 'udp')], true],
      // the same host port on two addresses that do not overlap is the server's to judge, not a typo
      [[newMapping(80), { ...newMapping(81), hostPort: 80, hostIp: '127.0.0.1' }], true],
    ]
    for (const [mappings, ready] of cases) {
      expect(mappingsValid(mappings, false), JSON.stringify(mappings)).toBe(ready)
      expect(accepted(mappings, []), JSON.stringify(mappings)).toBe(ready)
    }
  })

  it('say which host port is used twice, on the later line', () => {
    const list = [newMapping(80), { ...newMapping(81), hostPort: 80 }]
    expect(mappingProblem(list, 0, false)).toBeNull()
    expect(mappingProblem(list, 1, false)).toBe('Host port 80/tcp is used twice')
    expect(mappingsValid(list, false)).toBe(false)
    expect(accepted(list, [])).toBe(false)
    // also while a line is still being filled in: its host port alone says it, and the lines keep their places
    const typing = [newMapping(), newMapping(Number.NaN), newMapping(80), { ...newMapping(), hostPort: 80 }]
    expect(typing.map((_, i) => mappingProblem(typing, i, false))).toEqual([
      null,
      null,
      null,
      'Host port 80/tcp is used twice',
    ])
  })

  it('in host network mode have one port and no address, whatever the host fields held', () => {
    const list: DraftMapping[] = [{ ...newMapping(8123), hostPort: 18123, hostIp: '0.0.0.0' }]
    expect(mappingsValid(list, true)).toBe(true)
    expect(stagedMappings(list, true)).toEqual([
      { containerPort: 8123, protocol: 'tcp', hostPort: 8123, hostIp: '' },
    ])
    expect(accepted(list, [], true)).toBe(true)
    // the address does not count there: one port twice is one port twice
    const twice = [newMapping(8123), { ...newMapping(8123), hostIp: '127.0.0.1' }]
    expect(mappingProblem(twice, 1, true)).toBe('Host port 8123/tcp is used twice')
    expect(accepted(twice, [], true)).toBe(false)
  })

  it('keep "Specific address…" chosen while its field is empty, and stage without it', () => {
    const typing: DraftMapping = { ...newMapping(80), ipMode: 'custom', hostIp: '' }
    expect(ipModeOf(typing)).toBe('custom')
    expect(hostIpValid(typing)).toBe(false)
    expect(ipModeOf({ hostIp: '0.0.0.0' })).toBe('all')
    expect(ipModeOf({ hostIp: '10.0.0.5' })).toBe('custom')
    expect(stagedMappings([{ ...typing, hostIp: '10.0.0.5' }], false)[0]).not.toHaveProperty('ipMode')
  })
})

describe('HTTP addresses while they are edited', () => {
  const route = (subdomain: string, containerPort: number | null, domainId = DOMAIN_ID): DraftRoute => ({
    domainId,
    subdomain,
    containerPort,
  })

  it('are ready with a domain, a subdomain and a port, as the server agrees', () => {
    const cases: [DraftRoute[], boolean][] = [
      [[route('app', 3000)], true],
      [[route('@', 80)], true],
      [[route('app', 3000), route('app', 3000, OTHER_DOMAIN_ID)], true],
      [[route('', 3000)], false],
      [[route('App_1', 3000)], false],
      [[route('app', null)], false],
      [[route('app', 3000, '')], false],
    ]
    for (const [routes, ready] of cases) {
      expect(routesValid(routes, null), JSON.stringify(routes)).toBe(ready)
      expect(routesValid(routes, [DOMAIN_ID, OTHER_DOMAIN_ID]), JSON.stringify(routes)).toBe(ready)
      // a draft without a domain is not one the server could look up: only check what it would parse
      if (routes.every((r) => r.domainId)) expect(accepted([], routes), JSON.stringify(routes)).toBe(ready)
    }
  })

  it('stage a new address with the default proxy options, and keep the ones an address has', () => {
    expect(stagedRoutes([route('app', 3000)])).toEqual([
      { domainId: DOMAIN_ID, subdomain: 'app', containerPort: 3000, bufferRequests: false, http3: true },
    ])
    const tuned = { ...route('speed', 3000), bufferRequests: true, http3: false }
    expect(stagedRoutes([tuned])).toEqual([{ ...tuned }])
    expect(accepted([], [tuned])).toBe(true)
  })

  it('say when a hostname is listed twice, and where it already goes', () => {
    expect(routeProblem([route('app', 3000), route('app', 3000)], 1)).toBe('This hostname is listed twice')
    expect(routeProblem([route('app', 3000), route('app', 8080)], 1)).toBe(
      'This hostname already goes to port 3000',
    )
    expect(routeProblem([route('app', 3000), route('app', 8080)], 0)).toBeNull()
    expect(routesValid([route('app', 3000), route('app', 8080)], null)).toBe(false)
    expect(accepted([], [route('app', 3000), route('app', 8080)])).toBe(false)
  })

  it('say when the domain is missing or was removed since it was chosen, once the domains have loaded', () => {
    const domains = [DOMAIN_ID, OTHER_DOMAIN_ID]
    // none chosen: added while the domains loaded, or before there was any
    expect(routeDomainProblem(route('app', 3000, ''), null)).toBe('Choose a domain')
    expect(routeDomainProblem(route('app', 3000, ''), domains)).toBe('Choose a domain')
    expect(routeDomainProblem(route('app', 3000, ''), [])).toBe(
      'Add a domain first: choose "Add a domain…" in the Domain list',
    )
    // one the server lists, or one that cannot be checked yet
    expect(routeDomainProblem(route('app', 3000), domains)).toBeNull()
    expect(routeDomainProblem(route('app', 3000), null)).toBeNull()
    // removed: another to pick, or none left
    expect(routeDomainProblem(route('app', 3000), [OTHER_DOMAIN_ID])).toBe('Domain removed: pick another')
    expect(routeDomainProblem(route('app', 3000), [])).toBe(
      'Domain removed: add another with "Add a domain…" in the Domain list',
    )
  })

  it('are not ready while one is on a removed domain, which the server would refuse', () => {
    const routes = [route('app', 3000), route('api', 8080, OTHER_DOMAIN_ID)]
    expect(routesValid(routes, [DOMAIN_ID, OTHER_DOMAIN_ID])).toBe(true)
    expect(routesValid(routes, [DOMAIN_ID])).toBe(false)
    // not before the list loads: a domain is only called removed against a list
    expect(routesValid(routes, null)).toBe(true)
    // picking another makes them ready again
    expect(routesValid([route('app', 3000), route('api', 8080)], [DOMAIN_ID])).toBe(true)
  })
})

describe('host network mode on the staged port mappings', () => {
  const staged = (containerPort: number, hostPort: number, hostIp = '') =>
    ({ containerPort, hostPort, hostIp, protocol: 'tcp' }) as const
  /** What the server says when host network mode is staged on them. */
  const refused = (ports: ReturnType<typeof staged>[]) => {
    const r = serviceSpecSchema.safeParse({ ...base, networking: { mode: 'host', shared: [] }, ports })
    return r.success ? [] : r.error.issues.map((i) => i.message)
  }

  it('says, before staging, each mapping the server would refuse it for, by the rule the server applies', () => {
    // a host port other than the container port
    const other = [staged(5432, 15432)]
    expect(hostModeProblems(other)).toEqual([
      { index: 0, text: 'Port mapping 5432 to 15432/tcp (LAN IP): use 5432 as the host port' },
    ])
    // one port listed for two addresses, which bridge mode allows: the second one, for a link to its line
    const twice = [staged(5432, 5432, '127.0.0.1'), staged(5432, 5432)]
    expect(hostModeProblems(twice)).toEqual([
      { index: 1, text: 'Port mapping 5432 to 5432/tcp (LAN IP): host port 5432/tcp is used twice' },
    ])
    // named as the Host IP select names it
    expect(hostModeProblems([staged(80, 8080, '0.0.0.0')])[0]?.text).toMatch(
      /^Port mapping 80 to 8080\/tcp \(all interfaces \(0\.0\.0\.0\)\): /,
    )
    expect(hostModeProblems([staged(80, 8080, '127.0.0.1')])[0]?.text).toMatch(
      /^Port mapping 80 to 8080\/tcp \(127\.0\.0\.1\): /,
    )
    // the server's refusals, one per line, for the same mappings
    expect(refused(other)).toEqual([
      'In host network mode the app opens its ports on the server itself: use 5432 as the host port too',
    ])
    expect(refused(twice)).toEqual(['Host port 5432/tcp is used twice'])
    expect(refused([...other, ...twice])).toHaveLength(hostModeProblems([...other, ...twice]).length)
    // none: it can be staged
    expect(hostModeProblems([staged(8123, 8123), staged(5353, 5353)])).toEqual([])
    expect(hostModeProblems([])).toEqual([])
    expect(refused([staged(8123, 8123)])).toEqual([])
  })
})
