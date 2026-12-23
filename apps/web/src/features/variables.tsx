/**
 * The variables editor: a table of variables with an edit dialog, and a raw .env view of them all.
 *
 * The parts that show them (`VariablesPanel`, `VariableRowView`, `VariableDialog`, `RawEditorView`) take rows, words
 * and callbacks that return promises, and know nothing of where the variables are kept. Two editors put them
 * together:
 * - `VariablesEditor`, for variables the server keeps (a service's, a project's shared ones, the server-wide ones):
 *   each change is a call (staged, or saved at once for the server-wide ones), a secret's value is never in the
 *   browser unless revealed (an audited call), and the raw editor saves its text against the snapshot it loaded.
 *   Text not saved yet holds the Table button back: Cancel is what drops it.
 * - `DraftVariablesEditor`, for the New service dialog: nothing is stored until the service is staged, so every value
 *   is in the browser and the raw view is live (lib/draft-variables.ts has its rules).
 */
import { BUILTIN_VARIABLES, type DotenvError, hasReferences, parseDotenv } from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Eye,
  EyeOff,
  FileCode,
  Hammer,
  Lock,
  Pencil,
  Plus,
  Trash2,
  TriangleAlert,
  Undo2,
  WandSparkles,
} from 'lucide-react'
import { type ReactNode, type Ref, useCallback, useEffect, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  BlockedButton,
  ConfirmDialog,
  CopyButton,
  CopyLaterButton,
  EmptyHint,
  InfoTip,
  LabelInfo,
  Loading,
  randomSecret,
} from '@/components/common'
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
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { ReferenceText, type Resolutions, useResolvedReferences } from '@/features/reference-text'
import { useReportUnstaged } from '@/features/unstaged-edits'
import {
  ReferenceTextarea,
  referenceSources,
  useVariableSuggestions,
  VariableNameInput,
} from '@/features/variable-suggest'
import { useForgetOnEdit } from '@/hooks/use-forget-on-edit'
import { useReturnFocus } from '@/hooks/use-return-focus'
import {
  closeRaw,
  editRaw,
  openRaw,
  portableKey,
  rawErrors,
  removeDraft,
  secretFromName,
  upsertDraft,
  type VariablesDraft,
  variableKeyProblem,
} from '@/lib/draft-variables'
import { plural } from '@/lib/format'
import { draftResolveTarget, referenceNames, referenceText } from '@/lib/resolved-references'
import { toastError } from '@/lib/toast-error'
import { errorCode, errorMessage, type RouterInputs, type RouterOutputs, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { dotenvKeyAt, type ReferenceSources } from '@/lib/variable-suggest'

export type VariableTarget = RouterInputs['variables']['list']['target']
type Row = RouterOutputs['variables']['list'][number]
type RawSnapshot = RouterOutputs['variables']['raw']

/** A row of the table, from the server's list or from a draft. */
export interface VariableRowData {
  key: string
  /** null: a secret whose value the browser does not have. */
  value: string | null
  secret: boolean
  buildArg: boolean
  /** Whether shells and most tools can read the name; Docker passes the others as well. */
  portable: boolean
  /** The staged state, for variables that are staged; none for the server-wide ones and for drafts. */
  state?: Row['state']
}

/** What the variable dialog asks to save. `value` undefined: an existing variable keeps the value it has. */
export interface VariableSubmit {
  key: string
  previousKey?: string
  value?: string
  secret: boolean
  buildArg: boolean
}

/** Where the suggestions come from: the project (variables.suggestions) and the service the variables are of. */
interface SuggestContext {
  projectId: string | undefined
  self: string | undefined
  /** The server-wide variables: saved at once rather than staged, and they reference only each other. */
  inGlobal: boolean
}

type ReferenceScope = 'service' | 'shared' | 'global'

const STATE_STYLE: Record<NonNullable<Row['state']>, { label: string; className: string }> = {
  added: { label: 'added', className: 'bg-success/12 text-success' },
  changed: { label: 'changed', className: 'bg-staged/15 text-staged' },
  removed: { label: 'removed', className: 'bg-destructive/12 text-destructive' },
}

const BUILTINS = Object.keys(BUILTIN_VARIABLES)
  .map((k) => `\`${k}\``)
  .join(', ')

/** What a value can reference, for the info button beside the count. */
function referencesInfo(scope: ReferenceScope): string {
  if (scope === 'global')
    return 'A value here can name another one here as `${{KEY}}`, but nothing of a project. Saving restarts nothing: each service that references a changed variable shows as a pending redeploy in its project.'
  const own = scope === 'shared' ? 'another shared variable' : 'another variable of this service'
  return `A value can reference \`\${{KEY}}\` ${own}, \`\${{shared.KEY}}\` a shared variable of the project, \`\${{db.KEY}}\` a variable of the service db, \`\${{global.KEY}}\` a server-wide variable, and the built-ins ${BUILTINS}. References resolve when deploying; services that reference others deploy after them.`
}

const EMPTY = 'No variables yet. Add one, or paste a .env file in the raw editor.'

// ── The parts that show variables ───────────────────────────────────────────

/**
 * The editor's frame: the count with what a value can reference, the Raw editor / Table switch and New variable,
 * then the table or the raw view (`children`). `rawBlocked`: why the table cannot come back yet. `ref`: its frame, for
 * finding a row's buttons (`editButton`).
 */
export function VariablesPanel({
  ref,
  count,
  scope,
  raw,
  rawBlocked = null,
  onToggleRaw,
  onNew,
  children,
}: {
  count: number
  scope: ReferenceScope
  raw: boolean
  rawBlocked?: string | null
  onToggleRaw: () => void
  onNew: () => void
  children: ReactNode
  ref?: Ref<HTMLDivElement>
}) {
  return (
    <div ref={ref} className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground text-sm">{plural(count, 'variable')}</span>
        <InfoTip label="About references" text={referencesInfo(scope)} />
        <div className="ml-auto flex gap-2">
          <BlockedButton
            size="sm"
            variant={raw ? 'secondary' : 'outline'}
            blocked={raw ? rawBlocked : null}
            onClick={onToggleRaw}
          >
            <FileCode />
            {raw ? 'Table' : 'Raw editor'}
          </BlockedButton>
          {!raw && (
            <Button size="sm" onClick={onNew}>
              <Plus />
              New variable
            </Button>
          )}
        </div>
      </div>
      {children}
    </div>
  )
}

/** A row's Edit button inside a panel (`VariablesPanel`'s ref), found by the name it is labelled with. */
function editButton(panel: HTMLElement | null, key: string): HTMLElement | null {
  return panel?.querySelector<HTMLElement>(`button[aria-label="Edit ${CSS.escape(key)}"]`) ?? null
}

/** The rows, or the one-line empty state. `className` bounds it where it must not grow (it scrolls then). */
function VariablesTable({
  children,
  empty,
  className,
}: {
  children: ReactNode
  empty: boolean
  className?: string
}) {
  if (empty) return <EmptyHint>{EMPTY}</EmptyHint>
  return (
    <div className={cn('overflow-hidden rounded-lg border', className)}>
      <table className="w-full table-fixed text-sm">
        <tbody className="divide-y">{children}</tbody>
      </table>
    </div>
  )
}

/**
 * One variable: its name with its flags and staged state, its value (a secret's masked unless `shown`), and its
 * actions, named after it. `onToggleShown` absent: no reveal button. A removed row offers only Undo removal.
 */
export function VariableRowView({
  row,
  shown,
  onToggleShown,
  copySecret,
  copyResetKey,
  resolved,
  revealTitle,
  revealPending = false,
  busy = false,
  onEdit,
  onRemove,
  onRestore,
  children,
}: {
  row: VariableRowData
  /** A secret's value while it is shown; null while hidden. */
  shown: string | null
  onToggleShown?: () => void
  /** Fetches a hidden secret's value for its Copy button, which copies it without showing it. */
  copySecret?: () => Promise<string>
  /** A change drops a value the Copy button holds for a second click (the list it came from was fetched again). */
  copyResetKey?: unknown
  /** What the references in the value resolve to, shown on hover. */
  resolved?: Resolutions
  /** The reveal button's tooltip: what revealing does besides showing. */
  revealTitle: string
  revealPending?: boolean
  busy?: boolean
  onEdit: () => void
  onRemove: () => void
  onRestore?: () => void
  /** A confirmation dialog of the row's own. */
  children?: ReactNode
}) {
  const removed = row.state === 'removed'
  const revealed = row.secret && !removed ? shown : null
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
              <ReferenceText value={value ?? ''} resolved={resolved} />
            )}
          </span>
          {row.secret && !removed && onToggleShown && (
            <Button
              size="icon-xs"
              variant="ghost"
              className="text-muted-foreground"
              disabled={revealPending}
              onClick={onToggleShown}
              title={revealed === null ? revealTitle : 'Hide'}
              aria-label={`${revealed === null ? 'Reveal' : 'Hide'} ${row.key}`}
            >
              {revealed === null ? <Eye /> : <EyeOff />}
            </Button>
          )}
          {value !== null && value !== undefined ? (
            // a value with references shows resolved, and copies as written: pasted in another value, it reads
            // the same variables
            <CopyButton
              value={value}
              label={`Copy the value of ${row.key}${hasReferences(value) ? ' as written' : ''}`}
              className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            />
          ) : (
            row.secret &&
            !removed &&
            copySecret && (
              <CopyLaterButton
                load={copySecret}
                resetKey={copyResetKey}
                label={`Copy the value of ${row.key}`}
                className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              />
            )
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
            onClick={onRestore}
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
              onClick={onRemove}
            >
              <Trash2 />
            </Button>
          </span>
        )}
        {children}
      </td>
    </tr>
  )
}

