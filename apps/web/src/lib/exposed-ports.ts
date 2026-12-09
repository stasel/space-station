/**
 * What the Networking tab's exposed ports list says about the image it reads (`ports.exposed`, apps/server/src/trpc/
 * routers/ports.ts): where the ports come from, why there are none, whether a scan of the running container fits that
 * image, and which ports the service is known to have for the guesses of a new HTTP address or HTTP health check.
 * Pure, so the unit tests import it (no imports from the web app).
 */
import { type ExposedPort, type ImageExposedPorts, shortSha } from '@space-station/shared'

/** A port "Scan the running container" (`ports.detect`) found: listening on 127.0.0.1 only, or reachable. */
export type ScannedPort = ExposedPort & { loopbackOnly: boolean }

/** The line under the list naming the image its ports were read from; null while none was read. */
export function exposedPortsOrigin(view: ImageExposedPorts | undefined): string | null {
  const image = view?.image
  if (!image) return null
  // an image id without its sha256: prefix, as `docker images` shows it
  const name = image.ref ?? image.id.replace(/^sha256:/, '').slice(0, 12)
  if (image.origin === 'local') return `Read from ${name} on the server.`
  // only a GitHub build has a commit
  return image.commit
    ? `Read from the image the current deployment built from commit ${shortSha(image.commit)}.`
    : `Read from the image of the current deployment (${name}).`
}

/**
 * Whether a scan of the running container describes the image the list reads. The container runs the active
 * deployment's image, so only when the list reads that one (origin 'deployment'): after a staged change of source the
 * list reads another image (or none is on the server yet), and the old container's ports would mix with its ports.
 * True while the answer is not known (loading, failed): the scan then says for itself why it can't run.
 */
export function scanMatchesImage(view: ImageExposedPorts | undefined): boolean {
  return !view || view.image?.origin === 'deployment'
}

/** What the list says while it has no port (no single one: ranges are named under it). */
export function exposedPortsEmpty(o: {
  /** The answer of `ports.exposed`; undefined while it loads or after it failed. */
  view: ImageExposedPorts | undefined
  /** Why `ports.exposed` failed, such as Docker being unavailable. */
  error: string | null
  hostMode: boolean
  /**
   * "Scan the running container" can add ports now: the container runs the image the list reads, and no scan has
   * answered yet (after one, the scan's own note says what it found).
   */
  canScan: boolean
  /** The image reference the settings name; null for a GitHub source. */
  image: string | null
}): string {
  if (o.error) return `The image's ports can't be read: ${o.error}`
  if (o.hostMode)
    return "In host network mode the app's ports are the server's own: list the ones it opens under Port mappings."
  if (!o.view) return 'Reading the image…'
  // Worded for every way to get here: never deployed, a staged change of source, an image or build removed since
  switch (o.view.reason) {
    case 'not-pulled':
      return `${o.image ?? 'The image'} is not on the server: deploying pulls it, and its exposed ports show here then.`
    case 'not-built':
      return 'No image built from these settings is on the server: deploying builds one, and its exposed ports show here then.'
    case 'no-image':
      return 'There is no image to read ports from yet.'
  }
  // many images open ports they don't EXPOSE: a scan of the running container finds them
  const scan = o.canScan ? ' Scan the running container to list the ones it listens on.' : ''
  return `${o.view.ranges.length > 0 ? 'The image exposes only port ranges.' : 'The image exposes no ports.'}${scan}`
}

/**
 * The ports a service is known to have besides its port mappings and HTTP addresses: the single ports its image
 * exposes and, after a scan, the ones its container listens on. A new HTTP address and a new HTTP health check start
 * on the likeliest of them when the mappings and addresses suggest none (`likeliestHttpPort`, `defaultHttpCheckPort`),
 * so an internal service whose image exposes 3000 is checked on 3000, not on 80. Ranges are left out: no HTTP server
 * listens on one. `proxied`, for an HTTP address: the proxy reaches the container from outside, so a port the scan
 * found listening on 127.0.0.1 only is left out, whatever the image exposes (a health check's probe shares the
 * container's network and keeps it).
 */
export function knownPorts(
  view: Pick<ImageExposedPorts, 'ports'> | undefined,
  scanned: readonly ScannedPort[] = [],
  { proxied = false }: { proxied?: boolean } = {},
): ExposedPort[] {
  const key = (p: ExposedPort) => `${p.port}/${p.protocol}`
  const unreachable = new Set(proxied ? scanned.filter((p) => p.loopbackOnly).map(key) : [])
  const seen = new Set<string>()
  return [...(view?.ports ?? []), ...scanned].flatMap((p) => {
    const k = key(p)
    if (seen.has(k) || unreachable.has(k)) return []
    seen.add(k)
    return [{ port: p.port, protocol: p.protocol }]
  })
}
