/**
 * The ports table of a service. Accessible names of its controls, which screen readers announce and the e2e specs
 * find them by (keep them stable):
 * - each port is a group named "Port <number>/<protocol>", e.g. "Port 80/tcp" ("New port" until it has a number);
 * - in it: "Container port", "Protocol", "Label", "Remove port", "Add subdomain", the switch "Expose on host",
 *   "Host port", "Host IP" (the select) and "Host IP address" (the field for a specific address);
 * - per subdomain of a port: "Subdomain", "Domain" and "Remove subdomain".
 * With port detection (Settings): the button "Detect ports", the list "Detected ports" with an "Add <number>/<protocol>"
 * button per port (e.g. "Add 8080/tcp"), and "Hide detected ports".
 */
import {
  APEX,
  type ExposedPort,
  type HostBinding,
  hostBindingSchema,
  hostnameFor,
  isLikelyHttpPort,
  LABEL_RE,
  MAX_PORTS,
  NON_HTTP_PORTS,
  type PortOffer,
  type PortSpec,
  type ProxyRoute,
  portOffers,
  suggestHttpPort,
} from '@space-station/shared'
import { useMutation } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Globe, Lock, Plug, Plus, ScanSearch, Trash2, TriangleAlert, X } from 'lucide-react'
import { type Ref, useEffect, useId, useRef, useState } from 'react'
import { NumberInput } from '@/components/number-input'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { plural } from '@/lib/format'
import { errorMessage, type RouterOutputs, trpc, UNBATCHED } from '@/lib/trpc'
import { cn } from '@/lib/utils'

export interface DomainOption {
  id: string
  name: string
  scheme: 'http' | 'https'
}

/** Where a host port listens: the LAN IP (''), every interface (0.0.0.0) or an address typed in. */
export type IpMode = 'lan' | 'all' | 'custom'

/**
 * A host binding being edited. `ipMode` keeps "Specific address…" chosen while its field is empty or half typed;
 * it exists only in the editor, and withoutIpMode() drops it before staging.
 */
export type DraftHost = HostBinding & { ipMode?: IpMode }

/** Ports with numbers still being typed (NaN/null) are kept in the editor until they are valid. */
export type DraftPort = Omit<PortSpec, 'containerPort' | 'host'> & {
  containerPort: number | null
  host: DraftHost | null
}

export function emptyPort(): DraftPort {
  return { containerPort: null, protocol: 'tcp', name: '', proxy: [], host: null }
}

function ipModeOf(host: DraftHost): IpMode {
  return host.ipMode ?? (host.hostIp === '' ? 'lan' : host.hostIp === '0.0.0.0' ? 'all' : 'custom')
}

/** An address the server accepts; a specific address must be filled in rather than fall back to the LAN IP. */
function hostIpValid(host: DraftHost): boolean {
  return (
    hostBindingSchema.shape.hostIp.safeParse(host.hostIp).success &&
    (ipModeOf(host) !== 'custom' || host.hostIp !== '')
  )
}

export function portsValid(ports: DraftPort[]): ports is PortSpec[] {
  return (
    ports.length <= MAX_PORTS &&
    ports.every(
      (p) =>
        p.containerPort !== null &&
        Number.isInteger(p.containerPort) &&
        p.containerPort >= 1 &&
        p.containerPort <= 65535 &&
        (!p.host ||
          (Number.isInteger(p.host.hostPort) &&
            p.host.hostPort >= 1 &&
            p.host.hostPort <= 65535 &&
            hostIpValid(p.host))) &&
        p.proxy.every((r) => r.domainId && (r.subdomain === APEX || LABEL_RE.test(r.subdomain))),
    )
  )
}

/** The ports without the editor-only ipMode: what gets staged, and what to compare with the saved ports. */
export function withoutIpMode<P extends DraftPort>(ports: P[]): P[] {
  return ports.map((p) => (p.host ? { ...p, host: { hostPort: p.host.hostPort, hostIp: p.host.hostIp } } : p))
}

const portKey = (port: number | null, protocol: string) => `${port}/${protocol}`

