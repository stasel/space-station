import { useMutation, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  ArrowRight,
  CircleCheck,
  CircleX,
  Ellipsis,
  ExternalLink,
  Globe,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
} from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { StationMark } from '@/components/brand'
import { ConfirmDialog, LoadError, Loading } from '@/components/common'
import { PageBody, PageHeader, PageTitle, Section } from '@/components/page'
import { TonePill } from '@/components/status'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { FieldError, FieldGroup } from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { AddDomainDialog } from '@/features/add-domain-dialog'
import { type Credential, DnsKeyField, KeyDialog, ModePicker } from '@/features/dns-keys'
import { ProxyStatusCard } from '@/features/proxy-status'
import { AddressSectionLink, SpaceStationAddressSection } from '@/features/space-station-address'
import { useOnOpen } from '@/hooks/use-on-open'
import { CERT_MODES, type CertMode, certModeNeedsKey } from '@/lib/dns-keys'
import { dateTime, timeAgo } from '@/lib/format'
import { publicUrl } from '@/lib/public-url'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'

type Domain = RouterOutputs['domains']['list'][number]
type ProxyState = RouterOutputs['domains']['caddy']['state']

/**
 * The Domains page. With no domain it offers one thing, "Add domain" (the dialog takes a DNS key too); the header's
 * button joins once there is a domain, and the DNS API keys section once there is a key. A list that does not load
 * says why, with a Retry, rather than look empty. Space station's own address has its section here, under the
 * domains (/domains#space-station-address); it shows with no domain too, saying what it needs, since this is where
 * people find it. Routes lists every hostname the proxy serves, Space station's own first.
 */
