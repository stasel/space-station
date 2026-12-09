/**
 * The ports of a service's container, listed for reference above its port mappings and HTTP addresses: the ports its
 * image exposes (the pulled image's in the New service dialog; `ports.exposed` in the service sheet, read from the
 * image on the server, no scan needed) and, after "Scan the running container" (the service sheet), the ones the
 * container listens on. A scan reads the container that runs, so it is not offered while the list reads another image
 * (a staged change of source). The list itself changes nothing: each port offers to forward it to a host port or, for
 * TCP, to give it an HTTP address, which adds a line to those sections (an address through `HttpAddresses`' `addFor`,
 * which asks for a domain first when there is none). Accessible names (screen readers announce them, the e2e specs
 * find controls by them; keep them stable):
 * - the list "Exposed ports", one item per port;
 * - per port the buttons "Forward <port>/<protocol>" and "Add an HTTP address for <port>/tcp", e.g. "Forward 80/tcp";
 * - with scanning: the buttons "Scan the running container" and "Hide scan results".
 */
import {
  type ExposedPort,
  type ExposedRange,
  isLikelyHttpPort,
  NON_HTTP_PORTS,
  portReference,
  suggestHttpPort,
} from '@space-station/shared'
import { useMutation, useMutationState } from '@tanstack/react-query'
import { ArrowRightLeft, Globe, ScanSearch, TriangleAlert, X } from 'lucide-react'
import { useId, useRef } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import type { ScannedPort } from '@/lib/exposed-ports'
import { plural } from '@/lib/format'
import type { DraftMapping, DraftRoute } from '@/lib/port-drafts'
import { errorMessage, type RouterOutputs, trpc, UNBATCHED } from '@/lib/trpc'
import { cn } from '@/lib/utils'

/** Ranges named under the list before the rest is only counted. */
const NAMED_RANGES = 6

/** The ranges the image exposes, e.g. "49152-65535/udp and 2 more ranges"; null if none. */
function rangesText(ranges: readonly ExposedRange[]): string | null {
  const parts = ranges.slice(0, NAMED_RANGES).map((r) => `${r.start}-${r.end}/${r.protocol}`)
  if (ranges.length > NAMED_RANGES) parts.push(plural(ranges.length - NAMED_RANGES, 'more range'))
  const last = parts.pop()
  return last === undefined ? null : parts.length > 0 ? `${parts.join(', ')} and ${last}` : last
}

type Scan = RouterOutputs['ports']['detect']

/**
 * The ports the latest "Scan the running container" of this service found, while TanStack Query keeps that scan (5
 * minutes after the list that made it is gone); none before a scan. For the guesses of other tabs, such as the port of
 * a new HTTP health check; each says whether it listens on 127.0.0.1 only, which the proxy can't reach.
 */
export function useScannedPorts(serviceId: string): ScannedPort[] {
  const scans = useMutationState({
    filters: { mutationKey: trpc.ports.detect.mutationKey(), status: 'success' },
    select: (m) => ({
      serviceId: (m.state.variables as { serviceId?: string } | undefined)?.serviceId,
      ports: (m.state.data as Scan | undefined)?.ports ?? [],
    }),
  })
  return scans.findLast((s) => s.serviceId === serviceId)?.ports ?? []
}

