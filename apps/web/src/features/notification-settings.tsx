/**
 * Settings → Notifications: the channels Space station sends its messages to (`notifications.*`; what it sends and
 * when: apps/server/src/notify/), with a switch each and how the last message went, and the dialog that adds or edits
 * one. The stored token never comes to the browser: the dialog shows it as set, with Replace.
 */
import {
  CHANNEL_NAME_MAX,
  channelOrigin,
  NOTIFICATION_CHANNEL_LABELS,
  NOTIFICATION_EVENT_LABELS,
  type NotificationChannelType,
  notificationChannelTypes,
  notificationEvents,
} from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleCheck, Ellipsis, Pencil, Plus, Send, Trash2, TriangleAlert } from 'lucide-react'
import { type ReactNode, useId, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { toast } from 'sonner'
import { ConfirmDialog, LabelInfo, LoadError, Loading } from '@/components/common'
import { Section, sectionTitleId } from '@/components/page'
import { TonePill } from '@/components/status'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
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
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { useForgetOnEdit } from '@/hooks/use-forget-on-edit'
import { useLeftField } from '@/hooks/use-left-field'
import { useLetGoOnClose } from '@/hooks/use-let-go-on-close'
import { useMenuActions } from '@/hooks/use-menu-actions'
import { useOnOpen } from '@/hooks/use-on-open'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { useSectionLink } from '@/hooks/use-section-link'
import { timeAgo } from '@/lib/format'
import {
  anotherServer,
  type ChannelForm,
  channelConfigInput,
  channelDestination,
  channelForm,
  channelProblems,
  keepsSecret,
} from '@/lib/notifications'
import { toastError } from '@/lib/toast-error'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'

type Channel = RouterOutputs['notifications']['list'][number]

/** The section's id: `/settings#notifications`, which a test message links to and the command palette opens. */
export const NOTIFICATIONS_SECTION_ID = 'notifications'

export function NotificationSettingsSection() {
  // the sections above it on the page, which push this one down as they load
  const variables = useQuery(trpc.variables.list.queryOptions({ target: { kind: 'global' } }))
  const uses = useQuery(trpc.variables.globalUses.queryOptions())
  const updates = useQuery(trpc.updates.settings.queryOptions())
  useSectionLink(NOTIFICATIONS_SECTION_ID, !variables.isPending && !uses.isPending && !updates.isPending)
  const channels = useQuery(trpc.notifications.list.queryOptions())
  // the channel being edited (null: a new one) stays set while its dialog animates closed, so the dialog's title and
  // button do not turn into those of a new one
  const [editing, setEditing] = useState<Channel | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const openDialog = (c: Channel | null) => {
    setEditing(c)
    setDialogOpen(true)
  }
  return (
    <Section
      id={NOTIFICATIONS_SECTION_ID}
      title="Notifications"
      info="Messages to your phone (ntfy, Gotify) or to a webhook when something needs you, such as a deploy that failed or a service that went down."
      actions={
        <Button size="sm" variant="outline" onClick={() => openDialog(null)}>
          <Plus />
          Add channel
        </Button>
      }
    >
      {channels.isPending ? (
        <Loading />
      ) : !channels.data ? (
        <LoadError
          error={channels.error}
          retrying={channels.isFetching}
          onRetry={() => void channels.refetch()}
        />
      ) : channels.data.length === 0 ? (
        <p className="text-muted-foreground text-sm">No channels yet.</p>
      ) : (
        <Card className="py-0">
          <ul className="divide-y">
            {channels.data.map((c) => (
              <ChannelRow key={c.id} c={c} onEdit={() => openDialog(c)} />
            ))}
          </ul>
        </Card>
      )}
      <ChannelDialog existing={editing} open={dialogOpen} onOpenChange={setDialogOpen} />
    </Section>
  )
}

function ChannelRow({ c, onEdit }: { c: Channel; onEdit: () => void }) {
  const id = useId()
  const [deleting, setDeleting] = useState(false)
  // the menu's items open dialogs: they open once the menu has given the focus back to its button, which gets it
  // again when they close
  const menuButton = useRef<HTMLButtonElement>(null)
  const { later, contentProps } = useMenuActions(() => menuButton.current)
  const qc = useQueryClient()
  const toggle = useMutation(
    trpc.notifications.update.mutationOptions({
      // pending until the list says it, or the switch would show the old state in between
      onSuccess: () => qc.invalidateQueries({ queryKey: trpc.notifications.list.queryKey() }),
      onError: (e) => toastError(e),
    }),
  )
  const test = useMutation(
    trpc.notifications.test.mutationOptions({
      onSuccess: (r) => (r.ok ? toast.success(r.message) : toast.error(r.message)),
      onError: (e) => toastError(e),
    }),
  )
  const del = useMutation(
    trpc.notifications.delete.mutationOptions({
      onSuccess: async () => {
        toast.success(`${c.name} deleted`)
        // the row, with the button the focus would go back to, is gone before the dialog closes
        await qc.invalidateQueries({ queryKey: trpc.notifications.list.queryKey() })
        setDeleting(false)
      },
      onError: (e) => toastError(e),
    }),
  )
  const enabled = toggle.isPending ? (toggle.variables.enabled ?? c.enabled) : c.enabled
  return (
    <li className="flex items-center gap-3 px-4 py-2.5 text-sm">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className={cn('min-w-0 break-words font-medium', !enabled && 'text-muted-foreground')}>
            {c.name}
          </span>
          <TonePill tone="muted">{NOTIFICATION_CHANNEL_LABELS[c.type]}</TonePill>
          <span className="min-w-0 break-all font-mono text-muted-foreground text-xs">
            {channelDestination(c)}
          </span>
        </div>
        {c.lastError ? (
          <p id={`${id}-state`} className="flex items-start gap-1.5 text-destructive text-xs">
            <TriangleAlert aria-hidden className="mt-0.5 size-3 shrink-0" />
            <span className="min-w-0 break-words">
              Not delivered: {c.lastError}
              {c.lastSentAt !== null && (
                <span className="block text-muted-foreground">Last sent {timeAgo(c.lastSentAt)}</span>
              )}
            </span>
          </p>
        ) : (
          <p id={`${id}-state`} className="text-muted-foreground text-xs">
            {c.lastSentAt ? `Last sent ${timeAgo(c.lastSentAt)}` : 'Nothing sent yet'}
          </p>
        )}
      </div>
      {test.isPending && <Spinner aria-label="Sending a test message" />}
      <Switch
        checked={enabled}
        aria-label={`Send to ${c.name}`}
        aria-describedby={`${id}-state`}
        onCheckedChange={(on) => !toggle.isPending && toggle.mutate({ id: c.id, enabled: on })}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button ref={menuButton} size="icon-sm" variant="ghost" aria-label={`Actions for ${c.name}`}>
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-max min-w-40" {...contentProps}>
          <DropdownMenuItem disabled={test.isPending} onSelect={() => test.mutate({ id: c.id })}>
            <Send />
            Send test
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => later(onEdit)}>
            <Pencil />
            Edit
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => later(() => setDeleting(true))}>
            <Trash2 />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${c.name}?`}
        description={`Space station sends nothing to ${channelDestination(c)} any more.`}
        confirmLabel="Delete"
        pending={del.isPending}
        onConfirm={() => del.mutate({ id: c.id })}
        focusFallback={() => document.getElementById(sectionTitleId(NOTIFICATIONS_SECTION_ID))}
      />
    </li>
  )
}

/** What each type's fields are called, their format, and what helps only the first time (behind the info button). */
const FIELDS: Record<
  NotificationChannelType,
  { url: string; urlExample: string; urlInfo: string; secret: string; secretInfo: string }
> = {
  ntfy: {
    url: 'Server',
    urlExample: 'https://ntfy.sh',
    urlInfo:
      "ntfy.sh or your own ntfy server. For one on this server, use the server's address: `localhost` is Space station's own container.",
    secret: 'Access token',
    secretInfo:
      "Only for a topic that needs one. Create it in the Account section of ntfy's web app, or with `ntfy token add`. It is stored encrypted and never shown again.",
  },
  gotify: {
    url: 'Server',
    urlExample: 'http://10.0.1.5:8070',
    urlInfo:
      "Your Gotify server. For one on this server, use the server's address: `localhost` is Space station's own container.",
    secret: 'App token',
    secretInfo:
      'Create an application under Apps in Gotify and copy its token. It is stored encrypted and never shown again.',
  },
  webhook: {
    url: 'URL',
    urlExample: 'https://10.0.1.5/hook',
    urlInfo:
      'It gets a POST request with JSON: `event`, `severity`, `title`, `message`, `project`, `service`, `url`, `at` and `instance`. Redirects are not followed.',
    secret: 'Header value',
    secretInfo: 'It is stored encrypted and never shown again.',
  },
}

/** Adds a channel, or edits `existing`. */
function ChannelDialog({
  existing,
  open,
  onOpenChange,
}: {
  existing: Channel | null
  open: boolean
  onOpenChange: (o: boolean) => void
}) {
  const id = useId()
  const [form, setForm] = useState<ChannelForm>(() => channelForm(null))
  const edit = (patch: Partial<ChannelForm>) => setForm((f) => ({ ...f, ...patch }))
  // each field says what is wrong with it once it was left (hooks/use-left-field.ts), or once a button needed it
  const left = {
    name: useLeftField(),
    url: useLeftField(),
    topic: useLeftField(),
    headerName: useLeftField(),
    secret: useLeftField(),
  }
  // the button that needed them: a test goes out without a name
  const [pressed, setPressed] = useState<'test' | 'save' | null>(null)
  // said here, not by the caller: a save whose dialog was closed meanwhile is still made
  const create = useMutation(
    trpc.notifications.create.mutationOptions({ onSuccess: (_r, v) => toast.success(`${v.name} added`) }),
  )
  const update = useMutation(
    trpc.notifications.update.mutationOptions({ onSuccess: () => toast.success('Saved') }),
  )
  const test = useMutation(trpc.notifications.test.mutationOptions())
  const save = existing ? update : create
  useLetGoOnClose(open, save)
  useLetGoOnClose(open, test)
  useForgetOnEdit(save.reset, form, save.isPending)
  const { name: _name, events: _events, ...sentWith } = form
  useForgetOnEdit(test.reset, sentWith)
  // opened by a plain button or a menu item, not a Trigger
  const returnFocus = useReturnFocus()
  useOnOpen(open, () => {
    setForm(channelForm(existing))
    for (const f of Object.values(left)) f.reset()
    setPressed(null)
    create.reset()
    update.reset()
    test.reset()
  })

  const problems = channelProblems(form, existing)
  const { name, events, ...sent } = problems
  const canSend = Object.values(sent).every((p) => p === null)
  const canSave = canSend && !name && !events
  /** What a field says is wrong with it, if it is time to. */
  const said = (field: keyof typeof left): string | null =>
    left[field].left || pressed === 'save' || (pressed === 'test' && field !== 'name')
      ? problems[field]
      : null
  const words = FIELDS[form.type]
  const kept = keepsSecret(form, existing)
  const moved = anotherServer(form, existing)
  // while its value is being replaced, a header name typed anew must not take the field away and bring it back
  const hasHeader = form.type !== 'webhook' || form.headerName.trim() !== '' || form.replacing
  const replaceButton = useRef<HTMLButtonElement>(null)

  const submit = () => {
    setPressed('save')
    if (!canSave || save.isPending) return
    // or what went wrong with an earlier test would stand where this save's error goes
    test.reset()
    const input = {
      name: form.name.trim(),
      events: form.events,
      config: channelConfigInput(form, existing),
    }
    const close = { onSuccess: () => onOpenChange(false) }
    if (existing) update.mutate({ id: existing.id, ...input }, close)
    else create.mutate(input, close)
  }
  const sendTest = () => {
    setPressed('test')
    if (!canSend || test.isPending) return
    test.mutate({
      ...(existing && { id: existing.id }),
      name: form.name.trim() || undefined,
      config: channelConfigInput(form, existing),
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent {...returnFocus} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{existing ? `Edit ${existing.name}` : 'Add channel'}</DialogTitle>
          {/* the dialog's accessible description; on screen the fields say it */}
          <DialogDescription className="sr-only">
            Where Space station sends its messages, and which ones.
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <FieldGroup>
            {/* a saved channel keeps its type: its token belongs to it */}
            {!existing && (
              <Field>
                <FieldLabel htmlFor={`${id}-type`}>Type</FieldLabel>
                <Select
                  value={form.type}
                  onValueChange={(v) => {
                    edit({ type: v as NotificationChannelType })
                    // what was typed is judged anew: another type's address looks different
                    left.url.reset()
                    left.secret.reset()
                    setPressed(null)
                  }}
                >
                  <SelectTrigger id={`${id}-type`} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {notificationChannelTypes.map((t) => (
                      <SelectItem key={t} value={t}>
                        {NOTIFICATION_CHANNEL_LABELS[t]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
            <TextField
              id={`${id}-name`}
              label="Name"
              placeholder="Phone"
              maxLength={CHANNEL_NAME_MAX}
              value={form.name}
              problem={said('name')}
              onBlur={() => form.name !== '' && left.name.onBlur()}
              onChange={(v) => edit({ name: v })}
            />
            <TextField
              id={`${id}-url`}
              label={words.url}
              info={words.urlInfo}
              placeholder={words.urlExample}
              mono
              value={form.url}
              problem={said('url')}
              onBlur={() => form.url !== '' && left.url.onBlur()}
              onChange={(v) => edit({ url: v })}
            />
            {form.type === 'ntfy' && (
              <TextField
                id={`${id}-topic`}
                label="Topic"
                info="The topic your phone subscribes to. On ntfy.sh anyone who knows its name can read it, so pick one that is hard to guess."
                placeholder="space-station-x7k2"
                mono
                value={form.topic}
                problem={said('topic')}
                onBlur={() => form.topic !== '' && left.topic.onBlur()}
                onChange={(v) => edit({ topic: v })}
              />
            )}
            {form.type === 'webhook' && (
              <TextField
                id={`${id}-header`}
                label="Header (optional)"
                info="A header with a secret, by which the receiver knows that a request comes from Space station."
                placeholder="X-Webhook-Secret"
                mono
                value={form.headerName}
                problem={said('headerName')}
                onBlur={() => form.headerName !== '' && left.headerName.onBlur()}
                onChange={(v) => edit({ headerName: v })}
              />
            )}
            {hasHeader &&
              (kept ? (
                <div className="flex items-center gap-2 text-sm">
                  <span className="font-medium">{words.secret}</span>
                  <span className="text-muted-foreground">Set</span>
                  <Button
                    ref={replaceButton}
                    type="button"
                    size="sm"
                    variant="outline"
                    className="ml-auto"
                    aria-label={`Replace ${words.secret.toLowerCase()}`}
                    onClick={() => {
                      left.secret.reset()
                      edit({ replacing: true })
                    }}
                  >
                    Replace
                  </Button>
                </div>
              ) : (
                <TextField
                  id={`${id}-secret`}
                  label={form.type === 'ntfy' ? `${words.secret} (optional)` : words.secret}
                  info={words.secretInfo}
                  password
                  mono
                  // Replace took the button that had the focus away
                  autoFocus={form.replacing}
                  value={form.secret}
                  problem={said('secret')}
                  hint={
                    moved
                      ? `The stored one is only sent to ${channelOrigin(existing?.url ?? '')}. Enter it again${form.type === 'ntfy' ? ', or leave it empty to send without one' : ''}.`
                      : form.replacing && form.type === 'ntfy'
                        ? 'Leave it empty to remove the token.'
                        : undefined
                  }
                  onBlur={() => form.secret !== '' && left.secret.onBlur()}
                  onChange={(v) => edit({ secret: v })}
                >
                  {form.replacing && !moved && (
                    <Button
                      type="button"
                      variant="ghost"
                      aria-label={`Keep the current ${words.secret.toLowerCase()}`}
                      onClick={() => {
                        // this button goes with the field: the focus goes to the one that takes its place
                        flushSync(() =>
                          edit({
                            replacing: false,
                            secret: '',
                            // the value it keeps belongs to a header
                            headerName: form.headerName.trim()
                              ? form.headerName
                              : (existing?.headerName ?? ''),
                          }),
                        )
                        replaceButton.current?.focus()
                      }}
                    >
                      Cancel
                    </Button>
                  )}
                </TextField>
              ))}
            <FieldSet className="gap-3">
              <FieldLegend variant="label">Tell me when</FieldLegend>
              {notificationEvents.map((event) => (
                <div key={event} className="flex items-center gap-2.5">
                  <Checkbox
                    id={`${id}-${event}`}
                    checked={form.events.includes(event)}
                    onCheckedChange={(on) =>
                      edit({
                        events: notificationEvents.filter((e) =>
                          e === event ? on === true : form.events.includes(e),
                        ),
                      })
                    }
                  />
                  <Label htmlFor={`${id}-${event}`} className="font-normal">
                    {NOTIFICATION_EVENT_LABELS[event]}
                  </Label>
                </div>
              ))}
              {problems.events && <FieldError>{problems.events}</FieldError>}
            </FieldSet>
          </FieldGroup>
          {/* the region is there before its text, or a screen reader may not say it: empty, it takes no room */}
          <div role="status">
            {test.data && (
              <p
                className={cn(
                  'mt-5 flex items-start gap-1.5 text-sm',
                  test.data.ok ? 'text-success' : 'text-destructive',
                )}
              >
                {test.data.ok ? (
                  <CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0" />
                ) : (
                  <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
                )}
                <span className="min-w-0 break-words">{test.data.message}</span>
              </p>
            )}
          </div>
          {(test.error ?? save.error) && (
            <FieldError className="mt-5 whitespace-pre-line">
              {errorMessage(test.error ?? save.error)}
            </FieldError>
          )}
          <DialogFooter className="mt-6">
            <Button
              type="button"
              variant="outline"
              className="sm:mr-auto"
              aria-disabled={test.isPending || undefined}
              onClick={sendTest}
            >
              {test.isPending ? <Spinner /> : <Send />}
              Send test
            </Button>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={save.isPending || (pressed === 'save' && !canSave)}>
              {save.isPending && <Spinner />}
              {existing ? 'Save' : 'Add'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** A text field of the dialog: its label (with an info button when `info` says more), and what is wrong with it. */
function TextField({
  id,
  label,
  info,
  placeholder,
  value,
  problem,
  hint,
  mono,
  password,
  autoFocus,
  maxLength,
  onChange,
  onBlur,
  children,
}: {
  id: string
  label: string
  info?: string
  placeholder?: string
  value: string
  problem: string | null
  hint?: string
  mono?: boolean
  password?: boolean
  autoFocus?: boolean
  maxLength?: number
  onChange: (v: string) => void
  onBlur: () => void
  children?: ReactNode
}) {
  const described = [problem && `${id}-problem`, hint && `${id}-hint`, info && `${id}-info`]
  return (
    <Field data-invalid={!!problem}>
      {info ? (
        <LabelInfo htmlFor={id} label={label} info={info} descriptionId={`${id}-info`} />
      ) : (
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
      )}
      <div className="flex gap-2">
        <Input
          id={id}
          type={password ? 'password' : 'text'}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          autoFocus={autoFocus}
          className={mono ? 'font-mono' : undefined}
          placeholder={placeholder}
          maxLength={maxLength}
          value={value}
          aria-invalid={!!problem}
          aria-describedby={described.filter(Boolean).join(' ') || undefined}
          onBlur={onBlur}
          onChange={(e) => onChange(e.target.value)}
        />
        {children}
      </div>
      {hint && <FieldDescription id={`${id}-hint`}>{hint}</FieldDescription>}
      {problem && <FieldError id={`${id}-problem`}>{problem}</FieldError>}
    </Field>
  )
}
