/**
 * LAN hosts: hostnames on a domain that the proxy forwards to an address outside Docker, such as a second Pi-hole on a
 * Raspberry Pi or a UniFi controller in a VM (`settings.externalRoutes`, edited through domains.*ExternalRoute). They
 * are routed like Space station's own address, before every service, and their hostnames are kept from services the
 * same way: apply refuses a service route on one, and adding one refuses a hostname a service uses.
 */
import { hostnameFor } from '@space-station/shared'
import type { App } from '#/app.ts'
import type { StoredExternalRoute } from '#/db/settings.ts'
import { domainNames } from './env.ts'

export interface ExternalRouteView extends StoredExternalRoute {
  /** null when its domain is gone (it is then not routed). */
  hostname: string | null
}

/** The stored LAN hosts; none where the settings have no list (a store that answers null for a key). */
export function storedExternalRoutes(app: App): StoredExternalRoute[] {
  return app.settings.get('externalRoutes') ?? []
}

export function listExternalRoutes(
  app: App,
  names: ReadonlyMap<string, string> = domainNames(app),
): ExternalRouteView[] {
  return storedExternalRoutes(app)
    .map((r) => {
      const domain = names.get(r.domainId)
      return { ...r, hostname: domain ? hostnameFor(r.subdomain, domain) : null }
    })
    .sort((a, b) => (a.hostname ?? '').localeCompare(b.hostname ?? ''))
}

/** The hostnames LAN hosts take, each with the target it goes to (for messages). */
export function externalHostnames(
  app: App,
  names: ReadonlyMap<string, string> = domainNames(app),
): Map<string, string> {
  const out = new Map<string, string>()
  for (const r of listExternalRoutes(app, names)) if (r.hostname) out.set(r.hostname, r.target)
  return out
}