export function ExposedPorts({
  exposed,
  origin,
  scan,
  mappings,
  routes,
  onForward,
  onAddAddress,
  canForward = true,
  canRoute = true,
  empty,
}: {
  /** The ports the image exposes, as far as they are known without a scan: single ports and ranges apart. */
  exposed: { ports: readonly ExposedPort[]; ranges: readonly ExposedRange[] }
  /** Where the image's ports were read, said under the list. */
  origin?: string | null
  /**
   * Offers "Scan the running container" for this service, enabled while it has a running container to read.
   * `otherImage`: the list reads another image than the one that container runs (a staged change of source), so a
   * scan would mix the two: it is not offered, and an earlier one is left out, until a deploy.
   */
  scan?: { serviceId: string; running: boolean; hostNetwork: boolean; otherImage?: boolean }
  mappings: readonly DraftMapping[]
  routes: readonly DraftRoute[]
  onForward: (port: ExposedPort) => void
  onAddAddress: (port: ExposedPort) => void
  /** False once the mappings or the HTTP addresses are at their limit. */
  canForward?: boolean
  canRoute?: boolean
  /**
   * What the list says while it has no port; a function is told whether a scan can add ports now (offered, not run
   * yet), to suggest one only then.
   */
  empty: string | ((canScan: boolean) => string)
}) {
  const id = useId()
  const detection = useMutation(trpc.ports.detect.mutationOptions(UNBATCHED))
  const stale = !!scan?.otherImage
  // a scan of the container that runs says nothing about another image
  const found = stale ? undefined : detection.data
  const failed = stale ? null : detection.error
  const scanning = detection.isPending && !stale
  const scanRef = useRef<HTMLButtonElement>(null)
  const refs = portReference(
    { ports: found?.ports ?? [], exposed: exposed.ports, ranges: exposed.ranges },
    { ports: mappings, routes },
  )
  const ranges = rangesText(exposed.ranges)
  // the proxy cannot reach a port the container listens on at loopback only, whatever the image exposes
  const httpPort = suggestHttpPort(refs.filter((r) => !r.loopbackOnly))

  // a live region that is always there, so that screen readers announce what a scan found
  const scanNote = !scan
    ? ''
    : scanning
      ? 'Scanning…'
      : failed
        ? errorMessage(failed)
        : found
          ? found.ports.length === 0
            ? `${found.containerName} listens on no ports`
            : `${found.containerName} listens on ${plural(found.ports.length, 'port')}`
          : scan.hostNetwork
            ? "In host network mode the container's sockets are the server's: there is nothing to scan"
            : !scan.running
              ? 'Needs a running container'
              : stale
                ? 'The container runs the deployed image, not the staged one: deploy to scan it'
                : ''
  const canScan = !!scan && scan.running && !scan.hostNetwork && !stale && !found && !scanning

  return (
    <div className="space-y-2">
      {refs.length === 0 ? (
        // wrap-anywhere: an image reference with a digest is 64 characters without a break
        <p className="wrap-anywhere rounded-lg border border-dashed px-4 py-4 text-center text-muted-foreground text-sm">
          {typeof empty === 'function' ? empty(canScan) : empty}
        </p>
      ) : (
        <ul aria-label="Exposed ports" className="divide-y rounded-lg border text-sm">
          {refs.map((p) => {
            const label = `${p.port}/${p.protocol}`
            const wellKnown = NON_HTTP_PORTS[p.port]
            const uses = [p.forwarded && 'forwarded', p.routed && 'has an HTTP address'].filter(Boolean)
            return (
              <li key={label} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
                <span className="font-mono">{label}</span>
                {wellKnown && <span className="text-muted-foreground text-xs">{wellKnown}</span>}
                {p.protocol === 'tcp' && p.port === httpPort && isLikelyHttpPort(p.port) && (
                  <Badge variant="secondary">likely HTTP</Badge>
                )}
                <span className="text-muted-foreground text-xs">
                  {p.listening
                    ? p.exposed
                      ? 'listening · exposed by the image'
                      : 'listening'
                    : found
                      ? 'exposed by the image, not listening now'
                      : 'exposed by the image'}
                  {uses.length > 0 && ` · ${uses.join(', ')}`}
                </span>
                <span className="ml-auto flex gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    aria-label={`Forward ${label}`}
                    disabled={!canForward}
                    onClick={() => onForward(p)}
                  >
                    <ArrowRightLeft />
                    Forward
                  </Button>
                  {p.protocol === 'tcp' && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      aria-label={`Add an HTTP address for ${label}`}
                      disabled={!canRoute || p.loopbackOnly}
                      onClick={() => onAddAddress(p)}
                    >
                      <Globe />
                      HTTP address
                    </Button>
                  )}
                </span>
                {p.loopbackOnly && (
                  <p className="flex w-full items-center gap-1.5 text-warning text-xs">
                    <TriangleAlert className="size-3.5 shrink-0" />
                    Listens on 127.0.0.1 only, so other containers and the proxy can't reach it
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {(ranges || origin) && (
        <p className="wrap-anywhere text-muted-foreground text-xs">
          {ranges && `The image ${refs.some((r) => r.exposed) ? 'also exposes' : 'exposes'} ${ranges}. `}
          {origin}
        </p>
      )}
      {scan && (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            ref={scanRef}
            type="button"
            variant="outline"
            size="sm"
            disabled={!scan.running || scan.hostNetwork || stale}
            // not `disabled` while it runs: that would drop the keyboard focus, which then lands on the sheet
            aria-disabled={scanning || undefined}
            className={cn(scanning && 'opacity-50')}
            aria-describedby={`${id}-scan`}
            onClick={() => !detection.isPending && detection.mutate({ serviceId: scan.serviceId })}
          >
            {scanning ? <Spinner /> : <ScanSearch />}
            Scan the running container
          </Button>
          <span
            id={`${id}-scan`}
            aria-live="polite"
            className={cn('text-xs', failed ? 'text-destructive' : 'text-muted-foreground')}
          >
            {scanNote}
          </span>
          {(found || failed) && (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="-ml-2 text-muted-foreground"
              title="Hide scan results"
              aria-label="Hide scan results"
              onClick={() => {
                detection.reset()
                scanRef.current?.focus()
              }}
            >
              <X />
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
