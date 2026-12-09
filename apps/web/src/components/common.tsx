import { Check, Copy, Info } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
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
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { errorMessage } from '@/lib/trpc'
import { cn } from '@/lib/utils'

/**
 * Copies `text` and says whether that worked; resolves to true only when the clipboard has it. `from` is the
 * element the user clicked, to find the dialog it is in.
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
 * it goes inside the open dialog, where the trap leaves it alone.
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
  const host = (from ?? focused)?.closest('[role="dialog"], [role="alertdialog"]') ?? document.body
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
 * An info icon next to a field's label that explains it in a tooltip. Tooltips open on hover and keyboard focus,
 * which a touch screen has neither of, so a tap toggles the text too (a click shows it, Enter toggles it). `label` is
 * the button's accessible name, e.g. "About Build target"; `text` becomes its description while shown. Code in the
 * text is marked with backticks: it shows in monospace and never breaks across lines (`--target` would break after
 * its dashes).
 */
export function InfoTip({ label, text }: { label: string; text: string }) {
  const parts = text.split('`')
  const [open, setOpen] = useState(false)
  /**
   * What a click does, decided when the press begins (the tooltip's own pointerdown handler hides the text): a mouse
   * shows it (hovering showed it already, a click must not hide it), a tap toggles it.
   */
  const clickShows = useRef(true)
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={label}
          className="-my-1 text-muted-foreground"
          onPointerDown={(e) => {
            clickShows.current = e.pointerType === 'mouse' || !open
          }}
          onClick={(e) => {
            // the tooltip would only hide on a click; Enter or Space (detail 0) toggles, as focus showed it
            e.preventDefault()
            setOpen(e.detail === 0 ? !open : clickShows.current)
          }}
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

/** Monospace chip for hostnames, image refs, ports. */
export function Code({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <code className={cn('rounded bg-muted px-1.5 py-0.5 font-mono text-[0.8em]', className)}>{children}</code>
  )
}

/**
 * A confirmation dialog for destructive actions. With `typeToConfirm`, the action stays disabled until the user
 * types that exact text.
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
  children?: ReactNode
}) {
  const [typed, setTyped] = useState('')
  useEffect(() => {
    if (open) setTyped('')
  }, [open])
  const ok = (!typeToConfirm || typed === typeToConfirm) && !confirmDisabled
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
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
