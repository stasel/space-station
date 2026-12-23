import { publicUrl } from '@space-station/shared'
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
import { useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { StationMark } from '@/components/brand'
import { ConfirmDialog, EmptyHint, LoadError, Loading } from '@/components/common'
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
import { FieldError, FieldGroup } from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { AddDomainDialog } from '@/features/add-domain-dialog'
import { type Credential, DnsKeyField, KeyDialog, ModePicker } from '@/features/dns-keys'
import { LanHostsSection, lanHostsOf, lanTargetUrl } from '@/features/lan-hosts'
import { ProxyStatusCard } from '@/features/proxy-status'
import { AddressSectionLink, SpaceStationAddressSection } from '@/features/space-station-address'
import { useForgetOnEdit } from '@/hooks/use-forget-on-edit'
import { useMenuActions } from '@/hooks/use-menu-actions'
import { useOnOpen } from '@/hooks/use-on-open'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { type CertMode, certModeNeedsKey } from '@/lib/dns-keys'
import { dateTime, timeAgo } from '@/lib/format'
import { toastError } from '@/lib/toast-error'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'

type Domain = RouterOutputs['domains']['list'][number]
type ProxyState = RouterOutputs['domains']['caddy']['state']

/**
 * The Domains page. With no domain it offers one thing, "Add domain" (the dialog takes a DNS key too); the header's
 * button joins once there is a domain, and the DNS API keys section once there is a key. A list that does not load
 * says why, with a Retry, rather than look empty. Space station's own address has its section here, under the
 * domains (/domains#space-station-address); it shows with no domain too, saying what it needs, since this is where
 * people find it. LAN hosts follow (features/lan-hosts.tsx), once there is a domain. Routes lists every hostname the
 * proxy serves, in the proxy's order: Space station's own first, then the LAN hosts, then the services'.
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
  const lanHosts = lanHostsOf(domains.data ?? [])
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
          info="Your public domains, served on your LAN by Space station's proxy. Point a wildcard record (`*.example.com`) at the server on your LAN DNS; certificates come from Let's Encrypt through your DNS provider's API."
        />
        {domains.isPending || creds.isPending ? (
          <Loading />
        ) : (
          <>
            {/* the page title names this list: it has no heading of its own */}
            <div className="mb-10">
              {!domains.data ? (
                // failed before it ever loaded (a failed refetch keeps what is on screen): not "No domains yet"
                <LoadError
                  error={domains.error}
                  retrying={domains.isFetching}
                  onRetry={() => void domains.refetch()}
                />
              ) : !hasDomains ? (
                // the dialog asks for a DNS key itself when the mode needs one
                <EmptyHint>
                  <span>No domains yet.</span>{' '}
                  <Button variant="link" className="h-auto p-0" onClick={() => setAddDomain(true)}>
                    Add domain
                  </Button>
                </EmptyHint>
              ) : (
                <div className="space-y-3">
                  <ProxyStatusCard hasInternalCa={!!domains.data?.some((d) => d.certMode === 'internal')} />
                  {domains.data?.map((d) => (
                    <DomainCard key={d.id} d={d} proxy={caddy.data?.state} />
                  ))}
                </div>
              )}
            </div>

            {/* the domains it can use are listed above it; with none, it says what it needs */}
            {settings.data && domains.data && (
              <SpaceStationAddressSection
                current={settings.data.panelRoute}
                port={settings.data.panelPort}
                lanIp={settings.data.serverLanIp}
              />
            )}

            {hasDomains && domains.data && <LanHostsSection domains={domains.data} proxy={caddy.data} />}

            {(routes.length > 0 || panel?.panel || lanHosts.length > 0) && (
              <Section title="Routes" info="Every hostname the proxy serves, and where it sends the traffic.">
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
                      </li>
                    )}
                    {lanHosts.map((r) => (
                      <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-sm">
                        <a
                          href={publicUrl(r.scheme, r.hostname, caddy.data)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-mono hover:underline"
                        >
                          {r.hostname}
                          <ExternalLink className="size-3 text-muted-foreground" />
                        </a>
                        <ArrowRight className="size-3.5 text-muted-foreground" />
                        <span className="font-mono text-muted-foreground">{lanTargetUrl(r)}</span>
                        <TonePill tone="muted">LAN host</TonePill>
                      </li>
                    ))}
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
                info="Used to prove you own a domain (ACME DNS-01) by writing a short-lived TXT record. Stored encrypted."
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
  // the items that open a dialog do it once the menu has given the focus back to its button, which gets it again when
  // the dialog closes
  const menuButton = useRef<HTMLButtonElement>(null)
  const { later, contentProps } = useMenuActions(() => menuButton.current)
  const check = useMutation(
    trpc.domains.checkDns.mutationOptions({
      onSuccess: (r) => (r.ok ? toast.success(r.message) : toast.error(r.message)),
      onError: (e) => toastError(e),
    }),
  )
  const del = useMutation(
    trpc.domains.delete.mutationOptions({
      onSuccess: () => {
        toast.success(`${d.name} removed`)
        setDeleting(false)
      },
      onError: (e) => toastError(e),
    }),
  )
  return (
    <Card className="gap-0 py-0">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <span className="flex size-8 items-center justify-center rounded-lg bg-primary/12 text-primary">
          {d.certMode === 'http' ? <Globe className="size-4" /> : <Lock className="size-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-medium font-mono">{d.name}</div>
          <div className="text-muted-foreground text-xs">
            {CERT_MODE_NAME[d.certMode]}
            {d.credentialLabel && ` · key ${d.credentialLabel}`} · {d.routes.length} route
            {d.routes.length === 1 ? '' : 's'}
            {d.external.length > 0 && ` · ${d.external.length} LAN host${d.external.length === 1 ? '' : 's'}`}
            {d.panel && ` · Space station at ${d.panel}`}
          </div>
        </div>
        <CertBadge d={d} proxy={proxy} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button ref={menuButton} size="icon-sm" variant="ghost" aria-label={`Actions for ${d.name}`}>
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-max min-w-40" {...contentProps}>
            <DropdownMenuItem onSelect={() => check.mutate({ id: d.id })}>
              <RefreshCw />
              Check DNS
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => later(() => setEditing(true))}>
              <ShieldCheck />
              Certificate settings
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => later(() => setDeleting(true))}>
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
        description="The proxy stops serving it."
        confirmLabel="Remove domain"
        pending={del.isPending}
        onConfirm={() => del.mutate({ id: d.id })}
      />
    </Card>
  )
}

