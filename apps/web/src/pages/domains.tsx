import { domainNameProblem } from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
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
  Mail,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog, Loading } from '@/components/common'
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
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { ProxyStatusCard } from '@/features/proxy-status'
import { dateTime, timeAgo } from '@/lib/format'
import { publicUrl } from '@/lib/public-url'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { PanelAddressSection } from '@/pages/settings'

type Domain = RouterOutputs['domains']['list'][number]
type Credential = RouterOutputs['domains']['credentials'][number]
type CertMode = Domain['certMode']
type ProxyState = RouterOutputs['domains']['caddy']['state']

const CERT_MODES: { value: CertMode; label: string; hint: string }[] = [
  {
    value: 'dns01',
    label: "Let's Encrypt via DNS (recommended)",
    hint: 'One wildcard certificate per domain, proven through your DNS provider. Works on a LAN-only server; subdomains never appear in public certificate logs.',
  },
  {
    value: 'internal',
    label: 'Local certificate authority',
    hint: "Caddy's own CA. Browsers warn until you trust its root certificate. For LAN-only or test domains.",
  },
  { value: 'http', label: 'Plain HTTP', hint: 'No TLS at all. Only for trusted networks.' },
]

export function DomainsPage() {
  const domains = useQuery(trpc.domains.list.queryOptions())
  const creds = useQuery(trpc.domains.credentials.queryOptions())
  // the same query as the proxy card's, so one request; certificates are only requested while the proxy runs
  const caddy = useQuery(trpc.domains.caddy.queryOptions())
  // the ACME email and the panel's hostname, also on the Settings page
  const settings = useQuery(trpc.settings.get.queryOptions())
  const [addDomain, setAddDomain] = useState(false)
  const [addKey, setAddKey] = useState(false)
  const routes = (domains.data ?? []).flatMap((d) => d.routes.map((r) => ({ ...r, scheme: d.scheme })))
  return (
    <>
      <PageHeader
        crumbs={[{ label: 'Domains' }]}
        actions={
          <Button size="sm" onClick={() => setAddDomain(true)}>
            <Plus />
            Add domain
          </Button>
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
              {domains.data?.length === 0 ? (
                <Empty className="border border-dashed">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Globe />
                    </EmptyMedia>
                    <EmptyTitle>No domains yet</EmptyTitle>
                    <EmptyDescription>
                      {creds.data?.length === 0
                        ? 'Add a DNS API key first (DigitalOcean or Cloudflare), then the domain it manages.'
                        : 'Add a domain, then give services subdomains in their Settings → Ports.'}
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button onClick={() => (creds.data?.length === 0 ? setAddKey(true) : setAddDomain(true))}>
                      <Plus />
                      {creds.data?.length === 0 ? 'Add DNS key' : 'Add domain'}
                    </Button>
                  </EmptyContent>
                </Empty>
              ) : (
                <div className="space-y-3">
                  <ProxyStatusCard hasInternalCa={!!domains.data?.some((d) => d.certMode === 'internal')} />
                  {domains.data?.map((d) => (
                    <DomainCard key={d.id} d={d} creds={creds.data ?? []} proxy={caddy.data?.state} />
                  ))}
                </div>
              )}
              {settings.data && <AcmeEmailCard current={settings.data.acmeEmail} />}
            </Section>

            {routes.length > 0 && (
              <Section
                title="Routes"
                description="Every hostname the proxy serves, and where it sends the traffic."
              >
                <Card className="py-0">
                  <ul className="divide-y">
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
                          search={{ service: r.serviceSlug, tab: 'settings' }}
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

            {/* with no domain yet there is nothing to pick: the empty state above says what comes first */}
            {settings.data && !!domains.data?.length && (
              <PanelAddressSection
                current={settings.data.panelRoute}
                port={settings.data.panelPort}
                lanIp={settings.data.serverLanIp}
              />
            )}

            <Section
              title="DNS API keys"
              description="Used to prove you own a domain (ACME DNS-01) by writing a short-lived TXT record. Stored encrypted."
              actions={
                <Button size="sm" variant="outline" onClick={() => setAddKey(true)}>
                  <KeyRound />
                  Add key
                </Button>
              }
            >
              {creds.data?.length === 0 ? (
                <p className="rounded-lg border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
                  No keys yet.
                </p>
              ) : (
                <div className="grid gap-3 md:grid-cols-2">
                  {creds.data?.map((c) => (
                    <CredentialCard key={c.id} c={c} />
                  ))}
                </div>
              )}
            </Section>
          </>
        )}
      </PageBody>
      <AddDomainDialog
        open={addDomain}
        onOpenChange={setAddDomain}
        creds={creds.data ?? []}
        onAddKey={() => setAddKey(true)}
      />
      <KeyDialog open={addKey} onOpenChange={setAddKey} />
    </>
  )
}

function DomainCard({ d, creds, proxy }: { d: Domain; creds: Credential[]; proxy: ProxyState | undefined }) {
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
      <EditDomainDialog d={d} creds={creds} open={editing} onOpenChange={setEditing} />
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

/** The ACME account's email, edited in place. Settings → Server has the same field. */
function AcmeEmailCard({ current }: { current: string }) {
  const qc = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [email, setEmail] = useState(current)
  const editButton = useRef<HTMLButtonElement>(null)
  // back to the Edit button once the form closes, so the keyboard does not lose its place
  const refocus = useRef(false)
  useEffect(() => {
    if (!editing && refocus.current) {
      refocus.current = false
      editButton.current?.focus()
    }
  }, [editing])
  const close = () => {
    refocus.current = true
    setEditing(false)
  }
  const update = useMutation(
    trpc.settings.update.mutationOptions({
      onSuccess: (_r, vars) => {
        // at once, so the card does not show the old address until the live refetch
        qc.setQueryData(trpc.settings.get.queryKey(), (s) => s && { ...s, acmeEmail: vars.acmeEmail ?? '' })
        toast.success('Saved')
        close()
      },
    }),
  )
  return (
    // a named group: its value, Edit button and error belong to the label
    <Card role="group" aria-labelledby="dom-acme-email-label" className="mt-3 gap-0 py-0">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted">
          <Mail className="size-4" />
        </span>
        <div className="min-w-48 flex-1">
          <div id="dom-acme-email-label" className="font-medium text-sm">
            Email for certificate notices
          </div>
          <div id="dom-acme-email-hint" className="text-muted-foreground text-xs">
            The contact on your Let's Encrypt account, for rare notices such as a revoked certificate. Let's
            Encrypt no longer emails before a certificate expires: this page warns when a renewal fails.
            Optional.
          </div>
        </div>
        {editing ? (
          <form
            // a row of its own under the text, lined up with it
            className="flex w-full items-center gap-2 sm:pl-11"
            onSubmit={(e) => {
              e.preventDefault()
              const next = email.trim()
              if (next === current) close()
              else update.mutate({ acmeEmail: next })
            }}
          >
            <Input
              type="email"
              autoFocus
              className="h-8 min-w-0 max-w-sm flex-1"
              placeholder="you@example.com"
              aria-labelledby="dom-acme-email-label"
              aria-describedby={
                update.error ? 'dom-acme-email-error dom-acme-email-hint' : 'dom-acme-email-hint'
              }
              aria-invalid={!!update.error}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && close()}
            />
            <Button type="submit" size="sm" disabled={update.isPending}>
              {update.isPending && <Spinner />}
              Save
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={close}>
              Cancel
            </Button>
          </form>
        ) : (
          <>
            <span className={cn('text-sm', current ? 'break-all font-mono' : 'text-muted-foreground')}>
              {current || 'Not set'}
            </span>
            <Button
              ref={editButton}
              size="sm"
              variant="outline"
              aria-label="Edit email for certificate notices"
              onClick={() => {
                setEmail(current)
                update.reset()
                setEditing(true)
              }}
            >
              Edit
            </Button>
          </>
        )}
      </div>
      {editing && update.error && (
        <FieldError id="dom-acme-email-error" className="whitespace-pre-line border-t px-4 py-2.5 text-xs">
          {errorMessage(update.error)}
        </FieldError>
      )}
    </Card>
  )
}

/**
 * Runs `reset` when a dialog opens, and not again while it stays open: a live refetch gives the data it starts from
 * a new identity, which must not wipe what is being typed.
 */
function useOnOpen(open: boolean, reset: () => void): void {
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open && !wasOpen.current) reset()
    wasOpen.current = open
  }, [open, reset])
}

