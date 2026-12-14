import {
  BUILTIN_VARIABLES,
  ENV_KEY_MAX,
  LOOSE_ENV_KEY_RE,
  parseDotenv,
  RESERVED_ENV_KEY,
} from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Braces,
  Eye,
  EyeOff,
  FileCode,
  Hammer,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  Trash2,
  TriangleAlert,
  Undo2,
  WandSparkles,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog, CopyButton, Loading, randomSecret } from '@/components/common'
import { Alert, AlertDescription } from '@/components/ui/alert'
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
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useReportUnstaged } from '@/features/unstaged-edits'
import {
  ReferenceTextarea,
  referenceSources,
  useVariableSuggestions,
  VariableNameInput,
} from '@/features/variable-suggest'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { plural } from '@/lib/format'
import { toastError } from '@/lib/toast-error'
import { errorCode, errorMessage, type RouterInputs, type RouterOutputs, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { dotenvKeyAt } from '@/lib/variable-suggest'

export type VariableTarget = RouterInputs['variables']['list']['target']
type Row = RouterOutputs['variables']['list'][number]
type RawSnapshot = RouterOutputs['variables']['raw']
/** Where the suggestions come from: the project (variables.suggestions) and the service the variables are of. */
interface SuggestContext {
  projectId: string | undefined
  self: string | undefined
  /** The server-wide variables: saved at once rather than staged, and they reference only each other. */
  inGlobal: boolean
}

const STATE_STYLE: Record<NonNullable<Row['state']>, { label: string; className: string }> = {
  added: { label: 'added', className: 'bg-success/12 text-success' },
  changed: { label: 'changed', className: 'bg-staged/15 text-staged' },
  removed: { label: 'removed', className: 'bg-destructive/12 text-destructive' },
}

export function VariablesEditor({
  target,
  service,
  buildArgs = false,
  disabled,
}: {
  target: VariableTarget
  /**
   * For a service's variables: its project, whose shared variables and services a reference can name, and its slug,
   * which a reference does not need (`${{KEY}}` names its own variables). A shared target names its project itself.
   */
  service?: { projectId: string; slug: string }
  buildArgs?: boolean
  disabled?: string
}) {
  const list = useQuery({ ...trpc.variables.list.queryOptions({ target }), enabled: !disabled })
  const [raw, setRaw] = useState(false)
  // the row stays set while the dialog closes, so its exit animation keeps the title and fields it had
  const [editing, setEditing] = useState<Row | 'new' | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const edit = (r: Row | 'new') => {
    setEditing(r)
    setDialogOpen(true)
  }

  if (disabled)
    return (
      <p className="rounded-lg border border-dashed p-8 text-center text-muted-foreground text-sm">
        {disabled}
      </p>
    )
  if (list.isPending) return <Loading />
  if (list.error) return <p className="text-destructive text-sm">{errorMessage(list.error)}</p>

  const rows = list.data
  const live = rows.filter((r) => r.state !== 'removed').length
  // a key staged for removal can be added again, as the server allows
  const existing = rows.filter((r) => r.state !== 'removed').map((r) => r.key)
  const suggest = {
    projectId: target.kind === 'shared' ? target.projectId : service?.projectId,
    self: service?.slug,
    inGlobal: target.kind === 'global',
  }
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground text-sm">{plural(live, 'variable')}</span>
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant={raw ? 'secondary' : 'outline'} onClick={() => setRaw((r) => !r)}>
            <FileCode />
            {raw ? 'Table' : 'Raw editor'}
          </Button>
          {!raw && (
            <Button size="sm" onClick={() => edit('new')}>
              <Plus />
              New variable
            </Button>
          )}
        </div>
      </div>

      {raw ? (
        <RawEditor target={target} suggest={suggest} onDone={() => setRaw(false)} />
      ) : rows.length === 0 ? (
        <div className="rounded-lg border border-dashed p-10 text-center">
          <Braces className="mx-auto mb-2 size-5 text-muted-foreground" />
          <p className="text-muted-foreground text-sm">
            No variables yet. Add them one by one or paste a .env file in the raw editor.
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border">
          <table className="w-full table-fixed text-sm">
            <tbody className="divide-y">
              {rows.map((r) => (
                <VariableRow
                  key={r.key}
                  row={r}
                  target={target}
                  loadedAt={list.dataUpdatedAt}
                  onEdit={() => edit(r)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      <ReferenceHelp target={target} />
      <VariableDialog
        target={target}
        row={editing === 'new' ? null : editing}
        open={dialogOpen}
        buildArgs={buildArgs}
        existing={existing}
        suggest={suggest}
        onOpenChange={setDialogOpen}
      />
    </div>
  )
}

function VariableRow({
  row,
  target,
  loadedAt,
  onEdit,
}: {
  row: Row
  target: VariableTarget
  /** When the list was last fetched: a revealed value only belongs to the list it was revealed in. */
  loadedAt: number
  onEdit: () => void
}) {
  // the list never says whether a secret's value changed (an edit, a discard, another tab), so a reveal
  // is dropped as soon as the list is fetched again rather than showing and copying an old value
  const [shown, setShown] = useState<{ value: string; at: number } | null>(null)
  const reveal = useMutation(trpc.variables.reveal.mutationOptions({ onError: (e) => toastError(e) }))
  const qc = useQueryClient()
  // a server-wide variable is removed at once, with no staged state to undo: asked first
  const [confirming, setConfirming] = useState(false)
  const global = target.kind === 'global'
  // pending until the list shows the new state, so the button cannot be clicked again on the old row
  const refetch = () => qc.invalidateQueries({ queryKey: trpc.variables.list.queryKey({ target }) })
  const remove = useMutation(
    trpc.variables.remove.mutationOptions({
      onSuccess: async () => {
        await refetch()
        if (global) {
          setConfirming(false)
          toast.success(`${row.key} removed`)
        }
      },
      onError: (e) => toastError(e),
    }),
  )
  const restore = useMutation(
    trpc.variables.restore.mutationOptions({
      onSuccess: refetch,
      onError: (e) => toastError(e),
    }),
  )
  const busy = remove.isPending || restore.isPending
  const removed = row.state === 'removed'
  const revealed = shown && shown.at === loadedAt && row.secret && !removed ? shown.value : null
  const value = row.secret ? revealed : row.value
  return (
    <tr className={cn('group hover:bg-muted/30', removed && 'opacity-60')}>
      <td className="w-[38%] py-2 pr-2 pl-4 align-top">
        <div className="flex items-center gap-1.5">
          <span
            className={cn('truncate font-medium font-mono text-[13px]', removed && 'line-through')}
            title={row.key}
          >
            {row.key}
          </span>
          {row.secret && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Lock className="size-3 shrink-0 text-muted-foreground" />
              </TooltipTrigger>
              <TooltipContent>Secret: hidden in the UI, redacted from logs</TooltipContent>
            </Tooltip>
          )}
          {row.buildArg && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Hammer className="size-3 shrink-0 text-muted-foreground" />
              </TooltipTrigger>
              <TooltipContent>Also passed to the image build</TooltipContent>
            </Tooltip>
          )}
          {!row.portable && (
            <Tooltip>
              <TooltipTrigger asChild>
                <TriangleAlert className="size-3 shrink-0 text-warning" />
              </TooltipTrigger>
              <TooltipContent className="max-w-xs">
                Unusual name: shells and some tools cannot read it, but Docker passes it fine
              </TooltipContent>
            </Tooltip>
          )}
          {row.state && (
            <span
              className={cn(
                'rounded px-1.5 py-px text-[10px] uppercase tracking-wide',
                STATE_STYLE[row.state].className,
              )}
            >
              {STATE_STYLE[row.state].label}
            </span>
          )}
        </div>
      </td>
      <td className="py-2 pr-2 align-top">
        <div className="flex min-w-0 items-start gap-1">
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-[13px] text-muted-foreground">
            {row.secret && revealed === null ? (
              '••••••••••••'
            ) : value === '' ? (
              <span className="italic opacity-60">empty</span>
            ) : (
              <ValueText value={value ?? ''} />
            )}
          </span>
          {row.secret && !removed && (
            <Button
              size="icon-xs"
              variant="ghost"
              className="text-muted-foreground"
              disabled={reveal.isPending}
              onClick={() => {
                if (revealed !== null) setShown(null)
                else {
                  const at = loadedAt
                  reveal.mutate(
                    { target, key: row.key },
                    { onSuccess: (r) => setShown({ value: r.value, at }) },
                  )
                }
              }}
              title={revealed === null ? 'Reveal (recorded in the audit log)' : 'Hide'}
              aria-label={`${revealed === null ? 'Reveal' : 'Hide'} ${row.key}`}
            >
              {revealed === null ? <Eye /> : <EyeOff />}
            </Button>
          )}
          {value !== null && value !== undefined && (
            <CopyButton
              value={value}
              label={`Copy the value of ${row.key}`}
              className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            />
          )}
        </div>
      </td>
      <td className="w-20 py-2 pr-3 text-right align-top">
        {removed ? (
          <Button
            size="icon-xs"
            variant="ghost"
            title="Undo removal"
            aria-label={`Undo removal of ${row.key}`}
            disabled={busy}
            onClick={() => restore.mutate({ target, key: row.key })}
          >
            <Undo2 />
          </Button>
        ) : (
          <span className="inline-flex opacity-60 group-hover:opacity-100">
            <Button
              size="icon-xs"
              variant="ghost"
              title="Edit"
              aria-label={`Edit ${row.key}`}
              onClick={onEdit}
            >
              <Pencil />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              title="Remove"
              aria-label={`Remove ${row.key}`}
              disabled={busy}
              onClick={() => (global ? setConfirming(true) : remove.mutate({ target, key: row.key }))}
            >
              <Trash2 />
            </Button>
          </span>
        )}
        {global && (
          <ConfirmDialog
            open={confirming}
            onOpenChange={setConfirming}
            title={`Remove ${row.key}?`}
            description={
              row.secret
                ? 'It is removed at once, for every project. Its value is secret, so it cannot be read back.'
                : 'It is removed at once, for every project.'
            }
            confirmLabel="Remove"
            pending={remove.isPending}
            onConfirm={() => remove.mutate({ target, key: row.key })}
          />
        )}
      </td>
    </tr>
  )
}

/** Highlights ${{ references }} inside a value. */
function ValueText({ value }: { value: string }) {
  const parts = value.split(/(\$\{\{\s*[A-Za-z0-9_.-]+\s*\}\})/g)
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('${{') ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: static split of one value
          <span key={i} className="rounded bg-primary/15 px-0.5 text-primary">
            {p}
          </span>
        ) : (
          p
        ),
      )}
    </>
  )
}

