/**
 * The HTTP addresses of a service, one line each: a hostname on one of your domains that the proxy serves (HTTPS, or
 * HTTP for a plain HTTP domain) and forwards to a port of the container, "<subdomain> . <domain> → <port>". HTTP runs
 * over TCP, so the port is always a TCP port. Accessible names of its controls, which screen readers announce and the
 * e2e specs find them by (keep them stable):
 * - each address is a group named "HTTP address <hostname>", e.g. "HTTP address app.example.com" ("New HTTP address"
 *   until it has a valid subdomain and a domain the server lists);
 * - in it: "Subdomain", "Domain" (its list ends with "Add a domain…"), "Container port", "Proxy options" and
 *   "Remove HTTP address";
 * - "Proxy options" opens a popover of the same name with two switches, "Buffer uploads" and "HTTP/3" (HTTPS domains
 *   only), the address's `bufferRequests` and `http3`, each with its "About …" info button; an option that is not the
 *   default shows as a pill under the address while it holds.
 * - the button "Add HTTP address", or "Add a domain" while there is no domain to choose.
 * With no domain yet, every way to add an address (that button, and `addFor` for the exposed ports' "Add an HTTP
 * address for 80/tcp") opens the Add a domain dialog first, and the address goes on the domain it adds.
 * What keeps an address from being staged is said under it and marks its field: a subdomain, a domain (none chosen
 * while the list loaded, or one removed since: routeDomainProblem) or a container port missing.
 */
