/**
 * Port mappings and HTTP addresses for the tests of every package: a mapping is published on the LAN IP unless `more`
 * says otherwise, an HTTP address goes to DOMAIN_ID unless told.
 */
import type { HttpRoute, PortMapping } from '../../src/index.ts'

/** An id as domains have them (idSchema). */
export const DOMAIN_ID = 'dom_example1'
export const OTHER_DOMAIN_ID = 'dom_example2'

export function mapping(
  containerPort: number,
  hostPort = containerPort,
  more: Partial<PortMapping> = {},
): PortMapping {
  return { containerPort, protocol: 'tcp', hostPort, hostIp: '', ...more }
}

export function route(subdomain: string, containerPort: number, domainId = DOMAIN_ID): HttpRoute {
  return { domainId, subdomain, containerPort, bufferRequests: false, http3: true }
}
