/**
 * The DNS key parts of the Domains page and its dialogs: the certificate mode picker, the one DNS key form (provider,
 * label, token: `useKeyForm` and `KeyFields`), `KeyDialog` for a key card's "Rename or rotate" and the keys section's
 * "Add key", and `DnsKeyField`, the key select of the domain dialogs, whose "New DNS key…" opens the same form inline.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, Plus } from 'lucide-react'
import { type KeyboardEvent, type Ref, useEffect, useId, useRef, useState } from 'react'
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
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { useForgetOnEdit } from '@/hooks/use-forget-on-edit'
import { useOnOpen } from '@/hooks/use-on-open'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { CERT_MODES, type CertMode, keyFormReady, pickKey } from '@/lib/dns-keys'
import { errorMessage, type RouterInputs, type RouterOutputs, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'

export type Credential = RouterOutputs['domains']['credentials'][number]
type ProviderId = RouterInputs['domains']['createCredential']['provider']

const providerOf = (key?: Credential): ProviderId =>
  (key?.provider as ProviderId | undefined) ?? 'digitalocean'

/**
 * The certificate mode, one radio card per mode. `disabled` turns modes off, each with the reason, shown on its card
 * (the arrow keys skip it).
 */
export function ModePicker({
  value,
  onChange,
  disabled,
}: {
  value: CertMode
  onChange: (m: CertMode) => void
  disabled?: Partial<Record<CertMode, string>>
}) {
  return (
    <RadioGroup value={value} onValueChange={(v) => onChange(v as CertMode)} className="gap-2">
      {CERT_MODES.map((m) => {
        const reason = disabled?.[m.value]
        return (
          <label
            key={m.value}
            className={cn(
              'flex items-start gap-3 rounded-lg border p-3',
              reason ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-muted/30',
              value === m.value && 'border-primary/50 bg-primary/5',
            )}
          >
            <RadioGroupItem value={m.value} disabled={!!reason} className="mt-0.5" />
            <span>
              <span className={cn('block font-medium text-sm', reason && 'text-muted-foreground')}>
                {m.label}
              </span>
              <span className="block text-muted-foreground text-xs">{m.hint}</span>
              {reason && <span className="mt-1 block text-warning text-xs">{reason}</span>}
            </span>
          </label>
        )
      })}
    </RadioGroup>
  )
}

/**
 * The DNS key form's state: a new key, or renaming `existing` and rotating its token. Saving checks the token with
 * the provider first (the server refuses one that does not work); the provider's reason stays in `error`, and what was
 * typed stays too, to correct and try again.
 */
export function useKeyForm(existing?: Credential) {
  const providers = useQuery({
    ...trpc.domains.providers.queryOptions(),
    staleTime: Number.POSITIVE_INFINITY,
  })
  const [provider, setProvider] = useState<ProviderId>(providerOf(existing))
  const [label, setLabel] = useState(existing?.label ?? '')
  const [token, setToken] = useState('')
  // said here, not by the caller: a save whose form was closed or opened again meanwhile still saved the key
  const create = useMutation(
    trpc.domains.createCredential.mutationOptions({ onSuccess: (key) => toast.success(key.message) }),
  )
  const update = useMutation(
    trpc.domains.updateCredential.mutationOptions({ onSuccess: () => toast.success('Saved') }),
  )
  const pending = create.isPending || update.isPending
  useForgetOnEdit(create.reset, [provider, label, token], pending)
  useForgetOnEdit(update.reset, [provider, label, token], pending)
  const ready = keyFormReady({ label, token, editing: !!existing })
  return {
    existing,
    providers: providers.data ?? [],
    provider,
    setProvider,
    label,
    setLabel,
    token,
    setToken,
    ready,
    pending,
    error: create.error ?? update.error,
    /** Starts over, letting go of a save still under way: its `onSaved` is not called then. */
    reset: () => {
      setProvider(providerOf(existing))
      setLabel(existing?.label ?? '')
      setToken('')
      create.reset()
      update.reset()
    },
    /** Checks and saves the key, and says so; `onSaved` gets its id. */
    save: (onSaved: (id: string) => void) => {
      if (!ready || pending) return
      if (existing)
        update.mutate(
          { id: existing.id, label: label.trim(), token: token.trim() || undefined },
          { onSuccess: () => onSaved(existing.id) },
        )
      else
        create.mutate(
          { provider, label: label.trim(), token: token.trim() },
          { onSuccess: (key) => onSaved(key.id) },
        )
    },
  }
}

type KeyForm = ReturnType<typeof useKeyForm>

/**
 * The key form's fields and its error. The provider is chosen only for a new key. `firstRef` gets the provider
 * select, so the inline form can move the focus to it when it opens. The token is a password field, never shown.
 */