/**
 * Whether the browser can mask a textarea's text (`-webkit-text-security`, as a password field's). Where it can't, a
 * masked value is a row of dots that the eye button turns into the textarea.
 */
const CAN_MASK_TEXT = typeof CSS !== 'undefined' && CSS.supports('-webkit-text-security', 'disc')

/**
 * Adds or edits one variable (`row` null: a new one). `onSubmit` saves it; the dialog closes when it resolves and
 * shows its error when it rejects. An existing secret opens masked, with an eye button to show it; one the browser
 * has no value of (`row.value` null) is fetched with `loadSecret` (an audited reveal) and prefilled. Its value is
 * kept unless one is typed or generated: an untouched value is not sent. The Secret switch turns on by itself for a
 * name that looks like a secret's (DB_PASSWORD, API_KEY) until the user sets it.
 */
export function VariableDialog({
  row,
  open,
  onOpenChange,
  buildArgs,
  existing,
  suggest,
  description,
  descriptionVisible = false,
  secretInfo,
  submitLabel,
  onSubmit,
  loadSecret,
  returnFocusTo,
}: {
  row: VariableRowData | null
  open: boolean
  onOpenChange: (o: boolean) => void
  buildArgs: boolean
  /** The names the variables have already: a new name must not be one of them. */
  existing: string[]
  suggest: SuggestContext
  /** What saving does; on screen only when `descriptionVisible` (it acts at once), else for screen readers. */
  description: string
  descriptionVisible?: boolean
  /** What a secret is, behind the Secret switch's info button. */
  secretInfo: string
  submitLabel: string
  onSubmit: (v: VariableSubmit) => Promise<unknown>
  /** Fetches the value of a secret the browser does not have, to prefill it. */
  loadSecret?: (key: string) => Promise<string>
  /** Where the focus goes back to after saving `key` when the button that opened the dialog is gone. */
  returnFocusTo?: (key: string) => HTMLElement | null
}) {
  const [key, setKey] = useState('')
  const [value, setValue] = useState('')
  // the Secret switch as the user set it; null: it follows the name (`secretFromName`)
  const [secretSet, setSecretSet] = useState<boolean | null>(null)
  const secret = secretSet ?? secretFromName(key, row)
  const [buildArg, setBuildArg] = useState(false)
  // a secret's value is masked until the eye button shows it; a plain one's never is, as when the name turns it plain
  const [masked, setMasked] = useState(false)
  const hidden = secret && masked
  // the value of a secret the browser did not have, while it is fetched or when that failed
  const [secretLoad, setSecretLoad] = useState<{ error: unknown } | 'loading' | null>(null)
  // an existing variable keeps its value unless the user types (or generates) a new one
  const [valueTouched, setValueTouched] = useState(false)
  // read when a fetched secret arrives: what the user typed or generated meanwhile is not overwritten
  const touched = useRef(false)
  const load = useRef(loadSecret)
  load.current = loadSecret
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const forgetError = useCallback(() => setError(null), [])
  useForgetOnEdit(forgetError, [key, value, secret, buildArg], pending)
  // the name last saved, for returnFocusTo
  const saved = useRef<string | null>(null)
  // opened by plain buttons (New variable, a row's edit), not a trigger: closing it sends the focus back to that one.
  // A rename replaces the row and its Edit button, so the focus goes to the renamed row's instead.
  const returnFocus = useReturnFocus(() => (saved.current ? returnFocusTo?.(saved.current) : null))
  const suggestions = useVariableSuggestions(suggest.projectId, open)

  useEffect(() => {
    if (!open) return
    saved.current = null
    setKey(row?.key ?? '')
    setValue(row?.value ?? '')
    setSecretSet(null)
    setBuildArg(row?.buildArg ?? false)
    setMasked(!!row?.secret)
    setValueTouched(false)
    touched.current = false
    setPending(false)
    setError(null)
    const fetchValue = row?.secret && row.value === null ? load.current : undefined
    setSecretLoad(fetchValue ? 'loading' : null)
    if (!row || !fetchValue) return
    let current = true
    fetchValue(row.key).then(
      (v) => {
        if (!current) return
        if (!touched.current) setValue(v)
        setSecretLoad(null)
      },
      (e: unknown) => {
        if (!current) return
        // nothing to mask: the box is empty, and the value is kept unless one is typed
        setMasked(false)
        setSecretLoad({ error: e })
      },
    )
    return () => {
      current = false
    }
  }, [open, row])

  const touch = () => {
    touched.current = true
    setValueTouched(true)
  }
  const keyProblem = variableKeyProblem(key)
  const keyOk = keyProblem === null
  // only while open: once saved, the list has the key, and the closing dialog would flash "already exists"
  const duplicate = open && key !== row?.key && existing.includes(key)
  const loading = secretLoad === 'loading'
  const submit = () => {
    if (!keyOk || duplicate || pending) return
    setPending(true)
    setError(null)
    onSubmit({
      key,
      previousKey: row && row.key !== key ? row.key : undefined,
      // an untouched value is left out, so a newer one saved elsewhere since the dialog opened is kept
      value: row && !valueTouched ? undefined : value,
      secret,
      buildArg,
    }).then(
      () => {
        saved.current = key
        setPending(false)
        onOpenChange(false)
      },
      (e: unknown) => {
        setPending(false)
        setError(e)
      },
    )
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" {...returnFocus}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            // inside another dialog's form (none today) it must not submit that one too
            e.stopPropagation()
            submit()
          }}
        >
          <DialogHeader>
            <DialogTitle>{row ? `Edit ${row.key}` : 'New variable'}</DialogTitle>
            <DialogDescription className={cn(!descriptionVisible && 'sr-only')}>
              {description}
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
                <LabelInfo
                  htmlFor="var-value"
                  label="Value"
                  info="Any characters work, including $, #, quotes and newlines. Nothing is interpolated except `${{ }}` references."
                  descriptionId="var-value-info"
                />
                <span className="inline-flex items-center gap-1">
                  {secret && !loading && (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      className="text-muted-foreground"
                      title={hidden ? 'Show the value' : 'Hide the value'}
                      aria-label={hidden ? 'Show the value' : 'Hide the value'}
                      aria-pressed={!hidden}
                      onClick={() => setMasked((m) => !m)}
                    >
                      {hidden ? <Eye /> : <EyeOff />}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setValue(randomSecret())
                      touch()
                      setSecretLoad(null)
                      setMasked(false)
                      setSecretSet(true)
                    }}
                  >
                    <WandSparkles />
                    Generate secret
                  </Button>
                </span>
              </div>
              {loading ? (
                <div className="flex items-center gap-2 rounded-lg border border-dashed px-3 py-2 text-muted-foreground text-sm">
                  <Spinner />
                  Loading the value…
                </div>
              ) : hidden && !CAN_MASK_TEXT ? (
                <button
                  type="button"
                  className="rounded-lg border px-3 py-2 text-left font-mono text-[13px] text-muted-foreground"
                  aria-label="Show the value"
                  onClick={() => setMasked(false)}
                >
                  ••••••••••••
                </button>
              ) : (
                <ReferenceTextarea
                  id="var-value"
                  aria-describedby="var-value-info"
                  autoFocus={!!row}
                  rows={value.includes('\n') ? 6 : 2}
                  // masked like a password field, still typed and pasted into
                  className={cn('font-mono text-[13px]', hidden && '[-webkit-text-security:disc]')}
                  spellCheck={hidden ? false : undefined}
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
                    touch()
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit()
                  }}
                />
              )}
              {secretLoad !== null && secretLoad !== 'loading' && (
                <FieldError className="whitespace-pre-line">
                  {`The value could not be loaded: ${errorMessage(secretLoad.error)}\nIt is kept unless you type a new one.`}
                </FieldError>
              )}
            </Field>
            <Field orientation="horizontal">
              <LabelInfo
                htmlFor="var-secret"
                label="Secret"
                info={secretInfo}
                descriptionId="var-secret-info"
                className="flex-auto"
              />
              <Switch
                id="var-secret"
                aria-describedby="var-secret-info"
                checked={secret}
                onCheckedChange={(v) => {
                  setSecretSet(v)
                  // a plain variable's value is shown
                  if (!v) setMasked(false)
                }}
              />
            </Field>
            {buildArgs && (
              <Field orientation="horizontal">
                <LabelInfo
                  htmlFor="var-build"
                  label="Available at build time"
                  info="Passed to the Docker build as `--build-arg` (secrets as `--secret`)."
                  descriptionId="var-build-info"
                  className="flex-auto"
                />
                <Switch
                  id="var-build"
                  aria-describedby="var-build-info"
                  checked={buildArg}
                  onCheckedChange={setBuildArg}
                />
              </Field>
            )}
            {error !== null && <FieldError className="whitespace-pre-line">{errorMessage(error)}</FieldError>}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!keyOk || duplicate || pending}>
              {pending && <Spinner />}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/**
 * A whole .env text in one textarea, completing `${{` references; its parse errors under it. `notices` go above the
 * text, `children` under the errors. Cmd/Ctrl+Enter calls `onSubmitShortcut`.
 */