/**
 * A domain's certificate mode in its card's line, in short: the radio cards' labels are for choosing one, and
 * "(recommended)" means nothing on a domain that has its mode.
 */
const CERT_MODE_NAME: Record<CertMode, string> = {
  dns01: "Let's Encrypt",
  internal: 'Local CA',
  http: 'Plain HTTP',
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
  // opened by a menu item, not a Trigger
  const returnFocus = useReturnFocus()
  const needsKey = certModeNeedsKey(mode)
  // the direct address, for when the panel's hostname does not load
  const settings = useQuery({ ...trpc.settings.get.queryOptions(), enabled: open && !!d.panel })
  const update = useMutation(trpc.domains.update.mutationOptions({ onSuccess: () => toast.success('Saved') }))
  useOnOpen(open, () => {
    setMode(d.certMode)
    setCredentialId(d.credentialId ?? '')
    setAddingKey(false)
    setConfirm(false)
    // also lets go of a save the last opening was closed on, whose answer would otherwise close this one
    update.reset()
  })
  useForgetOnEdit(update.reset, [mode, credentialId], update.isPending)
  // Space station's own address needs HTTPS: the server refuses to switch its domain to Plain HTTP, so the option
  // says why up front.
  const keepsHttps = !!d.panel
  // This tab uses the panel's own hostname on this domain, and the internal CA's certificate is one this browser does
  // not trust yet: the tab's requests fail once the proxy reloads.
  const viaPanel = !!d.panel && window.location.hostname === d.panel
  const toInternal = mode === 'internal' && d.certMode !== 'internal'
  const direct = `http://${settings.data?.serverLanIp || '<server-ip>'}:${settings.data?.panelPort ?? '<port>'}`
  const save = () =>
    update.mutate(
      { id: d.id, certMode: mode, credentialId: needsKey ? credentialId : null },
      // the edit dialog under it shows why it failed
      { onSuccess: () => onOpenChange(false), onSettled: () => setConfirm(false) },
    )
  const localCa =
    "The browser warns about the local CA's certificate until you install its root certificate (Root certificate on the proxy card)."
  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent {...returnFocus} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Certificates for {d.name}</DialogTitle>
            <DialogDescription className="sr-only">
              Changing this makes the proxy get a new certificate.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <ModePicker
              value={mode}
              onChange={setMode}
              disabled={
                keepsHttps
                  ? {
                      http: `Space station's own address, ${d.panel}, is on this domain and needs HTTPS. Move or remove it first.`,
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
              onClick={() => (viaPanel && toInternal ? setConfirm(true) : save())}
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
        title="Serve Space station with the local CA?"
        description={
          <>
            <p>
              This tab uses <span className="font-mono">{d.panel}</span>, Space station's own address. Once
              the proxy reloads, this tab's requests fail until the browser accepts the new certificate.{' '}
              {localCa}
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
  // as DomainCard's menu does
  const menuButton = useRef<HTMLButtonElement>(null)
  const { later, contentProps } = useMenuActions(() => menuButton.current)
  const test = useMutation(
    trpc.domains.testCredential.mutationOptions({
      onSuccess: (r) => (r.ok ? toast.success(r.message) : toast.error(r.message)),
      onError: (e) => toastError(e),
    }),
  )
  const del = useMutation(
    trpc.domains.deleteCredential.mutationOptions({
      onSuccess: () => setDeleting(false),
      onError: (e) => toastError(e),
    }),
  )
  const id = useId()
  const inUse = c.domains.length > 0 ? `Used by ${c.domains.join(', ')}` : null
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
            <Button ref={menuButton} size="icon-sm" variant="ghost" aria-label={`Actions for ${c.label}`}>
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-max min-w-40" {...contentProps}>
            <DropdownMenuItem onSelect={() => test.mutate({ id: c.id })}>
              <RefreshCw />
              Test
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => later(() => setEditing(true))}>
              <KeyRound />
              Rename or rotate
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {/* in use: aria-disabled, not disabled, so the arrow keys reach it and its reason (title, description) */}
            <DropdownMenuItem
              variant="destructive"
              textValue="Delete"
              aria-labelledby={`${id}-label`}
              aria-disabled={inUse ? true : undefined}
              aria-describedby={inUse ? `${id}-in-use` : undefined}
              data-disabled={inUse ? '' : undefined}
              title={inUse ?? undefined}
              className="data-disabled:pointer-events-auto"
              onSelect={(e) => (inUse ? e.preventDefault() : later(() => setDeleting(true)))}
            >
              <Trash2 />
              <span id={`${id}-label`}>Delete</span>
              {inUse && (
                <span id={`${id}-in-use`} className="sr-only">
                  {inUse}
                </span>
              )}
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
        description="Revoke the token at the provider too if you no longer need it."
        confirmLabel="Delete key"
        pending={del.isPending}
        onConfirm={() => del.mutate({ id: c.id })}
      />
    </Card>
  )
}
