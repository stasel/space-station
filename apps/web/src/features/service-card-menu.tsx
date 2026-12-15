/**
 * A service card's context menu: a right click on the card, a long press on a touch screen, or the context-menu key
 * or Shift+F10 on the focused card (openMenuFromKeyboard). It is another way to what the service sheet and the
 * command palette offer: the sheet's tabs, the General tab's controls, the service's address and private hostname,
 * and duplicating, discarding or deleting it. serviceMenu (lib/service-actions.ts) says which items it has and which can run now,
 * by the same rule as the sheet's controls; the actions and dialogs are the sheet's own (features/service-actions.tsx),
 * so the confirmations, toasts and audit entries are the same. An item that cannot run stays in its place and says
 * why: it can take the focus, so a screen reader reads the reason, but does nothing.
 *
 * The focus goes back to the card when the menu closes, and what an item opens (the sheet, a dialog) only opens then,
 * so it gives the focus back to the card in turn (useMenuActions).
 */
import {
  Check,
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
  type useServiceActions,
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
import { cn } from '@/lib/utils'

const ICONS: Record<ServiceMenuAction, LucideIcon> = {
  open: Settings2,
  logs: ScrollText,
  deployments: History,
  stop: Square,
  start: Play,
  restart: RotateCcw,
  redeploy: RefreshCw,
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
  onDuplicated: (slug: string) => void
  /** The card: the menu's trigger. */
  children: ReactElement
}) {
  const [deleting, setDeleting] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [duplicating, setDuplicating] = useState(false)
  const { later, contentProps } = useMenuActions(card)
  const id = { id: s.id }
  const run = (action: ServiceMenuAction, e: Event) => {
    switch (action) {
      case 'open':
        return later(() => onOpen())
      case 'logs':
      case 'deployments':
        return later(() => onOpen(action))
      case 'stop':
        return actions.stop.mutate(id)
      case 'start':
        return actions.start.mutate(id)
      case 'restart':
        return actions.restart.mutate(id)
      case 'redeploy':
        return actions.redeploy.mutate(id)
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
        <ContextMenuContent className="w-64" aria-label={`${s.name} actions`} {...contentProps}>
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
 * An item, with the reason it cannot run under its label, or else what it does beyond its label (`note`). Such an item
 * is `aria-disabled` but not Radix's `disabled`, which would skip it on the arrow keys, and a screen reader would never
 * get to the reason; choosing it does nothing and keeps the menu open. The label names it, the line under it describes
 * it. Only its icon and label are dimmed: the reason is there to be read.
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
      className="items-start data-disabled:opacity-100"
      onSelect={(e) => (off ? e.preventDefault() : onSelect(e))}
    >
      <Icon className={cn('mt-0.5', off && 'opacity-50')} />
      <Lines
        label={item.label}
        labelId={`${id}-label`}
        dimmed={off}
        detail={detail}
        detailId={`${id}-detail`}
      />
    </ContextMenuItem>
  )
}

/**
 * The label and, under it, a smaller line: why it cannot run, or what it does beyond its label, in full over as many
 * lines as it takes; or where a link goes (`truncate`), which its link has in full.
 */
function Lines({
  label,
  labelId,
  dimmed = false,
  detail,
  detailId,
  truncate = false,
}: {
  label: ReactNode
  labelId: string
  dimmed?: boolean
  detail: string | null
  detailId: string
  truncate?: boolean
}) {
  return (
    <span className="flex min-w-0 flex-col">
      <span id={labelId} className={cn(dimmed && 'opacity-50')}>
        {label}
      </span>
      {detail && (
        <span id={detailId} className={cn('text-muted-foreground text-xs', truncate && 'truncate')}>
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
          <Lines
            label="Open URL"
            labelId={`${id}-label`}
            detail={host(only)}
            detailId={`${id}-url`}
            truncate
          />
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
