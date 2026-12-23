import { Check, Copy, Info } from 'lucide-react'
import {
  type ComponentProps,
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { toast } from 'sonner'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { errorMessage } from '@/lib/trpc'
import { cn } from '@/lib/utils'

/**
 * Copies `text` and says whether that worked; resolves to true only when the clipboard has it. `from` is the
 * element the user clicked, to find the dialog or menu it is in.
 */
export async function copyText(text: string, what = 'Copied', from?: Element): Promise<boolean> {
  let ok: boolean
  try {
    await navigator.clipboard.writeText(text)
    ok = true
  } catch {
    // http:// on a LAN IP is not a secure context, so the async clipboard API is missing
    ok = copyWithCommand(text, from)
  }
  if (ok) toast.success(what)
  else toast.error('Copy failed: select the text and copy it by hand')
  return ok
}

/**
 * The copy command, with the text set by its copy event: a modal dialog's focus trap takes the focus, and the
 * selection with it, back from a helper outside the dialog, and the command then copies nothing while reporting
 * success. It counts only if the event ran. The selected helper is for browsers that copy only with a selection;
 * it goes inside the open dialog, or the open menu (a service card's Copy private hostname), where the trap leaves it
 * alone.
 */
function copyWithCommand(text: string, from?: Element): boolean {
  let wrote = false
  const onCopy = (e: ClipboardEvent) => {
    if (!e.clipboardData) return
    e.clipboardData.setData('text/plain', text)
    e.preventDefault()
    wrote = true
  }
  const focused = document.activeElement
  const ta = document.createElement('textarea')
  ta.value = text
  ta.readOnly = true
  ta.setAttribute('aria-hidden', 'true')
  Object.assign(ta.style, { position: 'fixed', top: '0', left: '0', opacity: '0' })
  // not every browser focuses a button on click
  const host =
    (from ?? focused)?.closest('[role="dialog"], [role="alertdialog"], [role="menu"]') ?? document.body
  host.appendChild(ta)
  ta.select()
  document.addEventListener('copy', onCopy, { once: true })
  try {
    return document.execCommand('copy') && wrote
  } catch {
    return false
  } finally {
    document.removeEventListener('copy', onCopy)
    ta.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
  }
}

/**
 * What `copyLater` did: copied; or the browser refused to copy once the value came (the click that asked is over),
 * so `held` is the value to copy on the next click; or the value never came (`held` null; its caller says why).
 */
export type CopyLaterResult = { ok: true } | { ok: false; held: string | null }

/**
 * Copies a value that is still on its way (a secret fetched from the server) without ever showing it. Call it in the
 * click handler itself, before anything is awaited: in a secure context the clipboard is written there and then with
 * the value to come, as Safari allows only during the click. Over http:// (a LAN IP) the async clipboard is missing,
 * and the copy command after the wait works only while the browser still counts the click: when it doesn't, the
 * value is handed back to copy on the next click.
 */
export async function copyLater(
  value: Promise<string>,
  what = 'Copied',
  from?: Element,
): Promise<CopyLaterResult> {
  if (window.isSecureContext && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    const blob = value.then((t) => new Blob([t], { type: 'text/plain' }))
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
      toast.success(what)
      return { ok: true }
    } catch {
      // the value did not come (below), or the browser takes no promise: copied as below
    }
  }
  let text: string
  try {
    text = await value
  } catch {
    return { ok: false, held: null }
  }
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    if (!copyWithCommand(text, from)) return { ok: false, held: text }
  }
  toast.success(what)
  return { ok: true }
}

/**
 * A copy button for a value fetched when clicked (`load`), never shown. When the browser refuses the copy after the
 * fetch, the value is held (unseen) for a short while and the next click copies it. `resetKey`: a change drops what
 * is held, e.g. a new list whose value may differ.
 */