export function RawEditorView({
  text,
  onTextChange,
  sources,
  errors,
  onSubmitShortcut,
  className,
  notices,
  children,
}: {
  text: string
  onTextChange: (text: string) => void
  sources: ReferenceSources | null
  errors: readonly DotenvError[]
  onSubmitShortcut?: () => void
  /** The textarea's size. */
  className?: string
  notices?: ReactNode
  children?: ReactNode
}) {
  const errorsId = useId()
  return (
    <div className="space-y-3">
      {notices}
      <ReferenceTextarea
        className={cn('min-h-72 font-mono text-[13px] leading-relaxed', className)}
        aria-label="Raw .env text"
        aria-invalid={errors.length > 0}
        aria-describedby={errors.length > 0 ? errorsId : undefined}
        value={text}
        onValueChange={onTextChange}
        // `${{KEY}}` names a variable of the text, or a secret it leaves out, but not the one whose value it is in
        sources={sources}
        editingAt={(t, open) => [dotenvKeyAt(t, open)]}
        placeholder={'# paste a .env file\nAPI_URL=https://example.com\nGREETING="hello # not a comment"'}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) onSubmitShortcut?.()
        }}
      />
      {errors.length > 0 && (
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertDescription id={errorsId}>
            {errors.slice(0, 5).map((e) => (
              <div key={e.line}>
                Line {e.line}: {e.message}
              </div>
            ))}
          </AlertDescription>
        </Alert>
      )}
      {children}
    </div>
  )
}