function ModePicker({ value, onChange }: { value: CertMode; onChange: (m: CertMode) => void }) {
  return (
    <RadioGroup value={value} onValueChange={(v) => onChange(v as CertMode)} className="gap-2">
      {CERT_MODES.map((m) => (
        <label
          key={m.value}
          className={cn(
            'flex cursor-pointer items-start gap-3 rounded-lg border p-3 hover:bg-muted/30',
            value === m.value && 'border-primary/50 bg-primary/5',
          )}
        >
          <RadioGroupItem value={m.value} className="mt-0.5" />
          <span>
            <span className="block font-medium text-sm">{m.label}</span>
            <span className="block text-muted-foreground text-xs">{m.hint}</span>
          </span>
        </label>
      ))}
    </RadioGroup>
  )
}

function KeySelect({
  creds,
  value,
  onChange,
  onAddKey,
}: {
  creds: Credential[]
  value: string
  onChange: (id: string) => void
  onAddKey?: () => void
}) {
  if (creds.length === 0)
    return (
      <p className="text-muted-foreground text-sm">
        No DNS keys yet.{' '}
        {onAddKey && (
          <button type="button" className="text-primary hover:underline" onClick={onAddKey}>
            Add one
          </button>
        )}
      </p>
    )
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="w-full">
        <SelectValue placeholder="Choose a key" />
      </SelectTrigger>
      <SelectContent>
        {creds.map((c) => (
          <SelectItem key={c.id} value={c.id}>
            {c.label} <span className="text-muted-foreground">({c.providerName})</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function AddDomainDialog({
  open,
  onOpenChange,
  creds,
  onAddKey,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  creds: Credential[]
  onAddKey: () => void
}) {
  const [name, setName] = useState('')
  // the reason a name is invalid shows once the field was left or Enter pressed, not while the first letters go in
  const [touched, setTouched] = useState(false)
  const [mode, setMode] = useState<CertMode>('dns01')
  const [credentialId, setCredentialId] = useState('')
  // a key once one exists (one added through "Add one"), or another one when the chosen key is deleted
  useEffect(() => {
    if (open && !creds.some((c) => c.id === credentialId)) setCredentialId(creds[0]?.id ?? '')
  }, [open, creds, credentialId])
  const zones = useQuery({
    ...trpc.domains.providerZones.queryOptions({ credentialId }),
    enabled: open && mode === 'dns01' && !!credentialId,
    staleTime: 60_000,
    retry: false,
  })
  const create = useMutation(
    trpc.domains.create.mutationOptions({
      onSuccess: () => {
        toast.success(`${name} added`)
        onOpenChange(false)
      },
    }),
  )
  useOnOpen(open, () => {
    setName('')
    setTouched(false)
    setMode('dns01')
    setCredentialId(creds[0]?.id ?? '')
    create.reset()
  })
  const problem = domainNameProblem(name)
  const nameOk = problem === null
  const showProblem = touched && !!name && !nameOk
  const ok = nameOk && (mode !== 'dns01' || !!credentialId)
  // the key can only prove a domain in its account: one of its zones, or under one
  const notInZones =
    mode === 'dns01' &&
    nameOk &&
    !!zones.data &&
    !zones.data.some((z) => name === z || name.endsWith(`.${z}`))
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (ok)
              create.mutate({ name, certMode: mode, credentialId: mode === 'dns01' ? credentialId : null })
          }}
        >
          <DialogHeader>
            <DialogTitle>Add a domain</DialogTitle>
            <DialogDescription>
              Services get subdomains of it (app.example.com). One level deep, covered by one wildcard
              certificate.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-5">
            <Field>
              <FieldLabel>Certificates</FieldLabel>
              <ModePicker value={mode} onChange={setMode} />
            </Field>
            {mode === 'dns01' && (
              <Field>
                <FieldLabel>DNS key</FieldLabel>
                <KeySelect
                  creds={creds}
                  value={credentialId}
                  onChange={setCredentialId}
                  onAddKey={onAddKey}
                />
              </Field>
            )}
            <Field data-invalid={showProblem}>
              <FieldLabel htmlFor="dom-name">Domain</FieldLabel>
              <Input
                id="dom-name"
                className="font-mono"
                placeholder="example.com"
                aria-invalid={showProblem}
                aria-describedby={showProblem ? 'dom-name-problem dom-name-hint' : 'dom-name-hint'}
                value={name}
                onChange={(e) => setName(e.target.value.trim().toLowerCase())}
                onBlur={() => setTouched(true)}
                onKeyDown={(e) => e.key === 'Enter' && setTouched(true)}
              />
              {showProblem && <FieldError id="dom-name-problem">{problem}</FieldError>}
              {mode === 'dns01' && zones.data && zones.data.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {zones.data.map((z) => (
                    <button
                      key={z}
                      type="button"
                      className={cn(
                        'rounded-full border px-2.5 py-0.5 font-mono text-xs hover:bg-muted',
                        name === z && 'border-primary bg-primary/10',
                      )}
                      onClick={() => setName(z)}
                    >
                      {z}
                    </button>
                  ))}
                </div>
              )}
              {zones.error && (
                <FieldDescription className="text-warning">{errorMessage(zones.error)}</FieldDescription>
              )}
              {notInZones && (
                <FieldDescription className="text-warning">
                  {name} is not one of this key's domains or under one, so the key cannot get its certificate.
                </FieldDescription>
              )}
              <FieldDescription id="dom-name-hint">
                Then add *.{name || 'example.com'} → the server's LAN IP on your LAN DNS (router, Pi-hole,
                AdGuard…).
              </FieldDescription>
            </Field>
            {create.error && (
              <FieldError className="whitespace-pre-line">{errorMessage(create.error)}</FieldError>
            )}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ok || create.isPending}>
              {create.isPending && <Spinner />}
              Add domain
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function EditDomainDialog({
  d,
  creds,
  open,
  onOpenChange,
}: {
  d: Domain
  creds: Credential[]
  open: boolean
  onOpenChange: (o: boolean) => void
}) {
  const [mode, setMode] = useState<CertMode>(d.certMode)
  const [credentialId, setCredentialId] = useState(d.credentialId ?? creds[0]?.id ?? '')
  const [confirm, setConfirm] = useState(false)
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
    setCredentialId(d.credentialId ?? creds[0]?.id ?? '')
    setConfirm(false)
    update.reset()
  })
  // This tab uses the panel's own hostname on this domain. To or from Plain HTTP, the panel's address changes scheme
  // (a TLS domain's :80 only redirects, and :443 drops a plain HTTP one); the internal CA's certificate is one this
  // browser does not trust yet. Either way the tab's requests fail once the proxy reloads.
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
      { id: d.id, certMode: mode, credentialId: mode === 'dns01' ? credentialId : null },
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
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Certificates for {d.name}</DialogTitle>
            <DialogDescription>Changing this makes the proxy get a new certificate.</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <ModePicker value={mode} onChange={setMode} />
            {mode === 'dns01' && (
              <Field>
                <FieldLabel>DNS key</FieldLabel>
                <KeySelect creds={creds} value={credentialId} onChange={setCredentialId} />
              </Field>
            )}
            {update.error && <FieldError>{errorMessage(update.error)}</FieldError>}
          </FieldGroup>
          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              disabled={update.isPending || (mode === 'dns01' && !credentialId)}
              onClick={() => (viaPanel && (schemeChanges || toInternal) ? setConfirm(true) : save())}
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
              This tab uses <span className="font-mono">{d.panel}</span>, Space station's own hostname.{' '}
              {mode === 'http'
                ? `Once the proxy reloads, Space station answers there over plain HTTP only, and this tab moves to it, where you sign in again. A browser that opened Space station there over HTTPS with a trusted certificate keeps to HTTPS for ${d.panel} for up to 180 days (Space station sent it HSTS), so the plain HTTP address does not load in it: use the direct address below, and give Space station a hostname it never had over HTTPS (Settings → Space station address).`
                : schemeChanges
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

function KeyDialog({
  open,
  onOpenChange,
  existing,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  existing?: Credential
}) {
  const providers = useQuery({
    ...trpc.domains.providers.queryOptions(),
    staleTime: Number.POSITIVE_INFINITY,
  })
  const [provider, setProvider] = useState<'digitalocean' | 'cloudflare'>('digitalocean')
  const [label, setLabel] = useState('')
  const [token, setToken] = useState('')
  const done = (msg: string) => {
    toast.success(msg)
    onOpenChange(false)
  }
  const create = useMutation(
    trpc.domains.createCredential.mutationOptions({ onSuccess: (r) => done(r.message) }),
  )
  const update = useMutation(
    trpc.domains.updateCredential.mutationOptions({ onSuccess: () => done('Saved') }),
  )
  useOnOpen(open, () => {
    setProvider((existing?.provider as 'digitalocean' | 'cloudflare' | undefined) ?? 'digitalocean')
    setLabel(existing?.label ?? '')
    setToken('')
    create.reset()
    update.reset()
  })
  const pending = create.isPending || update.isPending
  const error = create.error ?? update.error
  const info = providers.data?.find((p) => p.id === provider)
  const ok = label.trim() && (existing ? true : token.trim().length >= 10)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!ok) return
            if (existing)
              update.mutate({ id: existing.id, label: label.trim(), token: token.trim() || undefined })
            else create.mutate({ provider, label: label.trim(), token: token.trim() })
          }}
        >
          <DialogHeader>
            <DialogTitle>{existing ? `Edit ${existing.label}` : 'Add a DNS API key'}</DialogTitle>
            <DialogDescription>
              The token is checked with the provider before it is saved, and stored encrypted.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-5">
            {!existing && (
              <Field>
                <FieldLabel htmlFor="key-provider">Provider</FieldLabel>
                <Select value={provider} onValueChange={(v) => setProvider(v as typeof provider)}>
                  <SelectTrigger id="key-provider" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {providers.data?.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
            <Field>
              <FieldLabel htmlFor="key-label">Label</FieldLabel>
              <Input
                id="key-label"
                placeholder="Personal DigitalOcean"
                value={label}
                maxLength={64}
                onChange={(e) => setLabel(e.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="key-token">
                {existing ? 'New token (leave empty to keep the current one)' : 'API token'}
              </FieldLabel>
              <Input
                id="key-token"
                type="password"
                autoComplete="off"
                className="font-mono"
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
              {info && (
                <FieldDescription>
                  {info.tokenHelp}{' '}
                  <a
                    href={info.docsUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-0.5 text-primary hover:underline"
                  >
                    Docs <ExternalLink className="size-3" />
                  </a>
                </FieldDescription>
              )}
            </Field>
            {error && <FieldError className="whitespace-pre-line">{errorMessage(error)}</FieldError>}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ok || pending}>
              {pending && <Spinner />}
              {existing ? 'Save' : 'Check and save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