function VariableDialog({
  target,
  row,
  open,
  buildArgs,
  existing,
  suggest,
  onOpenChange,
}: {
  target: VariableTarget
  row: Row | null
  open: boolean
  buildArgs: boolean
  existing: string[]
  suggest: SuggestContext
  onOpenChange: (o: boolean) => void
}) {
  const [key, setKey] = useState('')
  const [value, setValue] = useState('')
  const [secret, setSecret] = useState(false)
  const [buildArg, setBuildArg] = useState(false)
  const [keepSecret, setKeepSecret] = useState(false)
  // an existing variable keeps its value unless the user types (or generates) a new one
  const [valueTouched, setValueTouched] = useState(false)
  // opened by plain buttons (New variable, a row's edit), not a trigger: closing it sends the focus back to that one
  const returnFocus = useReturnFocus()
  const suggestions = useVariableSuggestions(suggest.projectId, open)

  useEffect(() => {
    if (!open) return
    setKey(row?.key ?? '')
    setValue(row?.value ?? '')
    setSecret(row?.secret ?? false)
    setBuildArg(row?.buildArg ?? false)
    setKeepSecret(!!row?.secret)
    setValueTouched(false)
  }, [open, row])

  const upsert = useMutation(
    trpc.variables.upsert.mutationOptions({
      onSuccess: () => {
        toast.success(
          suggest.inGlobal ? 'Variable saved' : row ? 'Variable staged' : 'Variable added (staged)',
        )
        onOpenChange(false)
      },
    }),
  )
  const keyProblem = !LOOSE_ENV_KEY_RE.test(key)
    ? 'Start with a letter or _, then letters, digits, _ . or -'
    : key.length > ENV_KEY_MAX
      ? `Use at most ${ENV_KEY_MAX} characters`
      : key === RESERVED_ENV_KEY
        ? `${key} is a reserved name`
        : null
  const keyOk = keyProblem === null
  // only while open: once saved, the list has the key, and the closing dialog would flash "already exists"
  const duplicate = open && key !== row?.key && existing.includes(key)
  // a secret's value never reaches the browser: making it plain needs the value typed in again
  const needsValue = !!row?.secret && !secret && value === ''
  const submit = () => {
    if (!keyOk || duplicate || needsValue) return
    upsert.mutate({
      target,
      key,
      previousKey: row && row.key !== key ? row.key : undefined,
      value: row && !valueTouched ? undefined : value,
      secret,
      buildArg,
    })
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" {...returnFocus}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <DialogHeader>
            <DialogTitle>{row ? `Edit ${row.key}` : 'New variable'}</DialogTitle>
            <DialogDescription>
              {suggest.inGlobal
                ? 'Saved at once. Services that reference it get the new value on their next deploy.'
                : 'Changes are staged and reach the container on the next deploy.'}
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-5">
            <Field data-invalid={!!key && (!keyOk || duplicate)}>
              <FieldLabel htmlFor="var-key">Name</FieldLabel>
              <VariableNameInput
                id="var-key"
                autoFocus={!row}
                value={key}
                onValueChange={(v) => setKey(v.replace(/\s/g, '_'))}
                names={suggestions.data?.names}
                existing={existing}
                invalid={!!key && (!keyOk || duplicate)}
              />
              {duplicate && <FieldError>{key} already exists</FieldError>}
              {key && keyProblem && <FieldError>{keyProblem}</FieldError>}
            </Field>
            <Field>
              <div className="flex items-center justify-between">
                <FieldLabel htmlFor="var-value">Value</FieldLabel>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setValue(randomSecret())
                    setValueTouched(true)
                    setKeepSecret(false)
                    setSecret(true)
                  }}
                >
                  <WandSparkles />
                  Generate secret
                </Button>
              </div>
              {keepSecret ? (
                <div className="flex items-center justify-between rounded-lg border border-dashed px-3 py-2 text-muted-foreground text-sm">
                  <span className="inline-flex items-center gap-1.5">
                    <KeyRound className="size-3.5" />
                    The current secret value is kept
                  </span>
                  <Button type="button" size="xs" variant="outline" onClick={() => setKeepSecret(false)}>
                    Replace
                  </Button>
                </div>
              ) : (
                <ReferenceTextarea
                  id="var-value"
                  autoFocus={!!row}
                  rows={value.includes('\n') ? 6 : 2}
                  className="font-mono text-[13px]"
                  value={value}
                  placeholder={'postgres://${{db.USER}}@${{db.SPACE_STATION_PRIVATE_DOMAIN}}/app'}
                  // `${{KEY}}` names another variable of the same ones; never the one edited, which would be circular
                  sources={referenceSources(suggestions.data, {
                    own: existing,
                    self: suggest.self,
                    inGlobal: suggest.inGlobal,
                    editing: [key, row?.key],
                  })}
                  onValueChange={(v) => {
                    setValue(v)
                    setValueTouched(true)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit()
                  }}
                />
              )}
              {needsValue && <FieldError>Enter the value to turn a secret into a plain variable</FieldError>}
              <FieldDescription>
                Any characters work, including $, #, quotes and newlines. Nothing is interpolated except{' '}
                {'${{ }}'} references.
              </FieldDescription>
            </Field>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="var-secret">Secret</FieldLabel>
                <FieldDescription>
                  Hidden in the UI and redacted from logs. Revealing it is recorded.
                </FieldDescription>
              </FieldContent>
              <Switch
                id="var-secret"
                checked={secret}
                onCheckedChange={(v) => {
                  setSecret(v)
                  if (!v && keepSecret) setKeepSecret(false)
                }}
              />
            </Field>
            {buildArgs && (
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldLabel htmlFor="var-build">Available at build time</FieldLabel>
                  <FieldDescription>
                    Passed to the Docker build as --build-arg (secrets as --secret).
                  </FieldDescription>
                </FieldContent>
                <Switch id="var-build" checked={buildArg} onCheckedChange={setBuildArg} />
              </Field>
            )}
            {upsert.error && (
              <FieldError className="whitespace-pre-line">{errorMessage(upsert.error)}</FieldError>
            )}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!keyOk || duplicate || needsValue || upsert.isPending}>
              {upsert.isPending && <Spinner />}
              {suggest.inGlobal ? (row ? 'Save' : 'Add variable') : row ? 'Stage change' : 'Add variable'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function RawEditor({
  target,
  suggest,
  onDone,
}: {
  target: VariableTarget
  suggest: SuggestContext
  onDone: () => void
}) {
  const raw = useQuery({
    ...trpc.variables.raw.queryOptions({ target }),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  })
  const suggestions = useVariableSuggestions(suggest.projectId, true)
  // the snapshot the text was loaded from: saving sends its base, and the server refuses a stale one
  const [loaded, setLoaded] = useState<RawSnapshot | null>(null)
  const [text, setText] = useState<string | null>(null)
  // in the service sheet, a pasted .env file not staged yet marks the Environment tab and is asked about before the
  // sheet closes and throws it away
  useReportUnstaged('Raw editor', loaded !== null && text !== null && text !== loaded.text)
  const save = useMutation(
    trpc.variables.saveRaw.mutationOptions({
      onSuccess: (r) => {
        toast.success(`${plural(r.count, 'variable')} ${suggest.inGlobal ? 'saved' : 'staged'}`)
        onDone()
      },
      // refused as stale: fetch the current snapshot, so the Reload notice shows even without live updates
      onError: (e) => {
        if (errorCode(e) === 'CONFLICT') void raw.refetch()
      },
    }),
  )
  const reload = (data: RawSnapshot) => {
    setLoaded(data)
    setText(data.text)
    save.reset()
  }
  // live updates refetch the snapshot: follow it while nothing is edited, otherwise say so (below)
  useEffect(() => {
    if (raw.data && (loaded === null || (raw.data.base !== loaded.base && text === loaded.text))) {
      setLoaded(raw.data)
      setText(raw.data.text)
    }
  }, [raw.data, loaded, text])
  if (raw.isPending || loaded === null || text === null) return <Loading />
  const parsed = parseDotenv(text)
  const changedElsewhere = raw.data !== undefined && raw.data.base !== loaded.base
  const canSave = parsed.errors.length === 0 && !changedElsewhere && !save.isPending
  const submit = () => {
    if (canSave) save.mutate({ target, text, base: loaded.base })
  }
  return (
    <div className="space-y-3">
      {changedElsewhere && raw.data && (
        <Alert variant="warning">
          <TriangleAlert />
          <AlertDescription>
            <p>
              The variables changed elsewhere since you opened the editor. Staging this text would undo those
              changes. Reload to start from the current variables (your edits here are lost).
            </p>
            <Button size="xs" variant="outline" onClick={() => raw.data && reload(raw.data)}>
              Reload
            </Button>
          </AlertDescription>
        </Alert>
      )}
      <ReferenceTextarea
        className="min-h-72 font-mono text-[13px] leading-relaxed"
        aria-label="Raw .env text"
        value={text}
        onValueChange={setText}
        // `${{KEY}}` names a variable of the text, or a secret it leaves out, but not the one whose value it is in
        sources={referenceSources(suggestions.data, {
          own: [...new Set([...parsed.entries.map((e) => e.key), ...loaded.secrets])],
          self: suggest.self,
          inGlobal: suggest.inGlobal,
        })}
        editingAt={(t, open) => [dotenvKeyAt(t, open)]}
        placeholder={'# paste a .env file\nAPI_URL=https://example.com\nGREETING="hello # not a comment"'}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit()
        }}
      />
      {loaded.secrets.length > 0 && (
        <p className="text-muted-foreground text-xs">
          {plural(loaded.secrets.length, 'secret')} not shown and kept as they are:{' '}
          <span className="font-mono">{loaded.secrets.join(', ')}</span>. Adding one of them here replaces its
          value and it stays secret (make it a plain variable in its edit dialog).
        </p>
      )}
      {parsed.errors.length > 0 && (
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertDescription>
            {parsed.errors.slice(0, 5).map((e) => (
              <div key={e.line}>
                Line {e.line}: {e.message}
              </div>
            ))}
          </AlertDescription>
        </Alert>
      )}
      {save.error && (
        <p className="whitespace-pre-line text-destructive text-sm">{errorMessage(save.error)}</p>
      )}
      <div className="flex items-center justify-end gap-2">
        <span className="mr-auto text-muted-foreground text-xs">
          {plural(parsed.entries.length, 'variable')} · lines without = are errors · removing a line removes
          the variable
        </span>
        <Button variant="outline" size="sm" onClick={onDone}>
          Cancel
        </Button>
        <Button size="sm" disabled={!canSave} onClick={submit}>
          {save.isPending && <Spinner />}
          {suggest.inGlobal ? 'Save variables' : 'Stage variables'}
        </Button>
      </div>
    </div>
  )
}