// ── Variables the server keeps ──────────────────────────────────────────────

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
  const upsert = useMutation(trpc.variables.upsert.mutationOptions())
  // a secret's value for the edit dialog to prefill: an audited reveal
  const reveal = useMutation(trpc.variables.reveal.mutationOptions())
  // what the references in the shown values resolve to: a row shows its value resolved
  const resolved = useResolvedReferences(
    disabled ? null : target,
    (list.data ?? []).map((r) => r.value),
  )
  const [raw, setRaw] = useState(false)
  // the raw editor holds edits: the table must not take its place and drop them
  const [rawEdited, setRawEdited] = useState(false)
  // the row stays set while the dialog closes, so its exit animation keeps the title and fields it had
  const [editing, setEditing] = useState<Row | 'new' | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  const edit = (r: Row | 'new') => {
    setEditing(r)
    setDialogOpen(true)
  }

  if (disabled) return <EmptyHint>{disabled}</EmptyHint>
  const loadError = list.error && <p className="text-destructive text-sm">{errorMessage(list.error)}</p>
  // only while nothing is loaded: a refetch that fails (the server restarts) keeps the rows it had, and replacing the
  // panel would throw away the raw text and the open dialog. The error shows above them instead.
  if (!list.data) return loadError ?? <Loading />

  const rows = list.data
  const global = target.kind === 'global'
  const live = rows.filter((r) => r.state !== 'removed').length
  // a key staged for removal can be added again, as the server allows
  const existing = rows.filter((r) => r.state !== 'removed').map((r) => r.key)
  const suggest = {
    projectId: target.kind === 'shared' ? target.projectId : service?.projectId,
    self: service?.slug,
    inGlobal: global,
  }
  const row = editing === 'new' ? null : editing
  return (
    <VariablesPanel
      ref={panel}
      count={live}
      scope={target.kind}
      raw={raw}
      rawBlocked={rawEdited ? `${global ? 'Save' : 'Stage'} or cancel your edits first.` : null}
      onToggleRaw={() => setRaw((r) => !r)}
      onNew={() => edit('new')}
    >
      {loadError}
      {raw ? (
        <RawEditor
          target={target}
          suggest={suggest}
          onEditedChange={setRawEdited}
          onDone={() => setRaw(false)}
        />
      ) : (
        <VariablesTable empty={rows.length === 0}>
          {rows.map((r) => (
            <ServerVariableRow
              key={r.key}
              row={r}
              target={target}
              resolved={resolved}
              loadedAt={list.dataUpdatedAt}
              onEdit={() => edit(r)}
            />
          ))}
        </VariablesTable>
      )}
      <VariableDialog
        row={row}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        buildArgs={buildArgs}
        existing={existing}
        suggest={suggest}
        description={
          global
            ? 'Saved at once. Services that reference it get the new value on their next deploy.'
            : 'Changes are staged and reach the container on the next deploy.'
        }
        // saved at once, with nothing to undo: said on screen
        descriptionVisible={global}
        secretInfo="Hidden in the UI and redacted from logs. Revealing it is recorded."
        submitLabel={global ? (row ? 'Save' : 'Add variable') : row ? 'Stage change' : 'Add variable'}
        returnFocusTo={(key) => editButton(panel.current, key)}
        loadSecret={async (key) => (await reveal.mutateAsync({ target, key, purpose: 'edit' })).value}
        onSubmit={async (v) => {
          await upsert.mutateAsync({ target, ...v })
          toast.success(global ? 'Variable saved' : row ? 'Variable staged' : 'Variable added (staged)')
        }}
      />
    </VariablesPanel>
  )
}

