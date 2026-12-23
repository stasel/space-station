/**
 * Port mappings and HTTP addresses as their editors hold them (features/port-forwarding.tsx, http-addresses.tsx), and
 * what makes them ready to stage: the rules the server checks (serviceSpecSchema), said per row while typing. Pure,
 * so the unit tests import it (no imports from the web app).
 */
import {
  APEX,
  type ExposedPort,
  type HttpRoute,
  hostIpSchema,
  LABEL_RE,
  MAX_PORTS,
  MAX_ROUTES,
  type PortMapping,
  type PortProtocol,
  portMappingIssues,
} from '@space-station/shared'

/** Where a host port listens: the LAN IP (''), every interface (0.0.0.0) or an address typed in. */
export type IpMode = 'lan' | 'all' | 'custom'

/**
 * A port mapping being edited. Numbers still being typed are null (an empty field) or NaN (text that is no number).
 * `ipMode` keeps "Specific address…" chosen while its field is empty or half typed; it exists only in the editor, and
 * stagedMappings() drops it.
 */
export interface DraftMapping {
  containerPort: number | null
  protocol: PortProtocol
  hostPort: number | null
  hostIp: string
  ipMode?: IpMode
}

/**
 * An HTTP address being edited: no domain chosen yet is '', a port still being typed null or NaN. A new address has
 * no proxy options yet: stagedRoutes() gives it the defaults.
 */
export interface DraftRoute {
  domainId: string
  subdomain: string
  containerPort: number | null
  bufferRequests?: boolean
  http3?: boolean
}

export const isPortNumber = (n: number | null | undefined): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 65535

/**
 * The container ports the mappings and HTTP addresses being edited use (numbers still being typed left out): the ports
 * the user chose, which a new HTTP address starts on before any the image exposes (`likeliestHttpPort`).
 */
export function draftPorts(mappings: readonly DraftMapping[], routes: readonly DraftRoute[]): ExposedPort[] {
  return [
    ...mappings.flatMap((m) =>
      isPortNumber(m.containerPort) ? [{ port: m.containerPort, protocol: m.protocol }] : [],
    ),
    ...routes.flatMap((r) =>
      isPortNumber(r.containerPort) ? [{ port: r.containerPort, protocol: 'tcp' as const }] : [],
    ),
  ]
}

/** A mapping of a container port to the same port on the host: the usual start, and the only kind in host mode. */
export function newMapping(
  containerPort: number | null = null,
  protocol: PortProtocol = 'tcp',
): DraftMapping {
  return { containerPort, protocol, hostPort: containerPort, hostIp: '' }
}

/**
 * The mapping with another container port. The host port follows it while the two are the same, as a new mapping
 * starts; in host network mode always. Object.is: text that is no number is NaN on both sides, which `===` tells apart.
 */
export function withContainerPort(m: DraftMapping, port: number | null, hostMode: boolean): DraftMapping {
  const follows = hostMode || Object.is(m.hostPort, m.containerPort)
  return { ...m, containerPort: port, hostPort: follows ? port : m.hostPort }
}

export function ipModeOf(m: Pick<DraftMapping, 'hostIp' | 'ipMode'>): IpMode {
  return m.ipMode ?? (m.hostIp === '' ? 'lan' : m.hostIp === '0.0.0.0' ? 'all' : 'custom')
}

/** An address the server accepts; a specific address must be filled in rather than fall back to the LAN IP. */
export function hostIpValid(m: Pick<DraftMapping, 'hostIp' | 'ipMode'>): boolean {
  return hostIpSchema.safeParse(m.hostIp).success && (ipModeOf(m) !== 'custom' || m.hostIp !== '')
}

/**
 * Why mapping `i` cannot be staged beside the others, or null: a host port (per address and protocol) that an earlier
 * row already uses, as the server says it (portMappingIssues; its other rule, a host port other than the container
 * port in host network mode, cannot come up on what stagedMappings gives). Numbers that are not ports yet show on
 * their fields instead.
 */
export function mappingProblem(list: readonly DraftMapping[], i: number, hostMode: boolean): string | null {
  const m = list[i]
  const port = hostMode ? m?.containerPort : m?.hostPort
  if (!m || !isPortNumber(port)) return null
  const issues = portMappingIssues(stagedMappings(list, hostMode), hostMode)
  return issues.find((x) => x.index === i)?.message ?? null
}

/**
 * Whether the mappings can be staged as they are. In host network mode a mapping has one port (the container's own,
 * on the server), so only the container port counts.
 */