type Detected = RouterOutputs['ports']['detect']

/** What a finished detection says about the ports it found. */
function detectedSummary(found: Detected, offers: number): string {
  if (offers > 0) return `${found.containerName}: ${plural(offers, 'port')} not in the table yet`
  if (found.ports.length === 0 && found.exposed.length === 0)
    return `${found.containerName} listens on no ports, and its image exposes none`
  return `The table already lists the ports found in ${found.containerName}`
}

export function PortsEditor({
  ports,
  onChange,
  domains,
  privateHost,
  hostMode,
  serverLanIp,
  knownPorts,
  detect,
}: {
  ports: DraftPort[]
  onChange: (ports: DraftPort[]) => void
  domains: DomainOption[]
  /** e.g. api.shop.internal */
  privateHost: string
  hostMode?: boolean
  serverLanIp: string
  /** Ports the image exposes: the proxy port suggestion takes them into account. */
  knownPorts?: readonly ExposedPort[]
  /** Offers "Detect ports" for this service, enabled while it has a running container to read them from. */
  detect?: { serviceId: string; running: boolean }
}) {
  const id = useId()
  const update = (i: number, p: DraftPort) => onChange(ports.map((x, j) => (j === i ? p : x)))
  const detection = useMutation(trpc.ports.detect.mutationOptions(UNBATCHED))
  const found = detection.data
  const offers = found ? portOffers(found, ports) : []
  const detectRef = useRef<HTMLButtonElement>(null)
  const hideRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  /** The position of the detected port added last: the focus moves to the one that takes its place, or to Hide. */
  const [addedAt, setAddedAt] = useState<number | null>(null)
  useEffect(() => {
    if (addedAt === null) return
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-offer]')
    const next = buttons?.[Math.min(addedAt, buttons.length - 1)] ?? hideRef.current
    next?.focus()
    setAddedAt(null)
  }, [addedAt])

  // the ports known outside the table (EXPOSE, sockets found) count for the proxy port suggestion, except those
  // the container listens on at loopback only: the proxy cannot reach them, whatever the image exposes
  const loopbackOnly = new Set(
    found?.ports.filter((p) => p.loopbackOnly).map((p) => portKey(p.port, p.protocol)),
  )
  const known = [
    ...(knownPorts ?? []),
    ...(found ? [...found.ports, ...found.exposed] : []).filter(
      (p) => !loopbackOnly.has(portKey(p.port, p.protocol)),
    ),
  ]
  const listed = new Set(ports.map((p) => portKey(p.containerPort, p.protocol)))
  const rowPorts = ports.flatMap((p): ExposedPort[] =>
    p.containerPort !== null && Number.isInteger(p.containerPort)
      ? [{ port: p.containerPort, protocol: p.protocol }]
      : [],
  )
  /** Known ports the table lacks: what a row without a number is pointed at when it gets a subdomain. */
  const spare = known.filter((p) => !listed.has(portKey(p.port, p.protocol)))
  const candidates = [...rowPorts, ...known]
  const httpPort = suggestHttpPort(candidates)
  /** Marked "likely HTTP" while the choice is open: several rows, none proxied yet. */
  const hinted =
    ports.length > 1 &&
    !ports.some((p) => p.proxy.length > 0) &&
    httpPort !== null &&
    isLikelyHttpPort(httpPort)
      ? httpPort
      : null

  // a live region that is always there, so that screen readers announce what a detection found
  const detectNote = detection.isPending
    ? 'Detecting ports…'
    : detection.error
      ? errorMessage(detection.error)
      : found
        ? detectedSummary(found, offers.length)
        : detect && !detect.running
          ? 'Needs a running container'
          : ''

  return (
    <div className="space-y-3">
      {ports.length === 0 && (
        <p className="rounded-lg border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
          No ports. Add the port your app listens on to reach it through the proxy or from the host.
        </p>
      )}
      {ports.map((p, i) => (
        <PortRow
          // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity besides their position while editing
          key={i}
          port={p}
          onChange={(np) => update(i, np)}
          onRemove={() => onChange(ports.filter((_, j) => j !== i))}
          domains={domains}
          privateHost={privateHost}
          hostMode={hostMode}
          serverLanIp={serverLanIp}
          likelyHttp={hinted !== null && p.containerPort === hinted && p.protocol === 'tcp'}
          candidates={candidates}
          spare={spare}
        />
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={ports.length >= MAX_PORTS}
          onClick={() => onChange([...ports, emptyPort()])}
        >
          <Plus />
          Add port
        </Button>
        {detect && (
          <>
            <Button
              ref={detectRef}
              type="button"
              variant="outline"
              size="sm"
              disabled={!detect.running}
              // not `disabled` while it runs: that would drop the keyboard focus, which then lands on the sheet
              aria-disabled={detection.isPending || undefined}
              className={cn(detection.isPending && 'opacity-50')}
              aria-describedby={detect.running ? undefined : `${id}-detect`}
              onClick={() => !detection.isPending && detection.mutate({ serviceId: detect.serviceId })}
            >
              {detection.isPending ? <Spinner /> : <ScanSearch />}
              Detect ports
            </Button>
            <span
              id={`${id}-detect`}
              aria-live="polite"
              className={cn('text-xs', detection.error ? 'text-destructive' : 'text-muted-foreground')}
            >
              {detectNote}
            </span>
            {(found || detection.error) && (
              <Button
                ref={hideRef}
                type="button"
                size="icon-xs"
                variant="ghost"
                className="-ml-2 text-muted-foreground"
                title="Hide detected ports"
                aria-label="Hide detected ports"
                onClick={() => {
                  detection.reset()
                  detectRef.current?.focus()
                }}
              >
                <X />
              </Button>
            )}
          </>
        )}
        {ports.length > MAX_PORTS && (
          <span className="text-destructive text-xs">
            A service can list at most {MAX_PORTS} ports: remove {ports.length - MAX_PORTS}.
          </span>
        )}
      </div>
      {offers.length > 0 && (
        <DetectedPortList
          listRef={listRef}
          offers={offers}
          httpPort={httpPort}
          canAdd={ports.length < MAX_PORTS}
          onAdd={(o, i) => {
            setAddedAt(i)
            onChange([
              ...ports,
              { containerPort: o.port, protocol: o.protocol, name: '', proxy: [], host: null },
            ])
          }}
        />
      )}
    </div>
  )
}

/** The ports a detection found that the table lacks, each with a one-click Add of a private port row. */
function DetectedPortList({
  listRef,
  offers,
  httpPort,
  canAdd,
  onAdd,
}: {
  listRef: Ref<HTMLUListElement>
  offers: PortOffer[]
  /** The likeliest HTTP port of the service, marked when it is one of these. */
  httpPort: number | null
  canAdd: boolean
  onAdd: (offer: PortOffer, index: number) => void
}) {
  return (
    <ul ref={listRef} aria-label="Detected ports" className="divide-y rounded-lg border text-sm">
      {offers.map((o, i) => {
        const label = `${o.port}/${o.protocol}`
        const wellKnown = NON_HTTP_PORTS[o.port]
        return (
          <li key={label} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
            <span className="font-mono">{label}</span>
            {wellKnown && <span className="text-muted-foreground text-xs">{wellKnown}</span>}
            {o.protocol === 'tcp' && o.port === httpPort && !o.loopbackOnly && isLikelyHttpPort(o.port) && (
              <Badge variant="secondary">likely HTTP</Badge>
            )}
            <span className="text-muted-foreground text-xs">
              {o.listening
                ? o.exposed
                  ? 'listening · exposed by the image'
                  : 'listening'
                : 'exposed by the image, not listening now'}
            </span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="ml-auto"
              data-offer
              aria-label={`Add ${label}`}
              disabled={!canAdd}
              onClick={() => onAdd(o, i)}
            >
              <Plus />
              Add
            </Button>
            {o.loopbackOnly && (
              <p className="flex w-full items-center gap-1.5 text-warning text-xs">
                <TriangleAlert className="size-3.5 shrink-0" />
                Listens on 127.0.0.1 only, so other containers and the proxy can't reach it
              </p>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** How a port's group is named: "Port 80/tcp", or "New port" while its number is missing or not valid. */
function portGroupName(port: Pick<DraftPort, 'containerPort' | 'protocol'>): string {
  return Number.isInteger(port.containerPort) ? `Port ${port.containerPort}/${port.protocol}` : 'New port'
}

function PortRow({
  port,
  onChange,
  onRemove,
  domains,
  privateHost,
  hostMode,
  serverLanIp,
  likelyHttp,
  candidates,
  spare,
}: {
  port: DraftPort
  onChange: (p: DraftPort) => void
  onRemove: () => void
  domains: DomainOption[]
  privateHost: string
  hostMode?: boolean
  serverLanIp: string
  /** This is the port that most likely serves HTTP, while no port is proxied yet. */
  likelyHttp: boolean
  /** Every port the service is known to have: the rows, and what the image exposes or the container listens on. */
  candidates: readonly ExposedPort[]
  /** Ports the image exposes or the container listens on that no row lists. */
  spare: readonly ExposedPort[]
}) {
  const id = useId()
  /** The subdomain row added last, which takes the focus when it appears. */
  const [added, setAdded] = useState<number | null>(null)
  const nonHttp = port.containerPort !== null ? NON_HTTP_PORTS[port.containerPort] : undefined
  const own =
    port.containerPort !== null && Number.isInteger(port.containerPort)
      ? { port: port.containerPort, protocol: port.protocol }
      : null
  /** Where a subdomain of this row should point: its own port, unless that is a well-known non-HTTP one. */
  const proxyTo = suggestHttpPort(candidates, own)
  const canProxy = port.protocol === 'tcp'
  const ipChoice = port.host ? ipModeOf(port.host) : 'lan'
  const ipInvalid = !!port.host && !hostIpValid(port.host)
  const everywhere = port.host?.hostIp === '0.0.0.0' || port.host?.hostIp === '::'
  return (
    <fieldset aria-label={portGroupName(port)} className="min-w-0 rounded-lg border bg-card/40">
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2.5">
        <label htmlFor={`${id}-port`} className="text-muted-foreground text-xs">
          Container port
        </label>
        <NumberInput
          id={`${id}-port`}
          className="h-8 w-24 font-mono"
          placeholder="8080"
          value={port.containerPort}
          onValueChange={(v) => onChange({ ...port, containerPort: v })}
        />
        <Select
          value={port.protocol}
          onValueChange={(v) =>
            onChange({ ...port, protocol: v as 'tcp' | 'udp', proxy: v === 'udp' ? [] : port.proxy })
          }
        >
          <SelectTrigger size="sm" className="w-20" aria-label="Protocol">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="tcp">TCP</SelectItem>
            <SelectItem value="udp">UDP</SelectItem>
          </SelectContent>
        </Select>
        <Input
          className="h-8 w-36"
          placeholder="Label (optional)"
          aria-label="Label"
          value={port.name}
          maxLength={64}
          onChange={(e) => onChange({ ...port, name: e.target.value })}
        />
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="ml-auto text-muted-foreground"
          onClick={onRemove}
          title="Remove port"
          aria-label="Remove port"
        >
          <Trash2 />
        </Button>
      </div>

      <div className="divide-y text-sm">
        <div className="flex items-center gap-3 px-3 py-2.5">
          <Lock className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="font-medium">Private</div>
            <div className="truncate font-mono text-muted-foreground text-xs">
              {hostMode
                ? `host network · 127.0.0.1:${port.containerPort ?? '…'}`
                : `${privateHost}:${port.containerPort ?? '…'}`}
            </div>
          </div>
          <span className="text-muted-foreground text-xs">always</span>
        </div>

        <div className="px-3 py-2.5">
          <div className="flex items-center gap-3">
            <Globe className="size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 font-medium">
                Tunnel through proxy (HTTP)
                {likelyHttp && <Badge variant="secondary">likely HTTP</Badge>}
              </div>
              <div className="text-muted-foreground text-xs">
                {canProxy
                  ? 'HTTPS on subdomains of your domains, forwarded to this port'
                  : 'Only TCP ports can be proxied'}
              </div>
            </div>
            {canProxy &&
              (domains.length === 0 ? (
                <Button type="button" size="xs" variant="outline" asChild>
                  <Link to="/domains">Add a domain</Link>
                </Button>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-label="Add subdomain"
                  onClick={() => {
                    setAdded(port.proxy.length)
                    onChange({
                      ...port,
                      // a row without a number yet gets the likeliest HTTP port that no row lists
                      containerPort: port.containerPort ?? suggestHttpPort(spare),
                      proxy: [...port.proxy, { domainId: domains[0]?.id ?? '', subdomain: '' }],
                    })
                  }}
                >
                  <Plus />
                  Subdomain
                </Button>
              ))}
          </div>
          {port.proxy.length > 0 && (
            <div className="mt-2 space-y-1.5 pl-7">
              {port.proxy.map((r, j) => (
                <RouteRow
                  // biome-ignore lint/suspicious/noArrayIndexKey: editable list without ids
                  key={j}
                  route={r}
                  containerPort={port.containerPort}
                  domains={domains}
                  autoFocus={added === j}
                  onChange={(nr) =>
                    onChange({ ...port, proxy: port.proxy.map((x, k) => (k === j ? nr : x)) })
                  }
                  onRemove={() => {
                    setAdded(null)
                    onChange({ ...port, proxy: port.proxy.filter((_, k) => k !== j) })
                  }}
                />
              ))}
              {nonHttp && (
                <p className="flex items-center gap-1.5 text-warning text-xs">
                  <TriangleAlert className="size-3.5" />
                  Port {port.containerPort} is usually {nonHttp}, which is not HTTP. Expose it on the host
                  instead{proxyTo !== null && proxyTo !== port.containerPort && `, or proxy port ${proxyTo}`}.
                </p>
              )}
            </div>
          )}
        </div>

        <div className={cn('px-3 py-2.5', hostMode && 'opacity-60')}>
          <div className="flex items-center gap-3">
            <Plug className="size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">
                <span id={`${id}-host`}>Expose on host</span> ({port.protocol.toUpperCase()})
              </div>
              <div id={`${id}-host-hint`} className="text-muted-foreground text-xs">
                {hostMode
                  ? 'Host network mode: the port is already open on the host'
                  : 'For non-HTTP clients such as a database tool on your LAN'}
              </div>
            </div>
            <Switch
              aria-labelledby={`${id}-host`}
              aria-describedby={`${id}-host-hint`}
              disabled={hostMode}
              checked={!!port.host}
              onCheckedChange={(on) =>
                onChange({ ...port, host: on ? { hostPort: port.containerPort ?? 0, hostIp: '' } : null })
              }
            />
          </div>
          {port.host && !hostMode && (
            <div className="mt-2 flex flex-wrap items-center gap-2 pl-7">
              <label htmlFor={`${id}-host-port`} className="text-muted-foreground text-xs">
                Host port
              </label>
              <NumberInput
                id={`${id}-host-port`}
                className="h-8 w-24 font-mono"
                value={port.host.hostPort}
                onValueChange={(v) =>
                  port.host && onChange({ ...port, host: { ...port.host, hostPort: v ?? Number.NaN } })
                }
              />
              <span className="text-muted-foreground text-xs">on</span>
              <Select
                value={ipChoice}
                onValueChange={(v) =>
                  port.host &&
                  onChange({
                    ...port,
                    host: {
                      ...port.host,
                      ipMode: v as IpMode,
                      hostIp: v === 'lan' ? '' : v === 'all' ? '0.0.0.0' : '127.0.0.1',
                    },
                  })
                }
              >
                <SelectTrigger size="sm" className="w-56" aria-label="Host IP">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="lan">
                    LAN IP {serverLanIp ? `(${serverLanIp})` : '(set in Settings)'}
                  </SelectItem>
                  <SelectItem value="all">All interfaces (0.0.0.0)</SelectItem>
                  <SelectItem value="custom">Specific address…</SelectItem>
                </SelectContent>
              </Select>
              {ipChoice === 'custom' && (
                <Input
                  className="h-8 w-40 font-mono"
                  value={port.host.hostIp}
                  placeholder="127.0.0.1"
                  aria-label="Host IP address"
                  aria-invalid={ipInvalid}
                  aria-describedby={ipInvalid ? `${id}-ip-error` : undefined}
                  onChange={(e) =>
                    // a saved binding has no ipMode yet: keep "Specific address…" while the field is emptied
                    port.host &&
                    onChange({
                      ...port,
                      host: { ...port.host, ipMode: 'custom', hostIp: e.target.value.trim() },
                    })
                  }
                />
              )}
              {ipChoice === 'custom' && ipInvalid && (
                <span id={`${id}-ip-error`} className="text-destructive text-xs">
                  Enter an IPv4 or IPv6 address
                </span>
              )}
              {everywhere && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="inline-flex items-center gap-1 text-warning text-xs">
                      <TriangleAlert className="size-3.5" />
                      bypasses ufw
                    </span>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-xs">
                    Docker writes its own firewall rules, so a port on 0.0.0.0 is reachable from every network
                    the server is on, whatever ufw says.
                  </TooltipContent>
                </Tooltip>
              )}
              {!serverLanIp && ipChoice === 'lan' && (
                <span className="text-warning text-xs">
                  No LAN IP set: Docker publishes on all interfaces
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    </fieldset>
  )
}

/** The message under a subdomain field, or null. An empty field is only flagged once it was left. */
function subdomainError(subdomain: string, touched: boolean): string | null {
  if (subdomain === '') return touched ? 'Enter a subdomain, or @ for the domain itself' : null
  if (subdomain !== APEX && !LABEL_RE.test(subdomain))
    return 'One DNS label (letters, digits, dashes), or @ for the domain itself'
  return null
}

/** One subdomain a port is proxied on: "<subdomain> . <domain>". */
function RouteRow({
  route,
  containerPort,
  domains,
  autoFocus,
  onChange,
  onRemove,
}: {
  route: ProxyRoute
  containerPort: number | null
  domains: DomainOption[]
  autoFocus: boolean
  onChange: (r: ProxyRoute) => void
  onRemove: () => void
}) {
  const id = useId()
  // the field starts empty: it says what is missing only after the user has been there
  const [touched, setTouched] = useState(false)
  const d = domains.find((x) => x.id === route.domainId)
  const sub = route.subdomain
  const error = subdomainError(sub, touched)
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Input
        className="h-8 w-40 font-mono"
        placeholder="app or @"
        aria-label="Subdomain"
        autoFocus={autoFocus}
        value={sub}
        aria-invalid={error !== null}
        aria-describedby={error ? `${id}-error` : d && sub ? `${id}-url` : undefined}
        onBlur={() => setTouched(true)}
        onChange={(e) => onChange({ ...route, subdomain: e.target.value.trim().toLowerCase() })}
      />
      <span className="text-muted-foreground">.</span>
      <Select value={route.domainId} onValueChange={(v) => onChange({ ...route, domainId: v })}>
        <SelectTrigger size="sm" className="min-w-40 font-mono" aria-label="Domain">
          <SelectValue placeholder="domain" />
        </SelectTrigger>
        <SelectContent>
          {domains.map((dm) => (
            <SelectItem key={dm.id} value={dm.id} className="font-mono">
              {dm.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        className="text-muted-foreground"
        title="Remove subdomain"
        aria-label="Remove subdomain"
        onClick={onRemove}
      >
        <X />
      </Button>
      {error ? (
        <span id={`${id}-error`} className="w-full text-destructive text-xs">
          {error}
        </span>
      ) : (
        d &&
        sub && (
          <span id={`${id}-url`} className="w-full font-mono text-muted-foreground text-xs">
            {d.scheme}://{hostnameFor(sub, d.name)} → :{containerPort ?? '…'}
          </span>
        )
      )}
    </div>
  )
}
