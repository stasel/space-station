/**
 * Addresses of the hostnames Space station's proxy serves. Shared: the server builds the service cards' links with
 * it, and the web app the Domains and Settings pages' links.
 */

/**
 * The host ports the proxy publishes (domains.caddy: SPACE_STATION_CADDY_HTTP_PORT and
 * SPACE_STATION_CADDY_HTTPS_PORT).
 */
export interface ProxyPorts {
  httpPort: number
  httpsPort: number
}

/**
 * The address of a hostname the proxy serves: `scheme://hostname`, with the proxy's port for that scheme when it is
 * not the scheme's own (443, 80). Until the ports are known, without one.
 */
export function publicUrl(
  scheme: 'http' | 'https',
  hostname: string,
  ports: ProxyPorts | null | undefined,
): string {
  const port = scheme === 'https' ? ports?.httpsPort : ports?.httpPort
  const standard = scheme === 'https' ? 443 : 80
  return port && port !== standard ? `${scheme}://${hostname}:${port}` : `${scheme}://${hostname}`
}
