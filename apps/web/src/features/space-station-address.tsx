/**
 * Space station's own address through the proxy (the `panelRoute` setting, `domains.setPanelRoute`), such as
 * station.example.com. Its section is on the Domains page, under the id in `ADDRESS_SECTION_ID`; Settings and the
 * Networks page show the address in one line with a link there (`AddressSummary`, `AddressPointer`), and so do the
 * Domains page's Routes and the command palette. Following one scrolls to the section and focuses its heading
 * (`showAddressSection`). Only HTTPS domains can carry it (the server refuses the others); an address saved on plain
 * HTTP before that rule keeps working, with a warning to move it.
 */
import { APEX, hostnameFor, LABEL_RE, subdomainProblem } from '@space-station/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Link, useLocation } from '@tanstack/react-router'
import { ArrowRight, TriangleAlert } from 'lucide-react'
import { Fragment, type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { StationMark } from '@/components/brand'
import { ConfirmDialog } from '@/components/common'
import { Section, sectionTitleId } from '@/components/page'
import { TonePill } from '@/components/status'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { AddDomainDialog } from '@/features/add-domain-dialog'
import { publicUrl } from '@/lib/public-url'
import { ADDRESS_SECTION_ID, addressDomains, pickAddressDomain } from '@/lib/space-station-address'
import { errorMessage, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'

type Route = { domainId: string; subdomain: string }

/**
 * Scrolls the section into view and moves the focus to its heading, as following a link to an anchor does: the next
 * Tab goes on from there, and a screen reader says where it landed.
 */
export function showAddressSection(): void {
  document.getElementById(ADDRESS_SECTION_ID)?.scrollIntoView({ block: 'start' })
  document.getElementById(sectionTitleId(ADDRESS_SECTION_ID))?.focus({ preventScroll: true })
}

/**
 * Whether this tab is at the section's URL already. The router ignores a link to the URL it is at (no new history
 * entry, so the section is not scrolled to again), so a link or the command palette shows the section itself then.
 */
export function atAddressSection(): boolean {
  return window.location.pathname === '/domains' && window.location.hash === `#${ADDRESS_SECTION_ID}`
}

/**
 * The navigations (the router's history keys) the section was shown for. Module state, so it outlives the Domains
 * page: Back or Forward to one of them leaves the page as the router restores it, the scroll it had and the focus
 * where it is, rather than move the focus to the section again. A reload starts afresh.
 */
const shownFor = new Set<string>()

/**
 * Shows the section when the URL's hash names it, once what is above it on the page has loaded. The router scrolls
 * to a hash only as the page renders, when the Domains page may still show its spinner (a fresh load, a first visit),
 * and the proxy card above appears only with the proxy's status. Once per navigation: a refetch, the user's own
 * scrolling since, and a return to it by Back or Forward are left alone.
 */
function useShowOnArrival(ready: boolean) {
  const location = useLocation()
  const navigation = location.state.__TSR_key ?? location.href
  useEffect(() => {
    if (!ready || location.hash !== ADDRESS_SECTION_ID || shownFor.has(navigation)) return
    shownFor.add(navigation)
    showAddressSection()
  }, [ready, location.hash, navigation])
}

/** A link to the section. At the section's URL already, it shows the section all the same. */
export function AddressSectionLink({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <Link
      to="/domains"
      hash={ADDRESS_SECTION_ID}
      className={className}
      onClick={(e) => {
        // a click that opens a new tab or window is the browser's
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !atAddressSection()) return
        e.preventDefault()
        showAddressSection()
      }}
    >
      {children}
    </Link>
  )
}

/**
 * A button while its action runs or has nothing to do: `aria-disabled` and no click, not `disabled`, which makes the
 * browser drop the focus of the button just pressed (Use stays focused once its address is set, and the next Tab goes
 * on from there rather than from the top of the page).
 */
function busy(inert: boolean, onClick: () => void, className?: string) {
  return {
    'aria-disabled': inert || undefined,
    className: cn(className, inert && 'opacity-50'),
    onClick: () => !inert && onClick(),
  }
}

/** The Domains page's Space station address section. */
export function SpaceStationAddressSection({
  current,
  port,
  lanIp,
}: {
  current: Route | null
  port: number
  lanIp: string
}) {
  const domains = useQuery(trpc.domains.list.queryOptions())
  // the proxy's ports, for its addresses when they are not 443 and 80
  const caddy = useQuery(trpc.domains.caddy.queryOptions())
  useShowOnArrival(!domains.isPending && !caddy.isPending)
  const id = useId()
  const [sub, setSub] = useState(current?.subdomain ?? 'station')
  // the subdomain field says it is empty only once it was left
  const [touched, setTouched] = useState(false)
  // the domain picked in the select, and one just added from this section (chosen once the list has it)
  const [picked, setPicked] = useState<string | null>(null)
  const [added, setAdded] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const useButton = useRef<HTMLButtonElement>(null)
  // a domain was just added from this section's "Add a domain", which goes once the list has it: the focus moves on
  const focusAdded = useRef(false)
  const [confirm, setConfirm] = useState<'use' | 'remove' | null>(null)
  const set = useMutation(
    trpc.domains.setPanelRoute.mutationOptions({ onError: (e) => toast.error(errorMessage(e)) }),
  )
  const all = domains.data ?? []
  const https = addressDomains(all)
  const plain = all.filter((d) => d.scheme === 'http')
  const domainId = pickAddressDomain(
    https.map((d) => d.id),
    [added, picked, current?.domainId],
  )
  const domain = https.find((d) => d.id === domainId)
  const currentDomain = all.find((d) => d.id === current?.domainId)
  const subOk = sub === APEX || LABEL_RE.test(sub)
  const subProblem = subdomainProblem(sub, touched)
  // the route itself, not its hostname: lan.example.com as @ of lan.example.com or as lan of example.com is the same
  // name on another certificate. An address on plain HTTP is never unchanged, since the select lists HTTPS only.
  const unchanged = !!current && domainId === current.domainId && sub === current.subdomain
  const currentHost = current && currentDomain ? hostnameFor(current.subdomain, currentDomain.name) : null
  const currentUrl = currentHost && currentDomain && publicUrl(currentDomain.scheme, currentHost, caddy.data)
  // saved before only HTTPS domains were allowed: it keeps working, but should move
  const onHttp = currentDomain?.scheme === 'http'
  const nextHost = domain && subOk ? hostnameFor(sub, domain.name) : null
  // The panel and the proxy stop answering on the old hostname at once, so a tab that uses it is cut off.
  const viaPanelHost = currentHost !== null && window.location.hostname === currentHost
  const direct = `http://${lanIp || '<server-ip>'}:${port}`

  // The "Add a domain" link that opened the dialog goes with the sentence it is in once the list has the new domain,
  // and the focus with it: on to Use, the next step. The dialog does it itself if it is still closing by then.
  useEffect(() => {
    if (!added || domainId !== added || !focusAdded.current) return
    focusAdded.current = false
    const active = document.activeElement
    if (!active || active === document.body) useButton.current?.focus()
  }, [added, domainId])
  const afterAdd = useCallback(() => useButton.current, [])

  // Remove goes with the address it removes, and the focus with it: on to Use (or the heading, with no HTTPS domain
  // to choose), so the next Tab goes on from the section rather than from the top of the page.
  const removing = useRef(false)
  useEffect(() => {
    if (current || !removing.current) return
    removing.current = false
    const active = document.activeElement
    if (active && active !== document.body) return
    ;(useButton.current ?? document.getElementById(sectionTitleId(ADDRESS_SECTION_ID)))?.focus()
  }, [current])

  const apply = (route: Route | null) => {
    // decided now: once the route changes, the settings refetch (if it still gets through) says otherwise
    const moveTab = viaPanelHost
    // before the answer: the settings refetch that drops the Remove button may come first
    removing.current = route === null
    set.mutate(
      { route },
      {
        onSuccess: (r) => {
          setConfirm(null)
          if (!r.hostname) {
            toast.success('Space station address removed', {
              description: moveTab ? `Space station is on ${direct}.` : undefined,
            })
            return
          }
          if (moveTab && r.hostname !== window.location.hostname) {
            toast.success(`Space station answers on ${r.hostname}`, {
              description: 'Opening it in this tab…',
            })
            // the proxy takes its new config in the background: give it a moment. The same page, on the new host.
            const page = window.location.pathname
            const to = `${publicUrl('https', r.hostname, caddy.data)}${page}`
            window.setTimeout(() => window.location.assign(to), 2000)
            return
          }
          toast.success(`Space station answers on ${r.hostname}`)
        },
      },
    )
  }
  const onUse = () =>
    viaPanelHost && nextHost !== currentHost ? setConfirm('use') : apply({ domainId, subdomain: sub })
  const onRemove = () => (viaPanelHost ? setConfirm('remove') : apply(null))

  const fallback = (
    <p>
      If it does not load, Space station is still on <span className="font-mono">{direct}</span>. When
      SPACE_STATION_BIND_IP keeps that port to the server itself, use an SSH tunnel:{' '}
      <span className="font-mono">
        ssh -L {port}:127.0.0.1:{port} {'<server>'}
      </span>
      , then <span className="font-mono">http://localhost:{port}</span>.
    </p>
  )
  // Why the address chosen may not load at once: shown under the choice, before Use, and again in the confirmation
  // when this tab has to move there.
  const notReady: string[] = []
  if (domain && nextHost && !unchanged) {
    if (domain.certStatus !== 'issued')
      notReady.push(
        `The certificate for ${domain.name} is not issued yet${domain.certError ? ` (${domain.certError})` : ''}, so the new address may not load.`,
      )
    // the bare domain is not covered by *.domain: the proxy requests its own certificate once a route uses it
    if (
      nextHost === domain.name &&
      currentHost !== domain.name &&
      !domain.routes.some((r) => r.hostname === domain.name && r.live)
    )
      notReady.push(
        `${domain.name} needs a certificate of its own, separate from *.${domain.name}. The proxy requests it once the address is set, so it may not load for a minute or so. Your LAN DNS must also answer for ${domain.name} itself, not only for its subdomains.`,
      )
    if (domain.dnsCheckOk === false)
      notReady.push(`The last DNS check of ${domain.name} failed: ${domain.dnsCheckMessage ?? 'no answer'}`)
  }
  // the address set now, on a domain whose certificate is not there (yet): say why it may not load
  const currentNotReady =
    currentDomain && !onHttp && currentDomain.certStatus !== 'issued'
      ? `The certificate for ${currentDomain.name} is not issued yet${currentDomain.certError ? ` (${currentDomain.certError})` : ''}: the address loads once it is.`
      : null

  return (
    <Section
      id={ADDRESS_SECTION_ID}
      title="Space station address"
      description="Space station's own name through the proxy, with HTTPS, e.g. station.example.com: choose the subdomain and the domain. Until then it is reachable on its port only."
    >
      <Card>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">Now:</span>
            {currentUrl ? (
              <a className="font-mono text-primary hover:underline" href={currentUrl}>
                {currentUrl}
              </a>
            ) : (
              <span className="font-mono">
                http://{'<server-ip>'}:{port}
              </span>
            )}
            {onHttp && <TonePill tone="warning">plain HTTP</TonePill>}
            {current && (
              <Button
                size="sm"
                variant="ghost"
                // until the domains are known, it cannot tell whether this tab uses the hostname
                disabled={!domains.data}
                {...busy(set.isPending, onRemove, 'ml-auto')}
              >
                Remove
              </Button>
            )}
          </div>
          {currentNotReady && <p className="text-warning text-xs">{currentNotReady}</p>}
          {onHttp && currentDomain && (
            <Alert variant="warning">
              <TriangleAlert />
              <AlertTitle>Space station's address is on plain HTTP</AlertTitle>
              <AlertDescription>
                {currentDomain.name} has no TLS, so Space station's password and session cookie cross the
                network in the clear. Move the address to a domain with HTTPS
                {https.length > 0 ? ' below' : ''}, or switch {currentDomain.name} to Let's Encrypt or the
                local CA in its certificate settings.
              </AlertDescription>
            </Alert>
          )}
          {https.length > 0 ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  className="h-8 w-36 font-mono"
                  aria-label="Space station subdomain"
                  value={sub}
                  aria-invalid={subProblem !== null}
                  aria-describedby={`${id}-sub`}
                  onBlur={() => setTouched(true)}
                  onChange={(e) => setSub(e.target.value.trim().toLowerCase())}
                />
                <span className="text-muted-foreground">.</span>
                <Select
                  value={domainId}
                  onValueChange={(next) => {
                    setPicked(next)
                    setAdded(null)
                  }}
                >
                  <SelectTrigger size="sm" className="min-w-44 font-mono" aria-label="Space station domain">
                    <SelectValue placeholder="domain" />
                  </SelectTrigger>
                  <SelectContent>
                    {https.map((d) => (
                      <SelectItem key={d.id} value={d.id} className="font-mono">
                        {d.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  ref={useButton}
                  size="sm"
                  disabled={!domain || !subOk}
                  {...busy(set.isPending || unchanged, onUse)}
                >
                  {set.isPending && <Spinner />}
                  Use {domain ? hostnameFor(sub || '…', domain.name) : ''}
                </Button>
              </div>
              {/* close under the row they are about */}
              <div className="-mt-2 space-y-1.5 text-xs">
                <p id={`${id}-sub`} className={subProblem ? 'text-destructive' : 'text-muted-foreground'}>
                  {subProblem ??
                    `A subdomain such as station, or @ for ${domain?.name ?? 'the domain'} itself.`}
                </p>
                {notReady.map((n) => (
                  <p key={n} className="flex items-start gap-1.5 text-warning">
                    <TriangleAlert className="mt-px size-3.5 shrink-0" />
                    {n}
                  </p>
                ))}
                {plain.length > 0 && (
                  <p className="text-muted-foreground">
                    Not listed: <Names domains={plain} />, on plain HTTP, where Space station's password and
                    session would cross the network in the clear.
                  </p>
                )}
              </div>
            </>
          ) : (
            domains.data && (
              <p className="text-muted-foreground text-sm">
                {plain.length === 0 ? (
                  'It needs a domain with HTTPS. '
                ) : (
                  <>
                    It needs a domain with HTTPS, and <Names domains={plain} />{' '}
                    {plain.length === 1 ? 'is' : 'are'} plain HTTP.{' '}
                  </>
                )}
                <Button
                  variant="link"
                  className="h-auto p-0"
                  onClick={() => {
                    focusAdded.current = false
                    setAdding(true)
                  }}
                >
                  Add a domain
                </Button>{' '}
                with Let's Encrypt or the local CA, then choose it here.
              </p>
            )
          )}
          {!lanIp && (https.length > 0 || current) && (
            <p className="flex items-start gap-1.5 text-warning text-xs">
              <TriangleAlert className="mt-px size-3.5 shrink-0" />
              No server LAN IP is set in Settings, so the proxy, and Space station's address with it, answers
              on every interface of the server, past ufw.
            </p>
          )}
          <p className="text-muted-foreground text-xs">
            Browsers share cookies between ports of one address, so on http://ip:{port} other services on the
            same IP could read Space station's session. Space station's own HTTPS hostname keeps its session
            cookie to itself.
          </p>
        </CardContent>
      </Card>
      <AddDomainDialog
        open={adding}
        onOpenChange={setAdding}
        onAdded={(newId) => {
          setAdded(newId)
          setPicked(null)
          focusAdded.current = true
        }}
        // a plain HTTP domain added here would not be one it can choose
        disabledModes={{
          http: "Space station's address needs HTTPS. Add a plain HTTP domain for services with the page's own Add domain.",
        }}
        returnFocusTo={afterAdd}
      />
      <ConfirmDialog
        open={confirm === 'use'}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={`Move Space station to ${nextHost ?? 'the new hostname'}?`}
        description={
          <>
            <p>
              This tab uses <span className="font-mono">{currentHost}</span>. Once you confirm, Space station
              stops answering there, and this tab moves to{' '}
              <span className="font-mono">{nextHost && publicUrl('https', nextHost, caddy.data)}</span>, where
              you sign in again.
            </p>
            {notReady.map((n) => (
              <p key={n} className="text-warning">
                {n}
              </p>
            ))}
            {fallback}
          </>
        }
        confirmLabel="Move"
        destructive={false}
        pending={set.isPending}
        onConfirm={() => apply({ domainId, subdomain: sub })}
      />
      <ConfirmDialog
        open={confirm === 'remove'}
        onOpenChange={(open) => !open && setConfirm(null)}
        title="Remove Space station's address?"
        description={
          <>
            <p>
              This tab uses <span className="font-mono">{currentHost}</span>, which stops working once you
              confirm: the proxy drops it and Space station refuses it.
            </p>
            {fallback}
          </>
        }
        confirmLabel="Remove"
        pending={set.isPending}
        onConfirm={() => apply(null)}
      />
    </Section>
  )
}

/** Domain names in a sentence, as the page shows them elsewhere. */
function Names({ domains }: { domains: readonly { id: string; name: string }[] }) {
  return domains.map((d, i) => (
    <Fragment key={d.id}>
      {i > 0 && ', '}
      <span className="font-mono">{d.name}</span>
    </Fragment>
  ))
}

/**
 * Space station's address now, in one line, with a link to its section on the Domains page: for the places people
 * look for it (Settings, the Networks page). The address comes from the domains list, which marks the domain that
 * carries it.
 */
export function AddressSummary({ className }: { className?: string }) {
  const domains = useQuery(trpc.domains.list.queryOptions())
  const carrier = domains.data?.find((d) => d.panel)
  // the proxy's ports, for the address when they are not 443 and 80
  const caddy = useQuery({ ...trpc.domains.caddy.queryOptions(), enabled: !!carrier })
  return (
    <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-1 text-sm', className)}>
      {carrier?.panel ? (
        <>
          <a
            className="font-mono text-primary hover:underline"
            href={publicUrl(carrier.scheme, carrier.panel, caddy.data)}
          >
            {publicUrl(carrier.scheme, carrier.panel, caddy.data)}
          </a>
          {carrier.scheme === 'http' && <TonePill tone="warning">plain HTTP</TonePill>}
        </>
      ) : domains.data ? (
        <span className="text-muted-foreground">Not set: reachable on its port only</span>
      ) : domains.isPending ? (
        <Spinner className="text-muted-foreground" />
      ) : (
        <span className="text-muted-foreground">{errorMessage(domains.error)}</span>
      )}
      <AddressSectionLink className="ml-auto inline-flex items-center gap-1 text-primary hover:underline">
        Set it on the Domains page
        <ArrowRight className="size-3.5" />
      </AddressSectionLink>
    </div>
  )
}

/**
 * The Networks page's pointer to Space station's own address: Space station's name is a question people ask there,
 * and it is set on the Domains page. Small and plain, so it does not read as a network.
 */
export function AddressPointer() {
  const title = useId()
  return (
    <aside
      aria-labelledby={title}
      // no border: the networks below are the boxes on this page
      className="mb-6 flex items-start gap-3 rounded-lg bg-muted/50 px-4 py-3"
    >
      <StationMark className="mt-0.5 text-primary" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <h2 id={title} className="font-medium text-sm">
          Space station's own address
        </h2>
        <AddressSummary />
      </div>
    </aside>
  )
}