export function KeyFields({ form, firstRef }: { form: KeyForm; firstRef?: Ref<HTMLButtonElement> }) {
  const id = useId()
  const info = form.providers.find((p) => p.id === form.provider)
  return (
    <>
      {!form.existing && (
        <Field>
          <FieldLabel htmlFor={`${id}-provider`}>Provider</FieldLabel>
          <Select value={form.provider} onValueChange={(v) => form.setProvider(v as ProviderId)}>
            <SelectTrigger ref={firstRef} id={`${id}-provider`} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {form.providers.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      )}
      <Field>
        <FieldLabel htmlFor={`${id}-label`}>Label</FieldLabel>
        <Input
          id={`${id}-label`}
          placeholder={`Personal ${info?.name ?? 'DigitalOcean'}`}
          value={form.label}
          maxLength={64}
          onChange={(e) => form.setLabel(e.target.value)}
        />
      </Field>
      <Field>
        {/* that an empty token keeps the current one is on demand: the placeholder is left for the format */}
        {form.existing ? (
          <LabelInfo
            htmlFor={`${id}-token`}
            label="New token"
            info="Leave it empty to keep the current token. A new one is checked with the provider before it is saved."
            descriptionId={`${id}-token-hint`}
          />
        ) : (
          <FieldLabel htmlFor={`${id}-token`}>API token</FieldLabel>
        )}
        <Input
          id={`${id}-token`}
          type="password"
          autoComplete="off"
          aria-describedby={form.existing ? `${id}-token-hint` : undefined}
          className="font-mono"
          value={form.token}
          onChange={(e) => form.setToken(e.target.value)}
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
      {form.error && <FieldError className="whitespace-pre-line">{errorMessage(form.error)}</FieldError>}
    </>
  )
}

/** Adds a DNS key, or renames an existing one and rotates its token. */
export function KeyDialog({
  open,
  onOpenChange,
  existing,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  existing?: Credential
}) {
  const form = useKeyForm(existing)
  useOnOpen(open, form.reset)
  // opened by a plain button or a menu item, not a Trigger
  const returnFocus = useReturnFocus()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent {...returnFocus} className="sm:max-w-lg">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            form.save(() => onOpenChange(false))
          }}
        >
          <DialogHeader>
            <DialogTitle>{existing ? `Edit ${existing.label}` : 'Add a DNS API key'}</DialogTitle>
            {/* the dialog's accessible description; on screen the button says the token is checked whenever one is
                sent (a new key, or a key given a new token), and a plain Save renames */}
            <DialogDescription className="sr-only">
              The token is checked with the provider before it is saved, and stored encrypted.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-5">
            <KeyFields form={form} />
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!form.ready || form.pending}>
              {form.pending && <Spinner />}
              {existing && !form.token.trim() ? 'Save' : 'Check and save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** The select's option that opens the key form; never a key id (those have no colon). */
const NEW_KEY = ':new'

/** Where the focus goes once the key form opens or closes; `always` false: only if it went down with the form. */
type FocusMove = { to: 'form' | 'select'; always: boolean }

/**
 * The DNS key of a domain dialog: a select of the saved keys, plus "New DNS key…", which opens the key form in the
 * select's place ("Check and save key", Cancel back to the select). With no key at all the form shows at once. The
 * key list is loaded here (the Domains page's query, shared), and the choice is kept to a key in it.
 *
 * A key saved here is chosen only once the refreshed list has it, so the select never holds an id it cannot show;
 * until then the form cannot be sent again, by its button or by Enter, which would save a second copy. The dialog
 * owns `adding`, to keep its own button disabled while the form is open. It keeps this mounted while it is open and
 * passes `hidden` for a mode that needs no key: the mode picker's arrow keys change the mode as they move, and what
 * was typed in the key form must outlive a look at the next mode.
 */
export function DnsKeyField({
  value,
  onChange,
  adding,
  onAddingChange,
  hidden = false,
}: {
  value: string
  onChange: (id: string) => void
  adding: boolean
  onAddingChange: (adding: boolean) => void
  hidden?: boolean
}) {
  const keys = useQuery(trpc.domains.credentials.queryOptions())
  const queryClient = useQueryClient()
  const form = useKeyForm()
  const id = useId()
  // the key saved from this form, until the list has it
  const [saved, setSaved] = useState<string | null>(null)
  // the list came back without it (its refetch failed): the key is saved all the same, so the form only offers to
  // load the list again
  const [listFailed, setListFailed] = useState(false)
  const empty = keys.data?.length === 0
  const formShown = adding || empty
  const busy = form.pending || saved !== null
  // The focus follows the form: into its first field when "New DNS key…" opens it, back to the select when Cancel
  // closes it, and after a save only if it went down with the form. Not when the form shows because there is no key
  // yet: the focus stays where the dialog or the user put it.
  const focusNext = useRef<FocusMove | null>(null)
  const firstField = useRef<HTMLButtonElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!keys.data) return
    const ids = keys.data.map((k) => k.id)
    const next = pickKey(ids, value, saved)
    if (next !== value) onChange(next)
    if (saved && ids.includes(saved)) {
      setSaved(null)
      setListFailed(false)
      // the form may be closed already (Cancel while the list loaded)
      if (adding) {
        focusNext.current = { to: 'select', always: false }
        onAddingChange(false)
      }
    }
  }, [keys.data, value, saved, adding, onChange, onAddingChange])

  // the form that shows for want of a key stays open if a key turns up meanwhile (added in another tab), keeping
  // what was typed; Cancel then leads to that key
  useEffect(() => {
    if (empty && !adding) onAddingChange(true)
  }, [empty, adding, onAddingChange])

  useEffect(() => {
    const move = focusNext.current
    focusNext.current = null
    if (move?.to !== (formShown ? 'form' : 'select')) return
    const target = formShown ? firstField.current : trigger.current
    // once the key press that got here is done: the Enter that picks "New DNS key…" goes on to a keypress, which
    // would click the provider select, and open it, if it had the focus by then (Radix waits the same way)
    const t = window.setTimeout(() => {
      if (!target) return
      // After a save the form closes when the list arrives, which can be seconds after the click: the user may be
      // typing the domain by then, and the select's type-ahead would take those keys. The focus only comes back if
      // it was lost: on the page, or on the dialog, where it lands when the field that had it goes.
      const active = document.activeElement
      if (move.always || !active || active.contains(target)) target.focus()
    })
    return () => window.clearTimeout(t)
  }, [formShown])

  /** Refreshes the key list and waits for it (a failed refetch resolves too); says so if it still lacks the key. */
  const awaitList = async (savedId: string) => {
    const queryKey = trpc.domains.credentials.queryKey()
    await queryClient.invalidateQueries({ queryKey })
    // the live update for the new key restarts the refetch if it comes in meanwhile, which ends the wait above
    // early: wait for the one that runs now
    while (queryClient.isFetching({ queryKey }) > 0)
      await queryClient.refetchQueries({ queryKey }, { cancelRefetch: false })
    setListFailed(!queryClient.getQueryData(queryKey)?.some((k) => k.id === savedId))
  }
  const save = () => {
    // the button is disabled the same way; Enter in a field comes here too
    if (busy) return
    form.save((savedId) => {
      setSaved(savedId)
      void awaitList(savedId)
    })
  }
  const cancel = () => {
    focusNext.current = { to: 'select', always: true }
    onAddingChange(false)
  }
  // Enter in a field saves the key instead of sending the domain dialog's own form
  const enterSaves = (e: KeyboardEvent<HTMLFieldSetElement>) => {
    if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement)) return
    e.preventDefault()
    save()
  }

  if (formShown)
    return (
      <Field hidden={hidden}>
        <FieldTitle>DNS key</FieldTitle>
        <fieldset
          aria-labelledby={`${id}-title`}
          className="flex min-w-0 flex-col gap-4 rounded-lg border bg-muted/20 p-3"
          onKeyDown={enterSaves}
        >
          <div>
            <div id={`${id}-title`} className="font-medium text-sm">
              New DNS key
            </div>
            {/* why the form shows by itself; its button says the token is checked */}
            {empty && <p className="text-muted-foreground text-xs">No DNS keys yet.</p>}
          </div>
          <KeyFields form={form} firstRef={firstField} />
          {saved && listFailed && (
            <FieldError className="whitespace-pre-line">
              The key was saved, but the list of keys did not load
              {keys.error ? `: ${errorMessage(keys.error)}` : '.'}
            </FieldError>
          )}
          <div className="flex justify-end gap-2">
            {!empty && (
              // two Cancels in the dialog: this one's name says which
              <Button type="button" size="sm" variant="outline" aria-label="Cancel new key" onClick={cancel}>
                Cancel
              </Button>
            )}
            {saved && listFailed ? (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  setListFailed(false)
                  void awaitList(saved)
                }}
              >
                Load the keys again
              </Button>
            ) : (
              <Button type="button" size="sm" disabled={!form.ready || busy} onClick={save}>
                {busy && <Spinner />}
                Check and save key
              </Button>
            )}
          </div>
        </fieldset>
      </Field>
    )
  return (
    <Field hidden={hidden}>
      <FieldLabel htmlFor={`${id}-key`}>DNS key</FieldLabel>
      <Select
        value={value}
        disabled={!keys.data}
        onValueChange={(v) => {
          if (v !== NEW_KEY) {
            onChange(v)
            return
          }
          // a fresh start: a key saved earlier and still on its way to the list is no longer waited for
          form.reset()
          setSaved(null)
          setListFailed(false)
          focusNext.current = { to: 'form', always: true }
          onAddingChange(true)
        }}
      >
        <SelectTrigger ref={trigger} id={`${id}-key`} className="w-full">
          <SelectValue placeholder={keys.data ? 'Choose a key' : 'Loading keys…'} />
        </SelectTrigger>
        <SelectContent>
          {keys.data?.map((k) => (
            <SelectItem key={k.id} value={k.id}>
              {k.label} <span className="text-muted-foreground">({k.providerName})</span>
            </SelectItem>
          ))}
          <SelectSeparator />
          <SelectItem value={NEW_KEY}>
            <Plus />
            New DNS key…
          </SelectItem>
        </SelectContent>
      </Select>
      {keys.error && <FieldError>{errorMessage(keys.error)}</FieldError>}
    </Field>
  )
}