import {
  hostnameFor,
  MAX_ROUTES,
  NON_HTTP_PORTS,
  REQUEST_BUFFER_MB,
  subdomainProblem,
} from '@space-station/shared'
import { ArrowRight, Plus, SlidersHorizontal, Trash2, TriangleAlert } from 'lucide-react'
import { type Ref, useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import { EmptyHint, InfoTip, plainTip } from '@/components/common'
import { NumberInput } from '@/components/number-input'
import { TonePill } from '@/components/status'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { AddDomainDialog } from '@/features/add-domain-dialog'
import { useLeftField } from '@/hooks/use-left-field'
import { type DraftRoute, isPortNumber, routeDomainProblem, routeProblem } from '@/lib/port-drafts'

export interface DomainOption {
  id: string
  name: string
  scheme: 'http' | 'https'
}

/** What the parent asks of the list: the exposed ports add their addresses through it. */
export interface HttpAddressesHandle {
  /**
   * Adds an address for a port of the container, its subdomain to fill in: on the first domain, or, with no domain
   * yet, on the one the Add a domain dialog (which opens first) adds; nothing when the dialog is cancelled.
   */
  addFor: (port: number) => void
}

/** The Domain list's last item, which opens the Add a domain dialog rather than choosing a domain. */
const ADD_DOMAIN = '+add-domain'

/**
 * What the Add a domain dialog was opened for: an address's Domain list (`row`), the button under the list (`list`),
 * or a new address on a port of the exposed ports (`port`).
 */
type Adding = { for: 'row'; row: number } | { for: 'list' } | { for: 'port'; port: number }

export function HttpAddresses({
  routes,
  onChange,
  domains,
  suggestedPort,
  ref,
}: {
  routes: DraftRoute[]
  onChange: (routes: DraftRoute[]) => void
  /** The server's domains; undefined while they load (or did not), when an address cannot be checked against them. */
  domains: DomainOption[] | undefined
  /**
   * The likeliest HTTP port of the service (`likeliestHttpPort`: the ports the user mapped or gave an address first,
   * then those the image exposes or the container listens on): a new address starts on it, and a line on a port that
   * speaks something else offers it.
   */
  suggestedPort: number | null
  ref?: Ref<HttpAddressesHandle>
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const domainIds = domains?.map((d) => d.id) ?? null
  const noDomains = domains?.length === 0
  /** The Add a domain dialog is open, and for what. */
  const [adding, setAdding] = useState<Adding | null>(null)
  /**
   * The address whose Domain list takes the focus when the dialog closes. Its list item, which opened the dialog, is
   * gone by then; the button under the list gets the focus back on its own.
   */
  const focusDomainOf = useRef<number | null>(null)
  const lineAt = (i: number) => listRef.current?.querySelectorAll<HTMLElement>('[data-route]')[i]
  // An address added (here, or for a port of the exposed ports) takes the focus: its subdomain to fill in. Only one
  // added through the list: `addedHere` is the count it makes. Addresses that come from outside (a change staged in
  // another tab, which starts the edits again from the staged settings) leave the focus where the user has it.
  const count = useRef(routes.length)
  const addedHere = useRef<number | null>(null)
  const add = (r: DraftRoute) => {
    addedHere.current = routes.length + 1
    onChange([...routes, r])
  }
  useEffect(() => {
    const added = routes.length === count.current + 1 && addedHere.current === routes.length
    if (routes.length !== count.current) addedHere.current = null
    count.current = routes.length
    if (!added) return
    const rows = listRef.current?.querySelectorAll<HTMLElement>('[data-route]')
    rows?.[rows.length - 1]?.querySelector<HTMLInputElement>('input')?.focus()
  }, [routes.length])
  /** After a remove, the address whose subdomain takes the focus (-1: the button under the list). */
  const [focusRow, setFocusRow] = useState<number | null>(null)
  useEffect(() => {
    if (focusRow === null) return
    const row =
      focusRow >= 0 ? listRef.current?.querySelectorAll<HTMLElement>('[data-route]')[focusRow] : null
    ;(row?.querySelector<HTMLElement>('input') ?? addButton.current)?.focus()
    setFocusRow(null)
  }, [focusRow])
  /**
   * A key per address that stays with it when one above is removed, so that what a line remembers (its subdomain was
   * left empty, text in its port field that is no number) does not pass to the line that takes its place.
   */
  const keys = useRef<number[]>([])
  const lastKey = useRef(0)
  while (keys.current.length < routes.length) keys.current.push(++lastKey.current)
  keys.current.length = routes.length
  const update = (i: number, r: DraftRoute) => onChange(routes.map((x, j) => (j === i ? r : x)))
  const remove = (i: number) => {
    keys.current.splice(i, 1)
    onChange(routes.filter((_, j) => j !== i))
    // the address that takes its place, or the one before it, or the button under the list
    setFocusRow(routes.length > 1 ? Math.min(i, routes.length - 2) : -1)
  }
  const newRoute = (domainId: string, port: number | null): DraftRoute => ({
    domainId,
    subdomain: '',
    containerPort: port,
  })
  const openAddDomain = (a: Adding) => {
    focusDomainOf.current = a.for === 'row' ? a.row : null
    setAdding(a)
  }
  // While the domains load, an address goes on none: its Domain list says so, and offers them once they are in
  const addFor = (port: number) =>
    noDomains ? openAddDomain({ for: 'port', port }) : add(newRoute(domains?.[0]?.id ?? '', port))
  useImperativeHandle(ref, () => ({ addFor }))
  return (
    <div ref={listRef} className="space-y-2">
      {routes.length === 0 && (
        <EmptyHint>{noDomains ? 'No HTTP addresses. Add a domain first.' : 'No HTTP addresses.'}</EmptyHint>
      )}
      {routes.map((r, i) => (
        <RouteRow
          key={keys.current[i]}
          route={r}
          domains={domains ?? []}
          domainProblem={routeDomainProblem(r, domainIds)}
          problem={routeProblem(routes, i)}
          suggestion={suggestedPort}
          onChange={(next) => update(i, next)}
          onAddDomain={() => openAddDomain({ for: 'row', row: i })}
          onRemove={() => remove(i)}
        />
      ))}
      <div className="flex flex-wrap items-center gap-3">
        {noDomains ? (
          <Button
            ref={addButton}
            type="button"
            variant="outline"
            size="sm"
            onClick={() => openAddDomain({ for: 'list' })}
          >
            <Plus />
            Add a domain
          </Button>
        ) : (
          <Button
            ref={addButton}
            type="button"
            variant="outline"
            size="sm"
            disabled={routes.length >= MAX_ROUTES}
            onClick={() => add(newRoute(domains?.[0]?.id ?? '', suggestedPort))}
          >
            <Plus />
            Add HTTP address
          </Button>
        )}
        {routes.length > MAX_ROUTES && (
          <span className="text-destructive text-xs">
            A service can have at most {MAX_ROUTES} HTTP addresses: remove {routes.length - MAX_ROUTES}.
          </span>
        )}
      </div>
      <AddDomainDialog
        open={adding !== null}
        onOpenChange={(open) => !open && setAdding(null)}
        // the domain lists have it by now (the dialog waits for them), so the address is never called removed
        onAdded={(domainId) => {
          if (adding?.for === 'row') {
            const target = routes[adding.row]
            if (target) update(adding.row, { ...target, domainId })
            return
          }
          if (adding?.for === 'port') {
            add(newRoute(domainId, adding.port))
            return
          }
          // The button under the list (there was no domain): the first address with none it can use gets it (one
          // added while the domains loaded, one whose domain was removed since); a new address only when every
          // address has one
          const i = routes.findIndex((r) => routeDomainProblem(r, domainIds) !== null)
          const target = routes[i]
          if (target) update(i, { ...target, domainId })
          else add(newRoute(domainId, suggestedPort))
        }}
        returnFocusTo={() => {
          const i = focusDomainOf.current
          focusDomainOf.current = null
          return (
            (i === null ? null : lineAt(i)?.querySelector<HTMLElement>('[data-route-domain]')) ??
            addButton.current
          )
        }}
      />
    </div>
  )
}

function RouteRow({
  route,
  domains,
  domainProblem,
  problem,
  suggestion,
  onChange,
  onAddDomain,
  onRemove,
}: {
  route: DraftRoute
  domains: DomainOption[]
  /** What keeps its domain from being staged (routeDomainProblem): none chosen, or one removed since. */
  domainProblem: string | null
  /** Why it cannot be staged beside the others (a hostname listed twice), or null. */
  problem: string | null
  /** The likeliest HTTP port of the service, offered when this one is not HTTP. */
  suggestion: number | null
  onChange: (r: DraftRoute) => void
  onAddDomain: () => void
  onRemove: () => void
}) {
  const id = useId()
  // The fields start empty: they say what is missing only after the user has been there. Left with a click, only once
  // that click is over: the line under the row would otherwise move the section's Reset away from under the pointer
  const subLeft = useLeftField()
  const portLeft = useLeftField()
  const d = domains.find((x) => x.id === route.domainId)
  // an id the domains do not list (removed since it was chosen): the list shows no domain, and says why under the row
  const removed = route.domainId !== '' && domainProblem !== null
  const sub = route.subdomain
  const error = subdomainProblem(sub, subLeft.left) ?? problem
  const port = route.containerPort
  const nonHttp = isPortNumber(port) ? NON_HTTP_PORTS[port] : undefined
  // a name once there is one: a valid subdomain on a domain (while typing, an invalid one shows its error instead)
  const host = d && sub && subdomainProblem(sub, true) === null ? hostnameFor(sub, d.name) : null
  // an empty port is missing once the field was left, or once the rest of the address is filled in
  const portMissing = port === null && (portLeft.left || host !== null)
  // HTTP/3 needs TLS: a plain HTTP domain has none to turn off (while the domain is unknown, its option still shows)
  const https = d?.scheme !== 'http'
  const buffer = route.bufferRequests ?? false
  const noHttp3 = https && route.http3 === false
  return (
    <fieldset
      data-route
      aria-label={host ? `HTTP address ${host}` : 'New HTTP address'}
      className="min-w-0 rounded-lg border bg-card/40 px-3 py-2"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Input
          className="h-8 w-36 font-mono"
          placeholder="app or @"
          aria-label="Subdomain"
          value={sub}
          aria-invalid={error !== null}
          aria-describedby={error ? `${id}-error` : host ? `${id}-url` : undefined}
          onBlur={subLeft.onBlur}
          onChange={(e) => onChange({ ...route, subdomain: e.target.value.trim().toLowerCase() })}
        />
        <span className="text-muted-foreground">.</span>
        <Select
          // a removed domain is no item: the list shows its placeholder, not an empty box
          value={removed ? '' : route.domainId}
          onValueChange={(v) => (v === ADD_DOMAIN ? onAddDomain() : onChange({ ...route, domainId: v }))}
        >
          <SelectTrigger
            size="sm"
            className="min-w-36 font-mono"
            aria-label="Domain"
            data-route-domain=""
            aria-invalid={domainProblem !== null}
            aria-describedby={domainProblem ? `${id}-domain` : undefined}
          >
            <SelectValue placeholder={removed ? 'removed' : 'domain'} />
          </SelectTrigger>
          <SelectContent>
            {domains.map((dm) => (
              <SelectItem key={dm.id} value={dm.id} className="font-mono">
                {dm.name}
              </SelectItem>
            ))}
            {domains.length > 0 && <SelectSeparator />}
            <SelectItem value={ADD_DOMAIN}>Add a domain…</SelectItem>
          </SelectContent>
        </Select>
        <ArrowRight aria-hidden="true" className="mx-0.5 size-4 shrink-0 text-muted-foreground" />
        <NumberInput
          className="h-8 w-24 font-mono"
          placeholder="3000"
          aria-label="Container port"
          value={port}
          aria-invalid={(port !== null && !isPortNumber(port)) || portMissing}
          aria-describedby={portMissing ? `${id}-port` : undefined}
          onBlur={portLeft.onBlur}
          onValueChange={(v) => onChange({ ...route, containerPort: v })}
        />
        <ProxyOptions route={route} https={https} onChange={onChange} />
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="text-muted-foreground"
          title="Remove HTTP address"
          aria-label="Remove HTTP address"
          onClick={onRemove}
        >
          <Trash2 />
        </Button>
      </div>
      {domainProblem && (
        <p id={`${id}-domain`} className="mt-1.5 text-destructive text-xs">
          {domainProblem}
        </p>
      )}
      {portMissing && (
        <p id={`${id}-port`} className="mt-1.5 text-destructive text-xs">
          Enter the container port
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="mt-1.5 text-destructive text-xs">
          {error}
        </p>
      )}
      {((!error && host) || buffer || noHttp3) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
          {!error && host && (
            <p id={`${id}-url`} className="font-mono text-muted-foreground text-xs">
              {d?.scheme}://{host} → :{isPortNumber(port) ? port : '…'}
            </p>
          )}
          {buffer && <TonePill tone="muted">buffers uploads</TonePill>}
          {noHttp3 && <TonePill tone="muted">no HTTP/3</TonePill>}
        </div>
      )}
      {nonHttp && (
        <p className="mt-1.5 flex items-center gap-1.5 text-warning text-xs">
          <TriangleAlert className="size-3.5 shrink-0" />
          Port {port} is usually {nonHttp}, which is not HTTP. Map it to a host port instead
          {suggestion !== null && suggestion !== port && `, or use port ${suggestion} here`}.
        </p>
      )}
    </fieldset>
  )
}

const BUFFER_INFO = `The proxy reads each upload in full (up to ${REQUEST_BUFFER_MB} MB) before it passes it on. For apps that answer before they have read an upload, such as speed tests.`
const HTTP3_INFO =
  'Browsers may use HTTP/3. Turn it off for speed tests: browsers report uploads over it wrongly.'
const HTTP3_PLAIN = 'Only HTTPS domains offer HTTP/3.'

/**
 * The address's proxy options: a popover of switches, one row each: the label and its info button, the switch at the
 * right end. What each is for is behind its info button, and also its switch's description for screen readers.
 */
function ProxyOptions({
  route,
  https,
  onChange,
}: {
  route: DraftRoute
  /** The address is on an HTTPS domain, the only kind that offers HTTP/3. */
  https: boolean
  onChange: (r: DraftRoute) => void
}) {
  const id = useId()
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="ml-auto text-muted-foreground"
          title="Proxy options"
          aria-label="Proxy options"
        >
          <SlidersHorizontal />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-60" aria-labelledby={`${id}-title`}>
        <h4 id={`${id}-title`} className="font-medium">
          Proxy options
        </h4>
        <ProxySwitch
          id={`${id}-buffer`}
          label="Buffer uploads"
          info={BUFFER_INFO}
          checked={route.bufferRequests ?? false}
          onCheckedChange={(v) => onChange({ ...route, bufferRequests: v })}
        />
        <ProxySwitch
          id={`${id}-http3`}
          label="HTTP/3"
          info={https ? HTTP3_INFO : HTTP3_PLAIN}
          checked={https && route.http3 !== false}
          disabled={!https}
          onCheckedChange={(v) => onChange({ ...route, http3: v })}
        />
      </PopoverContent>
    </Popover>
  )
}

function ProxySwitch({
  id,
  label,
  info,
  checked,
  disabled,
  onCheckedChange,
}: {
  id: string
  label: string
  info: string
  checked: boolean
  disabled?: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <div className="flex items-center gap-1">
      <Label htmlFor={id}>{label}</Label>
      <InfoTip label={`About ${label}`} text={info} />
      <span id={`${id}-info`} className="sr-only">
        {plainTip(info)}
      </span>
      <Switch
        id={id}
        className="ml-auto"
        checked={checked}
        disabled={disabled}
        aria-describedby={`${id}-info`}
        onCheckedChange={onCheckedChange}
      />
    </div>
  )
}
