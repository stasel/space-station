/**
 * LAN hosts (`domains.*ExternalRoute`): hostnames on a domain that the proxy forwards to a device or server outside
 * Docker, such as a second Pi-hole or a UniFi controller in a VM. Their section is on the Domains page, under Space
 * station's address; the page's Routes list shows them too. The server refuses a hostname that a service or Space
 * station already uses, and keeps a domain while a LAN host is on it.
 */
import {
  APEX,
  externalTargetProblem,
  hostnameFor,
  LABEL_RE,
  parseExternalTarget,
  subdomainProblem,
} from '@space-station/shared'
import { useMutation } from '@tanstack/react-query'
import { ArrowRight, Ellipsis, ExternalLink, Network, Pencil, Plus, Trash2 } from 'lucide-react'
import { useId, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog, InfoTip, LabelInfo, plainTip } from '@/components/common'
import { Section } from '@/components/page'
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
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { useOnOpen } from '@/hooks/use-on-open'
import { publicUrl } from '@/lib/public-url'
import { toastError } from '@/lib/toast-error'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'

type Domain = RouterOutputs['domains']['list'][number]
type Proxy = RouterOutputs['domains']['caddy'] | undefined
export type LanHost = Domain['external'][number] & { domainId: string; scheme: Domain['scheme'] }

/** Every LAN host of every domain, by hostname. */
export function lanHostsOf(domains: readonly Domain[]): LanHost[] {
  return domains
    .flatMap((d) => d.external.map((r) => ({ ...r, domainId: d.id, scheme: d.scheme })))
    .sort((a, b) => a.hostname.localeCompare(b.hostname))
}

/** Where a LAN host sends its traffic, as a URL. */
export const lanTargetUrl = (r: { target: string; upstreamTls: boolean }) =>
  `${r.upstreamTls ? 'https' : 'http'}://${r.target}`

/** The Domains page's LAN hosts section. Shown once there is a domain to put one on. */
export function LanHostsSection({ domains, proxy }: { domains: readonly Domain[]; proxy: Proxy }) {
  const [editing, setEditing] = useState<LanHost | 'new' | null>(null)
  const hosts = lanHostsOf(domains)
  return (
    <Section
      title="LAN hosts"
      info="Hostnames that the proxy forwards to a device or server outside Docker, such as `dns2.example.com` → `10.0.1.11:80` for a second Pi-hole, or a UniFi controller in a VM. They get the domain's certificate like any service."
      actions={
        <Button size="sm" variant="outline" onClick={() => setEditing('new')}>
          <Plus />
          Add LAN host
        </Button>
      }
    >
      {hosts.length === 0 ? (
        <p className="text-muted-foreground text-sm">None yet.</p>
      ) : (
        <Card className="py-0">
          <ul className="divide-y">
            {hosts.map((r) => (
              <LanHostRow key={r.id} r={r} proxy={proxy} onEdit={() => setEditing(r)} />
            ))}
          </ul>
        </Card>
      )}
      <LanHostDialog
        domains={domains}
        existing={editing === 'new' ? null : editing}
        open={editing !== null}
        onOpenChange={(open) => !open && setEditing(null)}
      />
    </Section>
  )
}