export function CopyLaterButton({
  load,
  label = 'Copy',
  className,
  resetKey,
}: {
  load: () => Promise<string>
  label?: string
  className?: string
  resetKey?: unknown
}) {
  const [done, setDone] = useState(false)
  const [pending, setPending] = useState(false)
  const [held, setHeld] = useState<string | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: resetKey is the trigger, not a value read here
  useEffect(() => setHeld(null), [resetKey])
  useEffect(() => {
    if (held === null) return
    const t = setTimeout(() => setHeld(null), 30_000)
    return () => clearTimeout(t)
  }, [held])
  useEffect(() => {
    if (!done) return
    const t = setTimeout(() => setDone(false), 1500)
    return () => clearTimeout(t)
  }, [done])
  const tip = held === null ? label : 'Click again to copy'
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className={cn('text-muted-foreground', held !== null && 'text-primary opacity-100', className)}
          disabled={pending}
          onClick={(e) => {
            e.stopPropagation()
            if (held !== null) {
              const text = held
              setHeld(null)
              void copyText(text, undefined, e.currentTarget).then((ok) => ok && setDone(true))
              return
            }
            setPending(true)
            void copyLater(load(), undefined, e.currentTarget).then((r) => {
              setPending(false)
              if (r.ok) setDone(true)
              else if (r.held !== null) {
                setHeld(r.held)
                toast.info('Click Copy again to copy the value')
              }
            })
          }}
        >
          {done ? <Check /> : <Copy />}
          <span className="sr-only">{tip}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  )
}

export function CopyButton({
  value,
  label = 'Copy',
  className,
}: {
  value: string
  label?: string
  className?: string
}) {
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (!done) return
    const t = setTimeout(() => setDone(false), 1500)
    return () => clearTimeout(t)
  }, [done])
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className={cn('text-muted-foreground', className)}
          onClick={(e) => {
            e.stopPropagation()
            void copyText(value, undefined, e.currentTarget).then((ok) => {
              if (ok) setDone(true)
            })
          }}
        >
          {done ? <Check /> : <Copy />}
          <span className="sr-only">{label}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/**
 * Whether the last key pressed was Tab (or Shift+Tab): the focus that follows is the user's own move through the
 * page. A dialog's autofocus, or the focus a dialog or menu gives back when it closes, comes after another key or a
 * click.
 */
let tabbing = false
if (typeof document !== 'undefined') {
  document.addEventListener('keydown', (e) => (tabbing = e.key === 'Tab'), true)
  document.addEventListener('pointerdown', () => (tabbing = false), true)
}

/**
 * The focus handler of a tooltip's trigger that lets only a Tab open the text (see useTapTooltip). Radix's own focus
 * handler runs only if this one leaves the event alone. On its own, for a trigger whose click does something else,
 * such as a link: hover and Tab show the text, a click follows the link.
 */
export function openOnTabOnly(e: FocusEvent<HTMLElement>): void {
  if (!tabbing) e.preventDefault()
}

/**
 * A Radix tooltip that a tap toggles too: spread `root` on the Tooltip and `trigger` on its trigger, a button that does
 * nothing else on a click. Tooltips open on hover and keyboard focus, which a touch screen has neither of. What a click
 * does is decided when the press begins (the tooltip's own pointerdown handler hides the text): a mouse shows it
 * (hovering showed it already, a click must not hide it), a tap toggles it, and Enter or Space (detail 0) toggles it,
 * as focus showed it.
 *
 * Focus opens it only when Tab brought it there. Radix opens a tooltip on any focus, so a dialog that opens with its
 * focus on an info button (the first thing in its header) would open with a tooltip, and its first Escape would only
 * close that; so would a dialog opened from a menu, when the menu's closing gives the focus back to the dialog's
 * button a moment later. A focus that was not the user's leaves the text to Enter, a tap or the mouse.
 */
export function useTapTooltip() {
  const [open, setOpen] = useState(false)
  const clickShows = useRef(true)
  return {
    root: { open, onOpenChange: setOpen },
    trigger: {
      onFocus: openOnTabOnly,
      onPointerDown: (e: PointerEvent<HTMLElement>) => {
        clickShows.current = e.pointerType === 'mouse' || !open
      },
      onClick: (e: MouseEvent<HTMLElement>) => {
        // the tooltip would only hide on a click
        e.preventDefault()
        setOpen(e.detail === 0 ? !open : clickShows.current)
      },
    },
  }
}