function ServerVariableRow({
  row,
  target,
  resolved,
  loadedAt,
  onEdit,
}: {
  row: Row
  target: VariableTarget
  resolved: Resolutions | undefined
  /** When the list was last fetched: a revealed value only belongs to the list it was revealed in. */
  loadedAt: number
  onEdit: () => void
}) {
  // the list never says whether a secret's value changed (an edit, a discard, another tab), so a reveal
  // is dropped as soon as the list is fetched again rather than showing and copying an old value
  const [shown, setShown] = useState<{ value: string; at: number } | null>(null)
  const reveal = useMutation(trpc.variables.reveal.mutationOptions({ onError: (e) => toastError(e) }))
  // copied without being shown: its own call, so the reveal button does not wait for it
  const copy = useMutation(trpc.variables.reveal.mutationOptions({ onError: (e) => toastError(e) }))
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
  const revealed = shown && shown.at === loadedAt ? shown.value : null
  return (
    <VariableRowView
      row={row}
      shown={revealed}
      revealTitle="Reveal (recorded in the audit log)"
      revealPending={reveal.isPending}
      resolved={resolved}
      copySecret={async () => (await copy.mutateAsync({ target, key: row.key, purpose: 'copy' })).value}
      copyResetKey={loadedAt}
      onToggleShown={() => {
        if (revealed !== null) setShown(null)
        else {
          const at = loadedAt
          reveal.mutate({ target, key: row.key }, { onSuccess: (r) => setShown({ value: r.value, at }) })
        }
      }}
      busy={remove.isPending || restore.isPending}
      onEdit={onEdit}
      onRemove={() => (global ? setConfirming(true) : remove.mutate({ target, key: row.key }))}
      onRestore={() => restore.mutate({ target, key: row.key })}
    >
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
    </VariableRowView>
  )
}

