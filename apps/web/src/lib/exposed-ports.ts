/**
 * What the Networking tab's exposed ports list says about the image it reads (`ports.exposed`, apps/server/src/trpc/
 * routers/ports.ts): where the ports come from, why there are none, whether a scan of the running container fits that
 * image, and which ports the service is known to have for the guesses of a new HTTP address or HTTP health check.
 * Pure, so the unit tests import it (no imports from the web app).
 */
import { type ExposedPort, type ImageExposedPorts, shortSha } from '@space-station/shared'

/** A port "Scan the running container" (`ports.detect`) found: listening on 127.0.0.1 only, or reachable. */
export type ScannedPort = ExposedPort & { loopbackOnly: boolean }

/**
 * Where the list's ports were read (the image), for the Exposed ports section's info button; null while none was read.
 * A reference pinned by digest is shortened, as its 64 hex digits would run out of the tooltip.
 */
export function exposedPortsOrigin(view: ImageExposedPorts | undefined): string | null {
  const image = view?.image
  if (!image) return null
  // an image id without its sha256: prefix, as `docker images` shows it
  const name = image.ref
    ? image.ref.replace(/@sha256:([0-9a-f]{12})[0-9a-f]+$/, '@sha256:$1…')
    : image.id.replace(/^sha256:/, '').slice(0, 12)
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

/**
 * What the list says while it has no port (no single one: ranges are named under it), in one short line. The Scan
 * button right under the list offers to find the ports the container listens on, and the Port mappings section says
 * what host network mode asks for, so neither is repeated here.
 */
export function exposedPortsEmpty(o: {
  /** The answer of `ports.exposed`; undefined while it loads or after it failed. */
  view: ImageExposedPorts | undefined
  /** Why `ports.exposed` failed, such as Docker being unavailable. */
  error: string | null
  /** The image reference the settings name; null for a GitHub source. */
  image: string | null
}): string {
  if (o.error) return `The image's ports can't be read: ${o.error}`
  if (!o.view) return 'Reading the image…'
  // Worded for every way to get here: never deployed, a staged change of source, an image or build removed since
  switch (o.view.reason) {
    case 'not-pulled':
      return `${o.image ?? 'The image'} is not on the server yet: its ports show once a deploy pulls it.`
    case 'not-built':
      return 'No image is built from these settings yet: its ports show once a deploy builds it.'
    case 'no-image':
      return 'No image to read ports from yet.'
  }
  return o.view.ranges.length > 0 ? 'The image exposes only port ranges.' : 'The image exposes no ports.'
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