/**
 * An info icon next to a field's label that explains it in a tooltip. Tooltips open on hover and keyboard focus,
 * which a touch screen has neither of, so a tap toggles the text too (a click shows it, Enter toggles it). `label` is
 * the button's accessible name, e.g. "About Build target"; `text` becomes its description while shown. Code in the
 * text is marked with backticks: it shows in monospace and never breaks across lines (`--target` would break after
 * its dashes).
 */
export function InfoTip({ label, text }: { label: string; text: string }) {
  const parts = text.split('`')
  const tip = useTapTooltip()
  return (
    <Tooltip {...tip.root}>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={label}
          className="-my-1 text-muted-foreground"
          {...tip.trigger}
        >
          <Info />
        </Button>
      </TooltipTrigger>
      {/* the plain text for screen readers; one span, as the content lays out its children as flex items */}
      <TooltipContent className="max-w-xs" aria-label={parts.join('')}>
        <span>
          {parts.map((part, i) =>
            i % 2 === 1 ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a fixed text
              <span key={i} className="whitespace-nowrap font-mono">
                {part}
              </span>
            ) : (
              part
            ),
          )}
        </span>
      </TooltipContent>
    </Tooltip>
  )
}

/** An InfoTip's text as a screen reader gets it: without the backticks that mark code. */
export const plainTip = (text: string) => text.replaceAll('`', '')

/**
 * A field's label with an info button beside it, for an explanation that helps only sometimes (the UI text rules in
 * docs/development.md). The button sits outside the label, so the field's name stays the label's text, and comes
 * after it, so Tab reaches the label's field the way it did. The text is also kept, without the button, in an sr-only
 * span with `descriptionId`: the field puts that id in its aria-describedby, so a screen reader hears the explanation
 * with the field, as it did when the text was printed under it.
 */
export function LabelInfo({
  htmlFor,
  label,
  info,
  descriptionId,
  className,
}: {
  htmlFor?: string
  label: string
  info: string
  descriptionId?: string
  className?: string
}) {
  return (
    <div className={cn('flex items-center gap-1', className)}>
      <FieldLabel htmlFor={htmlFor}>{label}</FieldLabel>
      <InfoTip label={`About ${label}`} text={info} />
      {descriptionId && (
        <span id={descriptionId} className="sr-only">
          {plainTip(info)}
        </span>
      )}
    </div>
  )
}

/** For the trigger of a tooltip with nothing to say now: keeps Radix's own hover and focus handlers from opening it. */
const KEEP_CLOSED = {
  onPointerMove: (e: PointerEvent) => e.preventDefault(),
  onFocus: (e: FocusEvent) => e.preventDefault(),
}

/**
 * A button that cannot act now and says why: it stays focusable and hoverable but does nothing (aria-disabled, not
 * disabled: a disabled button takes neither focus nor hover, so no tooltip could show), looks dimmed, and gives the
 * reason in a tooltip, which a tap opens too, and as its accessible description. With `blocked` null it is the plain
 * button, with `hint` in its tooltip if there is one. Takes the Button's props; `onClick` runs only while it is not
 * blocked.
 *
 * Both are the same elements in the same places, so React keeps the button itself when `blocked` comes or goes: a
 * button often blocks itself as it is pressed (its action runs), and one put in its place would not have the focus.
 */
