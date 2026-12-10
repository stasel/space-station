/** Names of the Docker objects the panel creates. Slugs are immutable, so these never change for a service. */

export const containerName = (project: string, service: string, seq: number): string =>
  `${project}-${service}-${seq}`
export const projectNetwork = (project: string): string => `p-${project}`
export const sharedNetwork = (slug: string): string => `s-${slug}`
/**
 * The names networks: they carry the private DNS names of the active containers only (see namesNetworksFor). The
 * `_names` suffix keeps them apart from every p-/s- network (slugs never contain "_") and from the panel's own
 * `-edge` and `-internal` networks.
 */
export const projectNamesNetwork = (project: string): string => `p-${project}_names`
export const sharedNamesNetwork = (slug: string): string => `s-${slug}_names`
export const isNamesNetwork = (name: string): boolean => /^[ps]-[a-z0-9-]+_names$/.test(name)
/**
 * Prefix of the panel's own Docker objects (Caddy, its volumes, the edge networks, built images) and of the service
 * volumes. A second install on the same Docker host, or the Docker test suite, sets SPACE_STATION_DOCKER_PREFIX so the
 * two never share them.
 */
export const DOCKER_PREFIX = process.env.SPACE_STATION_DOCKER_PREFIX || 'space-station'
if (!/^[a-z0-9][a-z0-9_.-]{0,30}$/.test(DOCKER_PREFIX))
  throw new Error(`SPACE_STATION_DOCKER_PREFIX must be a short lowercase Docker name, got ${DOCKER_PREFIX}`)
/** Caddy + every service with an HTTP address. */
export const EDGE_NETWORK = `${DOCKER_PREFIX}-edge`
/** Caddy + the panel itself (for the panel's own hostname). */
export const INTERNAL_NETWORK = `${DOCKER_PREFIX}-internal`
/** Caddy's certificates and ACME account (XDG_DATA_HOME in the official image). */
export const CADDY_DATA_VOLUME = `${DOCKER_PREFIX}-caddy-data`
/** Caddy's config file, written by the panel (XDG_CONFIG_HOME in the official image). */
export const CADDY_CONFIG_VOLUME = `${DOCKER_PREFIX}-caddy-config`
/**
 * The Docker volume of a service volume. Volumes are server-wide (any service of any project mounts one by name), so
 * the name carries the install's prefix, not a project: a second install on the same Docker host has its own. The
 * underscore keeps them apart from the prefix's other objects (`<prefix>-caddy-data`). Its files are a folder in the
 * data dir (core/volume-storage.ts).
 */
export const volumeName = (volume: string): string => `${DOCKER_PREFIX}_${volume}`
export const privateDomain = (project: string, service: string): string => `${service}.${project}.internal`
/** DOCKER_PREFIX as an image repository component (no dots, so it never reads as a registry host). */
const IMAGE_PREFIX = DOCKER_PREFIX.replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '')
/** Where the panel tags the images it builds; per install, so two installs on one host never move each other's tags. */
export const builtImageRepo = (project: string, service: string): string =>
  `${IMAGE_PREFIX}/${project}-${service}`
export const PROBE_IMAGE = 'busybox:1.37'