function RawEditor({
  target,
  suggest,
  onEditedChange,
  onDone,
}: {
  target: VariableTarget
  suggest: SuggestContext
  /** Whether the text differs from what was loaded; false once the editor closes. The same function each render. */
  onEditedChange: (edited: boolean) => void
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
  const edited = loaded !== null && text !== null && text !== loaded.text
  // in the service sheet, a pasted .env file not staged yet marks the Environment tab and is asked about before the
  // sheet closes and throws it away
  useReportUnstaged('Raw editor', edited)
  useEffect(() => {
    onEditedChange(edited)
    return () => onEditedChange(false)
  }, [onEditedChange, edited])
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
  useForgetOnEdit(save.reset, text, save.isPending)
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
  // a later refetch that fails keeps the text being edited
  if (raw.error && loaded === null)
    return <p className="text-destructive text-sm">{errorMessage(raw.error)}</p>
  if (raw.isPending || loaded === null || text === null) return <Loading />
  const parsed = parseDotenv(text)
  const changedElsewhere = raw.data !== undefined && raw.data.base !== loaded.base
  const canSave = parsed.errors.length === 0 && !changedElsewhere && !save.isPending
  const submit = () => {
    if (canSave) save.mutate({ target, text, base: loaded.base })
  }
  return (
    <RawEditorView
      text={text}
      onTextChange={setText}
      sources={referenceSources(suggestions.data, {
        own: [...new Set([...parsed.entries.map((e) => e.key), ...loaded.secrets])],
        self: suggest.self,
        inGlobal: suggest.inGlobal,
      })}
      errors={parsed.errors}
      onSubmitShortcut={submit}
      notices={
        <>
          {changedElsewhere && raw.data && (
            <Alert variant="warning">
              <TriangleAlert />
              <AlertDescription>
                <p>
                  The variables changed elsewhere since you opened the editor. Staging this text would undo
                  those changes; Reload starts from the current variables and drops your edits here.
                </p>
                <Button size="xs" variant="outline" onClick={() => raw.data && reload(raw.data)}>
                  Reload
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {loaded.secrets.length > 0 && (
            <p className="flex flex-wrap items-center gap-x-1 text-muted-foreground text-xs">
              <span>
                {plural(loaded.secrets.length, 'secret')} not shown, kept as they are:{' '}
                <span className="font-mono">{loaded.secrets.join(', ')}</span>
              </span>
              <InfoTip
                label="About secrets in the raw editor"
                text="Adding one of them here replaces its value, and it stays secret. Make it a plain variable in its edit dialog."
              />
            </p>
          )}
        </>
      }
    >
      {save.error && (
        <p className="whitespace-pre-line text-destructive text-sm">{errorMessage(save.error)}</p>
      )}
      <div className="flex items-center justify-end gap-2">
        <span className="mr-auto inline-flex items-center gap-1 text-muted-foreground text-xs">
          {plural(parsed.entries.length, 'variable')}
          <InfoTip
            label="About the raw editor"
            text="One `KEY=value` per line, as in a .env file; a line without = is an error. Removing a line removes the variable. A new name that looks like a secret's, such as `DB_PASSWORD`, is saved as a secret."
          />
        </span>
        <Button variant="outline" size="sm" onClick={onDone}>
          Cancel
        </Button>
        <Button size="sm" disabled={!canSave} onClick={submit}>
          {save.isPending && <Spinner />}
          {suggest.inGlobal ? 'Save variables' : 'Stage variables'}
        </Button>
      </div>
    </RawEditorView>
  )
}

// ── Variables of a service not staged yet ───────────────────────────────────

/**
 * The New service dialog's variables: the same table, dialog and raw view, on a draft the dialog keeps
 * (lib/draft-variables.ts). `self` is the slug the service will have, for the built-ins a `${{` offers; `buildArgs`
 * shows the build-time switch (a GitHub source). Bounded in height: the table and the text scroll inside the dialog.
 */
export function DraftVariablesEditor({
  value,
  onChange,
  projectId,
  self,
  buildArgs,
}: {
  value: VariablesDraft
  onChange: (draft: VariablesDraft) => void
  projectId: string
  self: string
  buildArgs: boolean
}) {
  const suggestions = useVariableSuggestions(projectId, value.raw !== null)
  const [editing, setEditing] = useState<VariableRowData | 'new' | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  // nothing is stored yet, so a secret's value is here already: shown and hidden without a call
  const [shown, setShown] = useState<ReadonlySet<string>>(new Set())
  const edit = (r: VariableRowData | 'new') => {
    setEditing(r)
    setDialogOpen(true)
  }
  // a build arg kept from a GitHub source that was changed back to an image is not sent, so not shown either
  const rows: VariableRowData[] = value.variables.map((v) => ({
    ...v,
    buildArg: buildArgs && v.buildArg,
    portable: portableKey(v.key),
  }))
  const existing = value.variables.map((v) => v.key)
  const suggest = { projectId, self: self || undefined, inGlobal: false }
  // what the references in the values resolve to: the draft's own variables are sent with the query, secrets by name
  const shownValues = value.variables.map((v) => v.value)
  const resolved = useResolvedReferences(
    value.raw === null
      ? draftResolveTarget(projectId, self, value.variables, referenceNames(shownValues).map(referenceText))
      : null,
    shownValues,
  )
  const errors = rawErrors(value)
  const row = editing === 'new' ? null : editing
  return (
    <VariablesPanel
      ref={panel}
      count={value.variables.length}
      scope="service"
      raw={value.raw !== null}
      rawBlocked={errors.length > 0 ? 'Fix the errors in the text first.' : null}
      onToggleRaw={() => onChange(value.raw ? closeRaw(value) : openRaw(value))}
      onNew={() => edit('new')}
    >
      {value.raw ? (
        <RawEditorView
          text={value.raw.text}
          onTextChange={(text) => onChange(editRaw(value, text))}
          sources={referenceSources(suggestions.data, { own: existing, self: suggest.self })}
          errors={errors}
          className="max-h-80 min-h-40"
        />
      ) : (
        <VariablesTable empty={rows.length === 0} className="max-h-80 overflow-y-auto">
          {rows.map((r) => (
            <VariableRowView
              key={r.key}
              row={r}
              shown={shown.has(r.key) ? r.value : null}
              revealTitle="Reveal"
              resolved={resolved}
              // nothing is stored yet: the value is here, copied without being shown
              copySecret={async () => r.value ?? ''}
              onToggleShown={() =>
                setShown((s) => {
                  const next = new Set(s)
                  if (!next.delete(r.key)) next.add(r.key)
                  return next
                })
              }
              onEdit={() => edit(r)}
              onRemove={() => onChange(removeDraft(value, r.key))}
            />
          ))}
        </VariablesTable>
      )}
      <VariableDialog
        row={row}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        buildArgs={buildArgs}
        existing={existing}
        suggest={suggest}
        description="Added with the service when you stage it."
        secretInfo="Hidden in the UI and redacted from logs once the service is staged."
        submitLabel={row ? 'Save' : 'Add variable'}
        returnFocusTo={(key) => editButton(panel.current, key)}
        onSubmit={async (v) => {
          // the row shows no build arg while the source is an image, but the variable keeps the one it has
          const before = row && value.variables.find((d) => d.key === row.key)
          const buildArg = buildArgs ? v.buildArg : (before?.buildArg ?? false)
          onChange(upsertDraft(value, { ...v, value: v.value ?? row?.value ?? '', buildArg }))
        }}
      />
    </VariablesPanel>
  )
}