export function mappingsValid(list: readonly DraftMapping[], hostMode: boolean): boolean {
  return (
    list.length <= MAX_PORTS &&
    list.every(
      (m, i) =>
        isPortNumber(m.containerPort) &&
        (hostMode || (isPortNumber(m.hostPort) && hostIpValid(m))) &&
        mappingProblem(list, i, hostMode) === null,
    )
  )
}

/**
 * What gets staged: without the editor-only ipMode, and in host network mode with the host port the container's and
 * no address (the app opens the port on the server itself; the editor shows no address there either).
 */
export function stagedMappings(list: readonly DraftMapping[], hostMode: boolean): PortMapping[] {
  return list.map((m) => ({
    containerPort: m.containerPort as number,
    protocol: m.protocol,
    hostPort: (hostMode ? m.containerPort : m.hostPort) as number,
    hostIp: hostMode ? '' : m.hostIp,
  }))
}

/** Where a staged mapping's host port listens, as the Host IP select names it. */
const listensOn = (hostIp: string) =>
  hostIp === '' ? 'LAN IP' : hostIp === '0.0.0.0' ? 'all interfaces (0.0.0.0)' : hostIp

/** A port mapping host network mode would be refused for: its index in the list, and the line that says why. */
export interface HostModeProblem {
  index: number
  text: string
}

/**
 * Why host network mode would be refused with the service's staged (or applied) port mappings, one line per problem,
 * each naming its mapping as the Port mappings section does (`Port mapping 5432 to 15432/tcp (LAN IP): use 5432 as the
 * host port`): the server's own rules (portMappingIssues, in their few words: the section says the rule once), which
 * a mapping made for bridge mode can break (a host port other than its container port, or a port listed for two
 * addresses). `index` is the mapping's, for a link to its line. Empty when host network mode can be staged on them.
 */
export function hostModeProblems(ports: readonly PortMapping[]): HostModeProblem[] {
  return portMappingIssues(ports, true).map(({ index, short }) => {
    const m = ports[index] as PortMapping
    return {
      index,
      text: `Port mapping ${m.containerPort} to ${m.hostPort}/${m.protocol} (${listensOn(m.hostIp)}): ${short}`,
    }
  })
}

/**
 * Why HTTP address `i` cannot be staged beside the others, or null: a hostname an earlier row already lists, which
 * the proxy can route to one port only. The subdomain itself is checked by subdomainProblem.
 */
export function routeProblem(routes: readonly DraftRoute[], i: number): string | null {
  const r = routes[i]
  if (!r?.domainId || r.subdomain === '') return null
  const first = routes.slice(0, i).find((x) => x.domainId === r.domainId && x.subdomain === r.subdomain)
  if (!first) return null
  return first.containerPort === r.containerPort || !isPortNumber(first.containerPort)
    ? 'This hostname is listed twice'
    : `This hostname already goes to port ${first.containerPort}`
}

/**
 * What keeps the domain of an HTTP address from being staged, or null. None chosen: the address was added while the
 * domains loaded. One the server does not list: removed since it was chosen (in another tab, through the API), which
 * the server refuses ("Unknown domain"). `domainIds` are the domains the server lists, null while they load (or
 * failed to): an id is only called removed against a list that loaded. A domain just added is in the list by the time
 * an address gets it (the Add a domain dialog waits for the list), so it is never called removed.
 */
export function routeDomainProblem(
  route: Pick<DraftRoute, 'domainId'>,
  domainIds: readonly string[] | null,
): string | null {
  if (route.domainId === '')
    return domainIds?.length === 0
      ? 'Add a domain first: choose "Add a domain…" in the Domain list'
      : 'Choose a domain'
  if (domainIds === null || domainIds.includes(route.domainId)) return null
  return domainIds.length === 0
    ? 'Domain removed: add another with "Add a domain…" in the Domain list'
    : 'Domain removed: pick another'
}

/**
 * Whether the HTTP addresses can be staged as they are: a domain the server lists (`domainIds`, null while they load:
 * see routeDomainProblem), a subdomain and a port each, no hostname twice.
 */
export function routesValid(routes: readonly DraftRoute[], domainIds: readonly string[] | null): boolean {
  return (
    routes.length <= MAX_ROUTES &&
    routes.every(
      (r, i) =>
        routeDomainProblem(r, domainIds) === null &&
        (r.subdomain === APEX || LABEL_RE.test(r.subdomain)) &&
        isPortNumber(r.containerPort) &&
        routeProblem(routes, i) === null,
    )
  )
}

export function stagedRoutes(routes: readonly DraftRoute[]): HttpRoute[] {
  return routes.map((r) => ({
    domainId: r.domainId,
    subdomain: r.subdomain,
    containerPort: r.containerPort as number,
    bufferRequests: r.bufferRequests ?? false,
    http3: r.http3 ?? true,
  }))
}