function ReferenceHelp({ target }: { target: VariableTarget }) {
  if (target.kind === 'global')
    return (
      <details className="group rounded-lg border bg-card/40 px-4 py-3 text-sm">
        <summary className="cursor-pointer select-none text-muted-foreground marker:text-muted-foreground/60">
          Use them in a service
        </summary>
        <div className="mt-3 space-y-2 text-muted-foreground text-xs leading-relaxed">
          <p>
            Set a variable of a service, or a shared variable of a project, to{' '}
            <code className="text-primary">{'${{global.TZ}}'}</code>. A value here can reference another one
            here as <code className="text-primary">{'${{KEY}}'}</code>, but nothing of a project.
          </p>
          <p>
            Saving does not restart anything: each service that references a changed variable shows as a
            pending redeploy in its project, and gets the new value when that is applied.
          </p>
        </div>
      </details>
    )
  return (
    <details className="group rounded-lg border bg-card/40 px-4 py-3 text-sm">
      <summary className="cursor-pointer select-none text-muted-foreground marker:text-muted-foreground/60">
        Reference other variables
      </summary>
      <div className="mt-3 space-y-2 text-muted-foreground text-xs leading-relaxed">
        <p>
          <code className="text-primary">{'${{global.KEY}}'}</code> a server-wide variable (Settings →
          Variables) · <code className="text-primary">{'${{shared.KEY}}'}</code> a shared variable of this
          project · <code className="text-primary">{'${{db.KEY}}'}</code> a variable of the service{' '}
          <span className="font-mono">db</span> · <code className="text-primary">{'${{KEY}}'}</code>{' '}
          {target.kind === 'shared' ? 'another shared variable' : 'another variable of this service'}.
        </p>
        <p>References resolve when deploying. Services that reference others deploy after them.</p>
        <ul className="grid gap-1 sm:grid-cols-2">
          {Object.entries(BUILTIN_VARIABLES).map(([k, v]) => (
            <li key={k}>
              <code className="text-foreground/80">{k}</code> {v}
            </li>
          ))}
        </ul>
      </div>
    </details>
  )
}
