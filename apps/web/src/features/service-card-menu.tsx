/**
 * A service card's context menu: a right click on the card, a long press on a touch screen, or the context-menu key
 * or Shift+F10 on the focused card (openMenuFromKeyboard). It is another way to what the service sheet and the
 * command palette offer: the sheet's tabs, the General tab's controls, the service's address and private hostname,
 * and duplicating, discarding or deleting it. serviceMenu (lib/service-actions.ts) says which items it has and which can run now,
 * by the same rule as the sheet's controls; the actions and dialogs are the sheet's own (features/service-actions.tsx),
 * so the confirmations, toasts and audit entries are the same. An item that cannot run stays in its place, dimmed:
 * it can take the focus, so a screen reader reads the reason (its description), and a mouse shows it on hover (its
 * title), but it does nothing. Each item is one line: reasons written out made the menu busy.
 *
 * The focus goes back to the card when the menu closes, and what an item opens (the sheet, a dialog) only opens then,
 * so it gives the focus back to the card in turn (useMenuActions).
 */
import {
  Check,
  CircleArrowUp,
  Copy,
  CopyPlus,
  ExternalLink,
  History,
  type LucideIcon,
  Play,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Settings2,
  Square,
  SquareTerminal,
  Trash2,
  Undo2,
} from 'lucide-react'
import { Fragment, type ReactElement, type ReactNode, useId, useState } from 'react'
import { copyText } from '@/components/common'
import { pageHeading } from '@/components/page'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import {
  DeleteServiceDialog,
  DiscardStagedDialog,
  DuplicateServiceDialog,
  type OnDuplicated,
  type useServiceActions,
  useStartStop,
} from '@/features/service-actions'
import type { ServiceCardData } from '@/features/service-card'
import { useMenuActions } from '@/hooks/use-menu-actions'
import {
  type ServiceControl,
  type ServiceMenuAction,
  type ServiceMenuItem,
  serviceMenu,
} from '@/lib/service-actions'
import type { ServiceTab } from '@/lib/service-tabs'

const ICONS: Record<ServiceMenuAction, LucideIcon> = {
  open: Settings2,
  logs: ScrollText,
  terminal: SquareTerminal,
  deployments: History,
  stop: Square,
  start: Play,
  restart: RotateCcw,
  redeploy: RefreshCw,
  update: CircleArrowUp,
  'open-url': ExternalLink,
  'copy-hostname': Copy,
  duplicate: CopyPlus,
  discard: Undo2,
  keep: Check,
  delete: Trash2,
}

/** "https://app.example.com:8443" → "app.example.com:8443" */
const host = (url: string) => url.replace(/^https?:\/\//, '')

export function ServiceCardMenu({
  service: s,
  actions,
  pending,
  card,
  onOpen,
  onDuplicated,
  children,
}: {
  service: ServiceCardData
  /** The card's own (useServiceActions). */
  actions: ReturnType<typeof useServiceActions>
  /** The control running on the service, from this menu or the sheet (useRunningControl): the controls wait for it. */
  pending: ServiceControl | null
  /** The card, which gets the focus back when the menu closes. */
  card: () => HTMLElement | null
  /** Opens the service's sheet, on General or on this tab. */
  onOpen: (tab?: ServiceTab) => void
  /** A copy of the service is staged: its slug. */
  onDuplicated: OnDuplicated
  /** The card: the menu's trigger. */
  children: ReactElement
}) {
  const [deleting, setDeleting] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [duplicating, setDuplicating] = useState(false)
  const { later, contentProps } = useMenuActions(card)
  const id = { id: s.id }
  const startStop = useStartStop(s, actions, { focusFallback: card })
  const run = (action: ServiceMenuAction, e: Event) => {
    switch (action) {
      case 'open':
        return later(() => onOpen())
      case 'logs':
      case 'terminal':
      case 'deployments':
        return later(() => onOpen(action))
      case 'stop':
      case 'start':
        // after the menu has closed: it may ask first, in a dialog
        return later(() => startStop.run(action))
      case 'restart':
        return actions.restart.mutate(id)
      case 'redeploy':
        return actions.redeploy.mutate(id)
      case 'update':
        return actions.update.mutate(id)
      case 'copy-hostname':
        // in the click itself: browsers let a page write to the clipboard only then
        return void copyText(s.privateDomain, undefined, e.target instanceof Element ? e.target : undefined)
      case 'duplicate':
        return later(() => setDuplicating(true))
      case 'discard':
        return later(() => setDiscarding(true))
      case 'keep':
        return actions.keep.mutate(id)
      case 'delete':
        return later(() => setDeleting(true))
      // a link: the browser opens it
      case 'open-url':
        return
    }
  }
  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
        <ContextMenuContent className="w-56" aria-label={`${s.name} actions`} {...contentProps}>
          {serviceMenu(s, pending).map((group, i) => (
            <Fragment key={group[0]?.action ?? i}>
              {i > 0 && <ContextMenuSeparator />}
              {group.map((item) =>
                item.action === 'open-url' ? (
                  <OpenUrl key={item.action} urls={s.urls} />
                ) : (
                  <Entry
                    key={item.action}
                    item={item}
                    variant={item.action === 'delete' ? 'destructive' : undefined}
                    onSelect={(e) => run(item.action, e)}
                  />
                ),
              )}
            </Fragment>
          ))}
        </ContextMenuContent>
      </ContextMenu>
      {/* a new service's card goes with it: the focus then goes to the project's heading */}
      <DeleteServiceDialog
        service={s}
        open={deleting}
        onOpenChange={setDeleting}
        focusFallback={pageHeading}
      />
      <DiscardStagedDialog service={s} open={discarding} onOpenChange={setDiscarding} />
      {startStop.dialog}
      <DuplicateServiceDialog
        service={s}
        open={duplicating}
        onOpenChange={setDuplicating}
        onDuplicated={onDuplicated}
      />
    </>
  )
}