export function BlockedButton({
  blocked,
  hint,
  onClick,
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, 'disabled'> & { blocked: string | null; hint?: string }) {
  const id = useId()
  const tip = useTapTooltip()
  const text = blocked ?? hint
  // the reason is gone while it showed: closed, or the next one would open by itself
  if (!text && tip.root.open) tip.root.onOpenChange(false)
  return (
    <>
      <Tooltip {...tip.root}>
        <TooltipTrigger asChild {...(!text && KEEP_CLOSED)}>
          <Button
            {...props}
            {...(blocked
              ? {
                  'aria-disabled': true,
                  'aria-describedby': id,
                  className: cn('cursor-not-allowed opacity-50', className),
                  ...tip.trigger,
                }
              : { className, onClick })}
          />
        </TooltipTrigger>
        {text && <TooltipContent className="max-w-xs">{text}</TooltipContent>}
      </Tooltip>
      {blocked && (
        <span id={id} className="sr-only">
          {blocked}
        </span>
      )}
    </>
  )
}

/**
 * An icon button of a table row, named after the action and what it acts on (`label`), with that name in a tooltip.
 * When the action is not possible, the tooltip and the description give the reason instead (BlockedButton).
 * `action` marks the button for a page's focus handling (the Delete of the next row, once a row is deleted).
 */
export function RowAction({
  action,
  label,
  blocked,
  onClick,
  children,
}: {
  action?: string
  label: string
  blocked: string | null
  onClick: () => void
  children: ReactNode
}) {
  return (
    <BlockedButton
      size="icon-sm"
      variant="ghost"
      aria-label={label}
      data-action={action}
      blocked={blocked}
      hint={label}
      onClick={onClick}
    >
      {children}
    </BlockedButton>
  )
}

/** The one-line empty state of a list inside a card or form: what is not there yet, and how to add it. */
export function EmptyHint({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p
      className={cn(
        'rounded-lg border border-dashed px-4 py-4 text-center text-muted-foreground text-sm',
        className,
      )}
    >
      {children}
    </p>
  )
}

/** Monospace chip for hostnames, image refs, ports. */
export function Code({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <code className={cn('rounded bg-muted px-1.5 py-0.5 font-mono text-[0.8em]', className)}>{children}</code>
  )
}

/**
 * A confirmation dialog for destructive actions. With `typeToConfirm`, the action stays disabled until the user
 * types that exact text. It has no trigger (state opens it), so the focus goes back to what had it when it opened
 * (useReturnFocus), or to `focusFallback` when that is gone by then (the row of what was just deleted).
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  typeToConfirm,
  pending,
  confirmDisabled,
  destructive = true,
  onConfirm,
  focusFallback,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: ReactNode
  description?: ReactNode
  confirmLabel: string
  typeToConfirm?: string
  pending?: boolean
  /** Keeps the confirm button off, e.g. while what the dialog describes still loads. */
  confirmDisabled?: boolean
  destructive?: boolean
  onConfirm: (typed: string) => void
  focusFallback?: () => HTMLElement | null | undefined
  children?: ReactNode
}) {
  const [typed, setTyped] = useState('')
  const returnFocus = useReturnFocus(focusFallback)
  useEffect(() => {
    if (open) setTyped('')
  }, [open])
  const ok = (!typeToConfirm || typed === typeToConfirm) && !confirmDisabled
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {/* a long list in it (a project's services) scrolls rather than push the buttons off a short screen */}
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto" {...returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description && (
            <AlertDialogDescription asChild>
              <div className="space-y-2">{description}</div>
            </AlertDialogDescription>
          )}
        </AlertDialogHeader>
        {children}
        {typeToConfirm && (
          <div className="grid gap-1.5">
            <label htmlFor="confirm-typed" className="text-muted-foreground text-sm">
              Type <span className="font-medium font-mono text-foreground">{typeToConfirm}</span> to confirm
            </label>
            <Input
              id="confirm-typed"
              autoComplete="off"
              autoFocus
              className="font-mono"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && ok && !pending) onConfirm(typed)
              }}
            />
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <Button
            variant={destructive ? 'destructive' : 'default'}
            disabled={!ok || pending}
            onClick={() => onConfirm(typed)}
          >
            {pending && <Spinner />}
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** Shows a centered spinner while a section loads. */
export function Loading({ className }: { className?: string }) {
  return (
    <div className={cn('flex items-center justify-center py-16 text-muted-foreground', className)}>
      <Spinner className="size-5" />
    </div>
  )
}

/** In place of a section whose data could not be loaded: why, and a Retry. */
export function LoadError({
  error,
  onRetry,
  retrying,
  className,
}: {
  error: unknown
  onRetry: () => void
  retrying?: boolean
  className?: string
}) {
  return (
    <div className={cn('flex flex-col items-start gap-2', className)}>
      <p className="whitespace-pre-line text-destructive text-sm">{errorMessage(error)}</p>
      <Button size="sm" variant="outline" disabled={retrying} onClick={onRetry}>
        {retrying && <Spinner />}
        Retry
      </Button>
    </div>
  )
}

export function randomSecret(bytes = 32): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return btoa(String.fromCharCode(...buf))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}