function LanHostRow({ r, proxy, onEdit }: { r: LanHost; proxy: Proxy; onEdit: () => void }) {
  const [deleting, setDeleting] = useState(false)
  const del = useMutation(
    trpc.domains.deleteExternalRoute.mutationOptions({
      onSuccess: () => {
        toast.success(`${r.hostname} removed`)
        setDeleting(false)
      },
      onError: (e) => toastError(e),
    }),
  )
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-sm">
      <a
        href={publicUrl(r.scheme, r.hostname, proxy)}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1 font-mono hover:underline"
      >
        {r.hostname}
        <ExternalLink className="size-3 text-muted-foreground" />
      </a>
      <ArrowRight className="size-3.5 text-muted-foreground" />
      <span className="font-mono text-muted-foreground">{lanTargetUrl(r)}</span>
      {r.upstreamTls && <TonePill tone="muted">certificate not checked</TonePill>}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="ghost" className="ml-auto" aria-label={`Actions for ${r.hostname}`}>
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-max min-w-40">
          <DropdownMenuItem onSelect={onEdit}>
            <Pencil />
            Edit
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
            <Trash2 />
            Remove
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Remove ${r.hostname}?`}
        description={`The proxy stops forwarding it to ${lanTargetUrl(r)}.`}
        confirmLabel="Remove"
        pending={del.isPending}
        onConfirm={() => del.mutate({ id: r.id })}
      />
    </li>
  )
}

/** What the HTTPS switch is for, behind its info button. */
const TLS_INFO =
  'For a device that serves only HTTPS, often with a self-signed certificate, such as a UniFi controller. The proxy connects over TLS and does not check that certificate.'

/** Adds a LAN host, or edits `existing`. */
function LanHostDialog({
  domains,
  existing,
  open,
  onOpenChange,
}: {
  domains: readonly Domain[]
  existing: LanHost | null
  open: boolean
  onOpenChange: (o: boolean) => void
}) {
  const id = useId()
  const [sub, setSub] = useState('')
  const [domainId, setDomainId] = useState('')
  const [target, setTarget] = useState('')
  const [tls, setTls] = useState(false)
  const [touched, setTouched] = useState(false)
  const opts = {
    onSuccess: (r: { hostname: string }) => {
      toast.success(
        existing ? `${r.hostname} saved; the proxy reloads` : `${r.hostname} added; the proxy reloads`,
      )
      onOpenChange(false)
    },
  }
  const create = useMutation(trpc.domains.createExternalRoute.mutationOptions(opts))
  const update = useMutation(trpc.domains.updateExternalRoute.mutationOptions(opts))
  const save = existing ? update : create
  useOnOpen(open, () => {
    setSub(existing?.subdomain ?? '')
    setDomainId(existing?.domainId ?? domains[0]?.id ?? '')
    setTarget(existing ? lanTargetUrl(existing) : '')
    setTls(existing?.upstreamTls ?? false)
    setTouched(false)
    create.reset()
    update.reset()
  })
  const domain = domains.find((d) => d.id === domainId)
  const subOk = sub === APEX || LABEL_RE.test(sub)
  const subProblem = subdomainProblem(sub, touched)
  const parsed = parseExternalTarget(target)
  // said as soon as it is typed: a loopback address is a mistake whatever comes next
  const ownProblem = parsed ? externalTargetProblem(parsed.target) : null
  const targetProblem =
    ownProblem ??
    (touched && target.trim() !== '' && !parsed
      ? 'Use host:port or a URL, e.g. 10.0.1.11:80 or https://10.0.1.20:8443'
      : null)
  // a URL's scheme says whether the device speaks HTTPS; the switch follows it as it is typed
  const onTarget = (v: string) => {
    setTarget(v)
    const p = parseExternalTarget(v)
    if (p && p.tls !== null) setTls(p.tls)
  }
  const ready = !!domain && subOk && !!parsed && !ownProblem
  const submit = () => {
    setTouched(true)
    if (!ready || !parsed) return
    const input = { domainId, subdomain: sub, target: parsed.target, upstreamTls: tls }
    if (existing) update.mutate({ id: existing.id, ...input })
    else create.mutate(input)
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{existing ? `Edit ${existing.hostname}` : 'Add LAN host'}</DialogTitle>
          {/* the dialog's accessible description; on screen the fields say it */}
          <DialogDescription className="sr-only">
            A hostname on one of your domains that the proxy forwards to an address on your LAN.
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <FieldGroup>
            <Field data-invalid={!!subProblem}>
              <LabelInfo
                htmlFor={`${id}-sub`}
                label="Hostname"
                info={`A subdomain such as \`dns2\`, or \`@\` for ${domain?.name ?? 'the domain'} itself.`}
                descriptionId={`${id}-sub-hint`}
              />
              <div className="flex items-center gap-2">
                <Input
                  id={`${id}-sub`}
                  className="w-36 font-mono"
                  placeholder="dns2"
                  value={sub}
                  aria-invalid={!!subProblem}
                  aria-describedby={
                    subProblem || (domain && subOk) ? `${id}-sub-state ${id}-sub-hint` : `${id}-sub-hint`
                  }
                  onBlur={() => sub !== '' && setTouched(true)}
                  onChange={(e) => setSub(e.target.value.trim().toLowerCase())}
                />
                <span className="text-muted-foreground">.</span>
                <Select value={domainId} onValueChange={setDomainId}>
                  <SelectTrigger className="min-w-44 font-mono" aria-label="Domain">
                    <SelectValue placeholder="domain" />
                  </SelectTrigger>
                  <SelectContent>
                    {domains.map((d) => (
                      <SelectItem key={d.id} value={d.id} className="font-mono">
                        {d.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {/* what the hostname is, or why it cannot be one; nothing before it is typed */}
              {subProblem ? (
                <FieldError id={`${id}-sub-state`}>{subProblem}</FieldError>
              ) : (
                domain &&
                subOk && (
                  <FieldDescription id={`${id}-sub-state`}>
                    Served as {publicUrl(domain.scheme, hostnameFor(sub, domain.name), undefined)}
                  </FieldDescription>
                )
              )}
            </Field>
            <Field data-invalid={!!targetProblem}>
              <LabelInfo
                htmlFor={`${id}-target`}
                label="Forward to"
                info="An IP address or LAN hostname and its port. A URL works too: its scheme sets the switch below."
                descriptionId={`${id}-target-hint`}
              />
              <Input
                id={`${id}-target`}
                className="font-mono"
                placeholder="10.0.1.11:80"
                value={target}
                aria-invalid={!!targetProblem}
                aria-describedby={
                  targetProblem ? `${id}-target-problem ${id}-target-hint` : `${id}-target-hint`
                }
                onBlur={() => target.trim() !== '' && setTouched(true)}
                onChange={(e) => onTarget(e.target.value)}
              />
              {targetProblem && <FieldError id={`${id}-target-problem`}>{targetProblem}</FieldError>}
            </Field>
            <Field orientation="horizontal">
              <FieldContent>
                {/* what it is for is on demand; that the certificate goes unchecked shows while it is on */}
                <div className="flex items-center gap-1">
                  <FieldLabel htmlFor={`${id}-tls`}>
                    <Network className="size-4" />
                    The device speaks HTTPS
                  </FieldLabel>
                  <InfoTip label="About The device speaks HTTPS" text={TLS_INFO} />
                </div>
                <span id={`${id}-tls-hint`} className="sr-only">
                  {plainTip(TLS_INFO)}
                </span>
                {tls && (
                  <FieldDescription className="text-warning">
                    The proxy does not check the device's certificate.
                  </FieldDescription>
                )}
              </FieldContent>
              <Switch
                id={`${id}-tls`}
                checked={tls}
                aria-describedby={`${id}-tls-hint`}
                onCheckedChange={setTls}
              />
            </Field>
            {save.error && <FieldError>{errorMessage(save.error)}</FieldError>}
          </FieldGroup>
          <DialogFooter className="mt-6">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={save.isPending || (touched && !ready)}>
              {save.isPending && <Spinner />}
              {existing ? 'Save' : 'Add'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
