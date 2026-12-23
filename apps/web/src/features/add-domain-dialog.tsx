/**
 * The Add a domain dialog: certificate mode, the DNS key for DNS-01 (a new one can be added inline, see
 * `DnsKeyField`) and the name. Self-contained: it loads what it needs, so the Domains page and other places (a
 * service's HTTP addresses, Space station's address) can open it and learn the new domain's id from `onAdded`. It
 * says the domain is added only once the domain list has it, so a caller that chooses it at once finds it there (an
 * HTTP address on an id the list lacks reads as one whose domain was removed). Closed while it saves, the domain is
 * still added (the toast says so), but the caller is not told: what the dialog was opened for was cancelled.
 */
import { domainNameProblem } from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { LabelInfo } from '@/components/common'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { DnsKeyField, ModePicker } from '@/features/dns-keys'
import { useForgetOnEdit } from '@/hooks/use-forget-on-edit'
import { useLeftField } from '@/hooks/use-left-field'
import { useLetGoOnClose } from '@/hooks/use-let-go-on-close'
import { useOnOpen } from '@/hooks/use-on-open'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { type CertMode, certModeNeedsKey } from '@/lib/dns-keys'
import { errorMessage, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'

export function AddDomainDialog({
  open,
  onOpenChange,
  onAdded,
  disabledModes,
  returnFocusTo,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  onAdded?: (domainId: string) => void
  /** Certificate modes the caller cannot use, each with the reason the mode picker shows. */
  disabledModes?: Partial<Record<CertMode, string>>
  /** Where the focus goes on close when what opened the dialog is gone by then (`useReturnFocus`). */
  returnFocusTo?: () => HTMLElement | null | undefined
}) {
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  // The reason a name is invalid shows once the field was left or Enter pressed, not while the first letters go in.
  // Left with a click, once that click is over: the line would move Cancel and Add domain away from under the pointer
  const nameLeft = useLeftField()
  const { reset: resetLeft } = nameLeft
  const [mode, setMode] = useState<CertMode>('dns01')
  // empty until the key field picks the first key
  const [credentialId, setCredentialId] = useState('')
  const [addingKey, setAddingKey] = useState(false)
  const needsKey = certModeNeedsKey(mode)
  // the key's zones, to pick from and to check the name against; not for a key that is being replaced by a new one
  const keyChosen = needsKey && !addingKey && !!credentialId
  const zones = useQuery({
    ...trpc.domains.providerZones.queryOptions({ credentialId }),
    enabled: open && keyChosen,
    staleTime: 60_000,
    retry: false,
  })
  const create = useMutation(
    trpc.domains.create.mutationOptions({
      onSuccess: async (_r, saved) => {
        toast.success(`${saved.name} added`)
        // the lists have it before the caller chooses it; the mutation (and Add domain's spinner) waits meanwhile
        await queryClient.invalidateQueries({ queryKey: trpc.domains.list.queryKey() })
      },
    }),
  )
  useLetGoOnClose(open, create)
  useForgetOnEdit(create.reset, [name, mode, credentialId], create.isPending)
  // the caller's handler as it is once the domain is there: what it edits may have changed while the domain was saved
  const added = useRef(onAdded)
  useEffect(() => {
    added.current = onAdded
  })
  // opened by a plain button (the Domains page's, later a service's), not a Trigger: the focus goes back to it
  const returnFocus = useReturnFocus(returnFocusTo)
  useOnOpen(open, () => {
    setName('')
    resetLeft()
    setMode('dns01')
    setCredentialId('')
    setAddingKey(false)
    create.reset()
  })
  const problem = domainNameProblem(name)
  const nameOk = problem === null
  const showProblem = nameLeft.left && !!name && !nameOk
  const ok = nameOk && (!needsKey || keyChosen)
  // the key can only prove a domain in its account: one of its zones, or under one
  const keyZones = keyChosen ? zones.data : undefined
  const notInZones = nameOk && !!keyZones && !keyZones.some((z) => name === z || name.endsWith(`.${z}`))
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* the inline key form makes it tall: it scrolls rather than run off a short window */}
      <DialogContent {...returnFocus} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!ok) return
            create.mutate(
              { name, certMode: mode, credentialId: needsKey ? credentialId : null },
              {
                onSuccess: (r) => {
                  added.current?.(r.id)
                  onOpenChange(false)
                },
              },
            )
          }}
        >
          <DialogHeader>
            <DialogTitle>Add a domain</DialogTitle>
            {/* the dialog's accessible description; on screen the Domain field's info says it */}
            <DialogDescription className="sr-only">
              Services get subdomains of it (app.example.com). One level deep, covered by one wildcard
              certificate.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-5">
            <Field>
              <FieldLabel>Certificates</FieldLabel>
              <ModePicker value={mode} onChange={setMode} disabled={disabledModes} />
            </Field>
            {/* hidden, not unmounted, for a mode that needs no key: the key form keeps what was typed */}
            <DnsKeyField
              value={credentialId}
              onChange={setCredentialId}
              adding={addingKey}
              onAddingChange={setAddingKey}
              hidden={!needsKey}
            />
            <Field data-invalid={showProblem}>
              {/* what a domain is for, on demand; the DNS record it needs stays on screen below, as this dialog is
                  also opened from a service's HTTP addresses, where nothing else says the record is missing */}
              <LabelInfo
                htmlFor="dom-name"
                label="Domain"
                info={`Services get subdomains of it, like \`app.${name || 'example.com'}\`. Your LAN DNS is your router, Pi-hole, AdGuard or the like.`}
                descriptionId="dom-name-hint"
              />
              <Input
                id="dom-name"
                className="font-mono"
                placeholder="example.com"
                aria-invalid={showProblem}
                aria-describedby={
                  showProblem ? 'dom-name-problem dom-name-dns dom-name-hint' : 'dom-name-dns dom-name-hint'
                }
                value={name}
                onChange={(e) => setName(e.target.value.trim().toLowerCase())}
                onBlur={nameLeft.onBlur}
                onKeyDown={(e) => e.key === 'Enter' && nameLeft.mark()}
              />
              {showProblem && <FieldError id="dom-name-problem">{problem}</FieldError>}
              <FieldDescription id="dom-name-dns">
                Then point <span className="font-mono">*.{name || 'example.com'}</span> at the server's LAN IP
                on your LAN DNS.
              </FieldDescription>
              {keyZones && keyZones.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {keyZones.map((z) => (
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
              {keyChosen && zones.error && (
                <FieldDescription className="text-warning">{errorMessage(zones.error)}</FieldDescription>
              )}
              {notInZones && (
                <FieldDescription className="text-warning">
                  {name} is not one of this key's domains or under one, so the key cannot get its certificate.
                </FieldDescription>
              )}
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