/**
 * An item on one line. The reason it cannot run, or else what it does beyond its label (`note`), is its description
 * (an sr-only span, for screen readers) and its title (for a mouse, on hover); nothing of it is printed. An item that
 * cannot run is `aria-disabled` but not Radix's `disabled`, which would skip it on the arrow keys, and a screen reader
 * would never get to the reason; it is dimmed as a whole, and choosing it does nothing and keeps the menu open. Its
 * pointer events stay on (plain pointer-events-auto, not -unless-modal: the item is inside the menu's own modal
 * layer), or the title would never show.
 */
function Entry({
  item,
  variant,
  onSelect,
}: {
  item: ServiceMenuItem
  variant?: 'destructive'
  onSelect: (e: Event) => void
}) {
  const id = useId()
  const Icon = ICONS[item.action]
  const off = item.unavailable !== null
  const detail = item.unavailable ?? item.note ?? null
  return (
    <ContextMenuItem
      variant={variant}
      textValue={item.label}
      aria-labelledby={`${id}-label`}
      aria-describedby={detail ? `${id}-detail` : undefined}
      aria-disabled={off || undefined}
      data-disabled={off ? '' : undefined}
      title={detail ?? undefined}
      className="data-disabled:pointer-events-auto"
      onSelect={(e) => (off ? e.preventDefault() : onSelect(e))}
    >
      <Icon />
      <span id={`${id}-label`}>{item.label}</span>
      {detail && (
        <span id={`${id}-detail`} className="sr-only">
          {detail}
        </span>
      )}
    </ContextMenuItem>
  )
}

/** A link's label and, under it, where it goes (truncated; the link has it in full). */
function Lines({
  label,
  labelId,
  detail,
  detailId,
}: {
  label: ReactNode
  labelId: string
  detail: string | null
  detailId: string
}) {
  return (
    <span className="flex min-w-0 flex-col">
      <span id={labelId}>{label}</span>
      {detail && (
        <span id={detailId} className="truncate text-muted-foreground text-xs">
          {detail}
        </span>
      )}
    </span>
  )
}

/**
 * Open URL: a link in a new tab, so the browser opens it (a middle click too). The card shows the first address; a
 * service with more lists them all in a submenu.
 */
function OpenUrl({ urls }: { urls: readonly string[] }) {
  const id = useId()
  const [only] = urls
  if (urls.length === 1 && only)
    return (
      <ContextMenuItem
        asChild
        textValue="Open URL"
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-url`}
        className="items-start"
      >
        <a href={only} target="_blank" rel="noreferrer">
          <ExternalLink className="mt-0.5" />
          <Lines label="Open URL" labelId={`${id}-label`} detail={host(only)} detailId={`${id}-url`} />
        </a>
      </ContextMenuItem>
    )
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger>
        <ExternalLink />
        Open URL
      </ContextMenuSubTrigger>
      <ContextMenuSubContent className="max-w-80">
        {urls.map((u) => (
          <ContextMenuItem key={u} asChild>
            <a href={u} target="_blank" rel="noreferrer">
              <span className="truncate">{host(u)}</span>
            </a>
          </ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  )
}
