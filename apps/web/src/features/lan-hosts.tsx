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
  publicUrl,
  subdomainProblem,
} from '@space-station/shared'
import { useMutation } from '@tanstack/react-query'
import { ArrowRight, Ellipsis, ExternalLink, Network, Pencil, Plus, Trash2 } from 'lucide-react'
import { useId, useRef, useState } from 'react'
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
import { useForgetOnEdit } from '@/hooks/use-forget-on-edit'
import { useLeftField } from '@/hooks/use-left-field'
import { useLetGoOnClose } from '@/hooks/use-let-go-on-close'
import { useMenuActions } from '@/hooks/use-menu-actions'
import { useOnOpen } from '@/hooks/use-on-open'
import { useReturnFocus } from '@/hooks/use-return-focus'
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
  // the LAN host being edited (null: a new one) stays set while its dialog animates closed, so the dialog's title and
  // button do not turn into those of a new one
  const [editing, setEditing] = useState<LanHost | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const openDialog = (r: LanHost | null) => {
    setEditing(r)
    setDialogOpen(true)
  }
  const hosts = lanHostsOf(domains)
  return (
    <Section
      title="LAN hosts"
      info="Hostnames that the proxy forwards to a device or server outside Docker, such as `dns2.example.com` → `10.0.1.11:80` for a second Pi-hole, or a UniFi controller in a VM. They get the domain's certificate like any service."
      actions={
        <Button size="sm" variant="outline" onClick={() => openDialog(null)}>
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
              <LanHostRow key={r.id} r={r} proxy={proxy} onEdit={() => openDialog(r)} />
            ))}
          </ul>
        </Card>
      )}
      <LanHostDialog domains={domains} existing={editing} open={dialogOpen} onOpenChange={setDialogOpen} />
    </Section>
  )
}

function LanHostRow({ r, proxy, onEdit }: { r: LanHost; proxy: Proxy; onEdit: () => void }) {
  const [deleting, setDeleting] = useState(false)
  // the menu's items open dialogs: they open once the menu has given the focus back to its button, which gets it
  // again when they close
  const menuButton = useRef<HTMLButtonElement>(null)
  const { later, contentProps } = useMenuActions(() => menuButton.current)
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
          <Button
            ref={menuButton}
            size="icon-sm"
            variant="ghost"
            className="ml-auto"
            aria-label={`Actions for ${r.hostname}`}
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-max min-w-40" {...contentProps}>
          <DropdownMenuItem onSelect={() => later(onEdit)}>
            <Pencil />
            Edit
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => later(() => setDeleting(true))}>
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
  // each field says what is wrong with it once it was left; left with a click, only once that click is over: the line
  // would move Cancel and Add away from under the pointer
  const subLeft = useLeftField()
  const targetLeft = useLeftField()
  const create = useMutation(
    trpc.domains.createExternalRoute.mutationOptions({
      onSuccess: (r) => toast.success(`${r.hostname} added; the proxy reloads`),
    }),
  )
  const update = useMutation(
    trpc.domains.updateExternalRoute.mutationOptions({
      onSuccess: (r) => toast.success(`${r.hostname} saved; the proxy reloads`),
    }),
  )
  const save = existing ? update : create
  useLetGoOnClose(open, save)
  useForgetOnEdit(save.reset, [sub, domainId, target, tls], save.isPending)
  // opened by a plain button or a menu item, not a Trigger
  const returnFocus = useReturnFocus()
  useOnOpen(open, () => {
    setSub(existing?.subdomain ?? '')
    setDomainId(existing?.domainId ?? domains[0]?.id ?? '')
    setTarget(existing ? lanTargetUrl(existing) : '')
    setTls(existing?.upstreamTls ?? false)
    subLeft.reset()
    targetLeft.reset()
    create.reset()
    update.reset()
  })
  const domain = domains.find((d) => d.id === domainId)
  const subOk = sub === APEX || LABEL_RE.test(sub)
  const subProblem = subdomainProblem(sub, subLeft.left)
  const parsed = parseExternalTarget(target)
  // said as soon as it is typed: a loopback address is a mistake whatever comes next
  const ownProblem = parsed ? externalTargetProblem(parsed.target) : null
  const targetProblem =
    ownProblem ??
    (targetLeft.left && target.trim() !== '' && !parsed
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
    subLeft.mark()
    targetLeft.mark()
    if (!ready || !parsed) return
    const input = { domainId, subdomain: sub, target: parsed.target, upstreamTls: tls }
    const close = { onSuccess: () => onOpenChange(false) }
    if (existing) update.mutate({ id: existing.id, ...input }, close)
    else create.mutate(input, close)
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent {...returnFocus} className="sm:max-w-lg">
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
                  onBlur={() => sub !== '' && subLeft.onBlur()}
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
                onBlur={() => target.trim() !== '' && targetLeft.onBlur()}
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
            <Button type="submit" disabled={save.isPending || ((subLeft.left || targetLeft.left) && !ready)}>
              {save.isPending && <Spinner />}
              {existing ? 'Save' : 'Add'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