export function DomainsPage() {
  const domains = useQuery(trpc.domains.list.queryOptions())
  const creds = useQuery(trpc.domains.credentials.queryOptions())
  // the same query as the proxy card's, so one request; certificates are only requested while the proxy runs
  const caddy = useQuery(trpc.domains.caddy.queryOptions())
  // Space station's own address (its section, and its row in Routes)
  const settings = useQuery(trpc.settings.get.queryOptions())
  const [addDomain, setAddDomain] = useState(false)
  const [addKey, setAddKey] = useState(false)
  const routes = (domains.data ?? []).flatMap((d) => d.routes.map((r) => ({ ...r, scheme: d.scheme })))
  const panel = domains.data?.find((d) => d.panel)
  const hasDomains = !!domains.data?.length
  return (
    <>
      <PageHeader
        crumbs={[{ label: 'Domains' }]}
        actions={
          // with no domain, the empty state's button is the one way in
          hasDomains && (
            <Button size="sm" onClick={() => setAddDomain(true)}>
              <Plus />
              Add domain
            </Button>
          )
        }
      />
      <PageBody>
        <PageTitle
          title="Domains"
          description="Your public domains, served on your LAN by Space station's proxy. Point a wildcard record (*.example.com) at the server on your LAN DNS; certificates come from Let's Encrypt through your DNS provider's API."
        />
        {domains.isPending || creds.isPending ? (
          <Loading />
        ) : (
          <>
            <Section title="Domains">
              {!domains.data ? (
                // failed before it ever loaded (a failed refetch keeps what is on screen): not "No domains yet"
                <LoadError
                  error={domains.error}
                  retrying={domains.isFetching}
                  onRetry={() => void domains.refetch()}
                />
              ) : !hasDomains ? (
                <Empty className="border border-dashed">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Globe />
                    </EmptyMedia>
                    <EmptyTitle>No domains yet</EmptyTitle>
                    <EmptyDescription>
                      Add a domain, then give services subdomains on their Networking tab.
                      {creds.data?.length === 0 &&
                        " For Let's Encrypt certificates, the dialog also asks for your DNS provider's API key (DigitalOcean or Cloudflare)."}
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button onClick={() => setAddDomain(true)}>
                      <Plus />
                      Add domain
                    </Button>
                  </EmptyContent>
                </Empty>
              ) : (
                <div className="space-y-3">
                  <ProxyStatusCard hasInternalCa={!!domains.data?.some((d) => d.certMode === 'internal')} />
                  {domains.data?.map((d) => (
                    <DomainCard key={d.id} d={d} proxy={caddy.data?.state} />
                  ))}
                </div>
              )}
            </Section>

            {/* the domains it can use are listed above it; with none, it says what it needs */}
            {settings.data && domains.data && (
              <SpaceStationAddressSection
                current={settings.data.panelRoute}
                port={settings.data.panelPort}
                lanIp={settings.data.serverLanIp}
              />
            )}

            {(routes.length > 0 || panel?.panel) && (
              <Section
                title="Routes"
                description="Every hostname the proxy serves, and where it sends the traffic."
              >
                <Card className="py-0">
                  <ul className="divide-y">
                    {/* the proxy routes Space station's own hostname first: it wins over a service's */}
                    {panel?.panel && (
                      <li className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-sm">
                        <a
                          href={publicUrl(panel.scheme, panel.panel, caddy.data)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-mono hover:underline"
                        >
                          {panel.panel}
                          <ExternalLink className="size-3 text-muted-foreground" />
                        </a>
                        <ArrowRight className="size-3.5 text-muted-foreground" />
                        <AddressSectionLink className="inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground">
                          <StationMark className="size-3.5 text-primary" />
                          Space station
                        </AddressSectionLink>
                        {panel.scheme === 'http' && <TonePill tone="warning">plain HTTP</TonePill>}
                      </li>
                    )}
                    {routes.map((r) => (
                      <li
                        key={`${r.hostname}-${r.serviceId}-${r.containerPort}`}
                        className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-sm"
                      >
                        <a
                          href={publicUrl(r.scheme, r.hostname, caddy.data)}
                          target="_blank"
                          rel="noreferrer"
                          className={cn(
                            'inline-flex items-center gap-1 font-mono hover:underline',
                            r.removing && 'line-through opacity-60',
                          )}
                        >
                          {r.hostname}
                          <ExternalLink className="size-3 text-muted-foreground" />
                        </a>
                        <ArrowRight className="size-3.5 text-muted-foreground" />
                        <Link
                          to="/projects/$projectSlug"
                          params={{ projectSlug: r.projectSlug }}
                          search={{ service: r.serviceSlug, tab: 'networking' }}
                          className="font-mono text-muted-foreground hover:text-foreground"
                        >
                          {r.projectSlug}/{r.serviceSlug}:{r.containerPort}
                        </Link>
                        {r.staged && <TonePill tone="staged">staged</TonePill>}
                        {r.removing && r.applied && <TonePill tone="danger">removal staged</TonePill>}
                        {/* still served by the running deployment; the applied settings dropped it */}
                        {r.removing && !r.applied && (
                          <TonePill tone="warning">live until the next deploy</TonePill>
                        )}
                        {/* applied, but its deploy failed or still runs */}
                        {!r.live && !r.staged && !r.removing && (
                          <TonePill tone="warning">not live yet</TonePill>
                        )}
                      </li>
                    ))}
                  </ul>
                </Card>
              </Section>
            )}

            {/* the first key comes with a domain: the domain dialogs' "New DNS key…". A list that failed to load
                may hold keys, so it says why. */}
            {(!creds.data || creds.data.length > 0) && (
              <Section
                title="DNS API keys"
                description="Used to prove you own a domain (ACME DNS-01) by writing a short-lived TXT record. Stored encrypted."
                actions={
                  creds.data && (
                    <Button size="sm" variant="outline" onClick={() => setAddKey(true)}>
                      <KeyRound />
                      Add key
                    </Button>
                  )
                }
              >
                {creds.data ? (
                  <div className="grid gap-3 md:grid-cols-2">
                    {creds.data.map((c) => (
                      <CredentialCard key={c.id} c={c} />
                    ))}
                  </div>
                ) : (
                  <LoadError
                    error={creds.error}
                    retrying={creds.isFetching}
                    onRetry={() => void creds.refetch()}
                  />
                )}
              </Section>
            )}
          </>
        )}
      </PageBody>
      <AddDomainDialog open={addDomain} onOpenChange={setAddDomain} />
      <KeyDialog open={addKey} onOpenChange={setAddKey} />
    </>
  )
}

function DomainCard({ d, proxy }: { d: Domain; proxy: ProxyState | undefined }) {
  const [editing, setEditing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const check = useMutation(
    trpc.domains.checkDns.mutationOptions({
      onSuccess: (r) => (r.ok ? toast.success(r.message) : toast.error(r.message)),
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const del = useMutation(
    trpc.domains.delete.mutationOptions({
      onSuccess: () => {
        toast.success(`${d.name} removed`)
        setDeleting(false)
      },
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const mode = CERT_MODES.find((m) => m.value === d.certMode)
  return (
    <Card className="gap-0 py-0">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <span className="flex size-8 items-center justify-center rounded-lg bg-primary/12 text-primary">
          {d.certMode === 'http' ? <Globe className="size-4" /> : <Lock className="size-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-medium font-mono">{d.name}</div>
          <div className="text-muted-foreground text-xs">
            {mode?.label}
            {d.credentialLabel && ` · key ${d.credentialLabel}`} · {d.routes.length} route
            {d.routes.length === 1 ? '' : 's'}
            {d.panel && ` · Space station at ${d.panel}`}
          </div>
        </div>
        <CertBadge d={d} proxy={proxy} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon-sm" variant="ghost" aria-label={`Actions for ${d.name}`}>
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-max min-w-40">
            <DropdownMenuItem onSelect={() => check.mutate({ id: d.id })}>
              <RefreshCw />
              Check DNS
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setEditing(true)}>
              <ShieldCheck />
              Certificate settings
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
              <Trash2 />
              Remove domain
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t px-4 py-2.5 text-xs">
        {d.dnsCheckOk === null ? (
          <span className="text-muted-foreground">DNS not checked yet</span>
        ) : d.dnsCheckOk ? (
          <span className="inline-flex items-center gap-1.5 text-success">
            <CircleCheck className="size-3.5" />
            {d.dnsCheckMessage}
          </span>
        ) : (
          <span className="inline-flex items-start gap-1.5 text-warning">
            <CircleX className="mt-px size-3.5 shrink-0" />
            {d.dnsCheckMessage}
          </span>
        )}
        <span className="text-muted-foreground">{d.dnsCheckAt && `· ${timeAgo(d.dnsCheckAt)}`}</span>
        <Button
          size="xs"
          variant="ghost"
          className="ml-auto"
          disabled={check.isPending}
          onClick={() => check.mutate({ id: d.id })}
        >
          {check.isPending ? <Spinner /> : <RefreshCw />}
          Check
        </Button>
      </div>
      {d.certError && (
        <div className="border-t px-4 py-2.5 text-destructive text-xs">
          {/* still valid: the reason, before it runs out (an expired DNS token: rotate it under DNS API keys) */}
          {d.certStatus === 'issued' &&
            `Renewing the certificate fails${d.certExpiresAt ? `; it works until ${new Date(d.certExpiresAt).toLocaleDateString()}` : ''}. `}
          {d.certError}
        </div>
      )}
      <EditDomainDialog d={d} open={editing} onOpenChange={setEditing} />
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Remove ${d.name}?`}
        description="The proxy stops serving it. Its certificate stays in the proxy's storage until it expires."
        confirmLabel="Remove domain"
        pending={del.isPending}
        onConfirm={() => del.mutate({ id: d.id })}
      />
    </Card>
  )
}

/**
 * Caddy renews a Let's Encrypt certificate (90 days) with about 30 days left: one with fewer than this left has
 * missed its renewal for well over a week. Not for the internal CA, whose certificates last hours.
 */
const RENEWAL_LATE_MS = 20 * 86_400_000

function CertBadge({ d, proxy }: { d: Domain; proxy: ProxyState | undefined }) {
  if (d.certMode === 'http') return <TonePill tone="muted">no TLS</TonePill>
  if (d.certStatus === 'issued') {
    const until = d.certExpiresAt ? new Date(d.certExpiresAt).toLocaleDateString() : null
    const late = d.certMode === 'dns01' && !!d.certExpiresAt && d.certExpiresAt - Date.now() < RENEWAL_LATE_MS
    // still valid, but nobody gets an email about it: Let's Encrypt sends none, so the warning is here
    if (d.certError || late)
      return (
        <TonePill tone="warning">
          <TriangleAlert className="size-3" />
          {d.certError ? 'renewal failing' : 'not renewed'}
          {until && `, expires ${until}`}
        </TonePill>
      )
    return <TonePill tone="success">{until ? `certificate until ${until}` : 'certificate issued'}</TonePill>
  }
  if (d.certStatus === 'error') return <TonePill tone="danger">certificate failed</TonePill>
  // nothing requests a certificate while the proxy is not running or getting there; the proxy card says why
  if (proxy !== 'running' && proxy !== 'preparing' && proxy !== 'starting')
    return <TonePill tone="warning">waiting for proxy</TonePill>
  return (
    <TonePill tone="warning">
      <Spinner className="size-3" />
      getting certificate
    </TonePill>
  )
}

function EditDomainDialog({
  d,
  open,
  onOpenChange,
}: {
  d: Domain
  open: boolean
  onOpenChange: (o: boolean) => void
}) {
  const [mode, setMode] = useState<CertMode>(d.certMode)
  // empty: the key field picks the first key
  const [credentialId, setCredentialId] = useState(d.credentialId ?? '')
  const [addingKey, setAddingKey] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const needsKey = certModeNeedsKey(mode)
  // the direct address, for when the panel's hostname does not load
  const settings = useQuery({ ...trpc.settings.get.queryOptions(), enabled: open && !!d.panel })
  // the proxy's ports: the panel's new address has the one for its new scheme, when it is not 443 or 80
  const caddy = useQuery(trpc.domains.caddy.queryOptions())
  const update = useMutation(
    trpc.domains.update.mutationOptions({
      onSuccess: () => {
        toast.success('Saved; the proxy reloads')
        onOpenChange(false)
      },
    }),
  )
  useOnOpen(open, () => {
    setMode(d.certMode)
    setCredentialId(d.credentialId ?? '')
    setAddingKey(false)
    setConfirm(false)
    update.reset()
  })
  // Space station's own address needs HTTPS: the server refuses to switch its domain to Plain HTTP (one saved on
  // plain HTTP before that rule may stay there), so the option says why up front.
  const keepsHttps = !!d.panel && d.certMode !== 'http'
  // This tab uses the panel's own hostname on this domain. From Plain HTTP (an address saved before the rule above),
  // the panel's address changes scheme (:80 of a TLS domain only redirects); the internal CA's certificate is one
  // this browser does not trust yet. Either way the tab's requests fail once the proxy reloads.
  const viaPanel = !!d.panel && window.location.hostname === d.panel
  const scheme = mode === 'http' ? 'http' : 'https'
  const schemeChanges = (mode === 'http') !== (d.certMode === 'http')
  const toInternal = mode === 'internal' && d.certMode !== 'internal'
  const panelUrl = d.panel ? publicUrl(scheme, d.panel, caddy.data) : ''
  const direct = `http://${settings.data?.serverLanIp || '<server-ip>'}:${settings.data?.panelPort ?? '<port>'}`
  const save = () => {
    // decided now: once the proxy reloads, this tab may not reach the panel any more
    const moveTab = viaPanel && schemeChanges ? `${panelUrl}${window.location.pathname}` : null
    update.mutate(
      { id: d.id, certMode: mode, credentialId: needsKey ? credentialId : null },
      {
        // the edit dialog under it shows why
        onError: () => setConfirm(false),
        onSuccess: () => {
          setConfirm(false)
          if (!moveTab) return
          toast.info(`Space station moves to ${panelUrl}`, { description: 'Opening it in this tab…' })
          // the proxy takes its new config in the background: give it a moment
          window.setTimeout(() => window.location.assign(moveTab), 2000)
        },
      },
    )
  }
  const localCa =
    "The browser warns about the local CA's certificate until you install its root certificate (Root certificate on the proxy card)."
  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Certificates for {d.name}</DialogTitle>
            <DialogDescription>Changing this makes the proxy get a new certificate.</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <ModePicker
              value={mode}
              onChange={setMode}
              disabled={
                keepsHttps
                  ? {
                      http: `Space station's own address, ${d.panel}, is on this domain and needs HTTPS. To use Plain HTTP, move it to another domain or remove it under Space station address first.`,
                    }
                  : undefined
              }
            />
            {/* hidden, not unmounted, for a mode that needs no key: the key form keeps what was typed */}
            <DnsKeyField
              value={credentialId}
              onChange={setCredentialId}
              adding={addingKey}
              onAddingChange={setAddingKey}
              hidden={!needsKey}
            />
            {update.error && <FieldError>{errorMessage(update.error)}</FieldError>}
          </FieldGroup>
          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              disabled={update.isPending || (needsKey && (!credentialId || addingKey))}
              // Plain HTTP here only while the address moved here meanwhile: the server refuses it, and says why
              onClick={() =>
                viaPanel && mode !== 'http' && (schemeChanges || toInternal) ? setConfirm(true) : save()
              }
            >
              {update.isPending && <Spinner />}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={
          schemeChanges ? `Move Space station to ${panelUrl}?` : 'Serve Space station with the local CA?'
        }
        description={
          <>
            <p>
              This tab uses <span className="font-mono">{d.panel}</span>, Space station's own address.{' '}
              {/* never to Plain HTTP: the option is off while the address is on this domain */}
              {schemeChanges
                ? `Once the proxy reloads, Space station answers there over HTTPS only, and this tab moves to it. ${mode === 'internal' ? localCa : 'It may not load until the new certificate is issued, a minute or so.'}`
                : `Once the proxy reloads, this tab's requests fail until the browser accepts the new certificate. ${localCa}`}
            </p>
            <p>
              If it does not load, Space station is still on <span className="font-mono">{direct}</span>.
            </p>
          </>
        }
        confirmLabel="Save"
        destructive={false}
        pending={update.isPending}
        onConfirm={save}
      />
    </>
  )
}

function CredentialCard({ c }: { c: Credential }) {
  const [editing, setEditing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const test = useMutation(
    trpc.domains.testCredential.mutationOptions({
      onSuccess: (r) => (r.ok ? toast.success(r.message) : toast.error(r.message)),
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const del = useMutation(
    trpc.domains.deleteCredential.mutationOptions({
      onSuccess: () => setDeleting(false),
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  return (
    <Card className="gap-2 p-4">
      <div className="flex items-start gap-3">
        <span className="flex size-8 items-center justify-center rounded-lg bg-muted">
          <KeyRound className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-medium">{c.label}</div>
          <div className="text-muted-foreground text-xs">
            {c.providerName} · added {dateTime(c.createdAt)}
          </div>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon-sm" variant="ghost" aria-label={`Actions for ${c.label}`}>
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-max min-w-40">
            <DropdownMenuItem onSelect={() => test.mutate({ id: c.id })}>
              <RefreshCw />
              Test
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setEditing(true)}>
              <KeyRound />
              Rename or rotate
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabled={c.domains.length > 0}
              onSelect={() => setDeleting(true)}
            >
              <Trash2 />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className={cn('text-xs', c.lastTestOk === false ? 'text-destructive' : 'text-muted-foreground')}>
        {c.lastTestOk === null
          ? 'Not tested'
          : `${c.lastTestOk ? '✓' : '✗'} ${c.lastTestMessage} · ${timeAgo(c.lastTestAt)}`}
      </div>
      {c.domains.length > 0 && (
        <div className="font-mono text-muted-foreground text-xs">{c.domains.join(', ')}</div>
      )}
      <KeyDialog open={editing} onOpenChange={setEditing} existing={c} />
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete key ${c.label}?`}
        description="The token is removed from Space station. Revoke it at the provider too if you no longer need it."
        confirmLabel="Delete key"
        pending={del.isPending}
        onConfirm={() => del.mutate({ id: c.id })}
      />
    </Card>
  )
}
