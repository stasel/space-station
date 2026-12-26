/**
 * The Notifications page, which the bell in the top bar opens: every message Space station made (inbox.*,
 * apps/server/src/notify/inbox.ts), with or without a channel that takes it. Showing them marks them as read; each can
 * be removed, or all of them.
 */
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { CircleCheck, Info, type LucideIcon, Settings, Trash2, TriangleAlert, X } from 'lucide-react'
import { useEffect, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import { ConfirmDialog, EmptyHint, LoadError, Loading } from '@/components/common'
import { PageBody, PageHeader, PageTitle, pageHeading } from '@/components/page'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Spinner } from '@/components/ui/spinner'
import { NOTIFICATIONS_SECTION_ID } from '@/features/notification-settings'
import { useRowFocus } from '@/hooks/use-row-focus'
import { dateTime, timeAgo } from '@/lib/format'
import { pathParts } from '@/lib/inbox'
import { toastError } from '@/lib/toast-error'
import { type RouterOutputs, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'

type Item = RouterOutputs['inbox']['list']['items'][number]

const ICONS: Record<Item['severity'], { icon: LucideIcon; className: string }> = {
  error: { icon: TriangleAlert, className: 'text-destructive' },
  warning: { icon: TriangleAlert, className: 'text-warning' },
  success: { icon: CircleCheck, className: 'text-success' },
  info: { icon: Info, className: 'text-sky-400' },
}

export function NotificationsPage() {
  const qc = useQueryClient()
  const list = useInfiniteQuery(
    trpc.inbox.list.infiniteQueryOptions({}, { getNextPageParam: (last) => last.next ?? undefined }),
  )
  const items = list.data?.pages.flatMap((p) => p.items) ?? []
  const isNew = useSeen(items)
  useEveryMinute()
  // while the dialog is open, the newest message when it opened: one that comes in behind it stays
  const [clearUpTo, setClearUpTo] = useState<number | null>(null)
  const reload = () => qc.invalidateQueries({ queryKey: trpc.inbox.pathKey() })
  const clear = useMutation(
    trpc.inbox.clear.mutationOptions({
      onSuccess: async () => {
        // the button that opened the dialog goes with the list: gone before the dialog gives the focus back
        await reload()
        setClearUpTo(null)
      },
      onError: (e) => toastError(e),
    }),
  )
  // the button pressed goes with its row: the focus goes to the next row's, or to the page's heading
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const heading = useRef<HTMLElement | null>(null)
  const { removed } = useRowFocus((i) => buttons.current[i], heading)
  const remove = useMutation(trpc.inbox.remove.mutationOptions({ onError: (e) => toastError(e) }))
  const removeAt = (index: number, id: number) => {
    if (remove.isPending) return
    remove.mutate(
      { id },
      {
        onSuccess: async () => {
          await reload()
          heading.current = pageHeading()
          removed(index, items.length)
        },
      },
    )
  }
  const newest = items[0]?.id
  return (
    <>
      <PageHeader crumbs={[{ label: 'Notifications' }]} />
      <PageBody>
        <PageTitle
          title="Notifications"
          info="What needed you, and what went well again: deploys, services, updates, certificates, database copies and disks that are nearly full. Each is kept for 90 days, the newest 1000 at most. A channel sends them to your phone or a webhook too."
          actions={
            <>
              <Button size="sm" variant="outline" asChild>
                <Link to="/settings" hash={NOTIFICATIONS_SECTION_ID}>
                  <Settings />
                  Channels
                </Link>
              </Button>
              {newest !== undefined && (
                <Button size="sm" variant="outline" onClick={() => setClearUpTo(newest)}>
                  <Trash2 />
                  Clear all
                </Button>
              )}
            </>
          }
        />
        {list.isPending ? (
          <Loading />
        ) : !list.data ? (
          <LoadError error={list.error} retrying={list.isFetching} onRetry={() => void list.refetch()} />
        ) : items.length === 0 ? (
          <EmptyHint>No notifications.</EmptyHint>
        ) : (
          <Card className="py-0">
            <ul className="divide-y">
              {items.map((item, i) => (
                <Row
                  key={item.id}
                  item={item}
                  isNew={isNew(item)}
                  onRemove={() => removeAt(i, item.id)}
                  removeRef={(el) => {
                    buttons.current[i] = el
                  }}
                />
              ))}
            </ul>
          </Card>
        )}
        {list.hasNextPage && (
          <div className="mt-3 flex justify-center">
            <Button
              size="sm"
              variant="outline"
              disabled={list.isFetchingNextPage}
              onClick={() => list.fetchNextPage()}
            >
              {list.isFetchingNextPage && <Spinner />}
              Older notifications
            </Button>
          </div>
        )}
        <ConfirmDialog
          open={clearUpTo !== null}
          onOpenChange={(open) => !open && setClearUpTo(null)}
          title="Clear all notifications?"
          description="They are removed for good. Your services are not affected."
          confirmLabel="Clear all"
          pending={clear.isPending}
          onConfirm={() => clearUpTo !== null && clear.mutate({ upTo: clearUpTo })}
          focusFallback={pageHeading}
        />
      </PageBody>
    </>
  )
}

function Row({
  item,
  isNew,
  onRemove,
  removeRef,
}: {
  item: Item
  isNew: boolean
  onRemove: () => void
  removeRef: (el: HTMLButtonElement | null) => void
}) {
  const { icon: Icon, className } = ICONS[item.severity]
  return (
    <li className="flex items-start gap-3 px-4 py-3 text-sm">
      <Icon aria-hidden className={cn('mt-0.5 size-4 shrink-0', className)} />
      {/* on a phone the time is under the message: beside it, it would leave the text a third of the screen */}
      <div className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-start gap-2">
            <p className="min-w-0 break-words font-medium">
              {isNew && <span className="sr-only">New: </span>}
              {item.path === null ? (
                item.title
              ) : (
                <Link {...pathParts(item.path)} className="underline-offset-4 hover:underline">
                  {item.title}
                </Link>
              )}
            </p>
            {isNew && <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-blue-500" />}
          </div>
          <p className="whitespace-pre-line break-words text-muted-foreground text-xs">{item.message}</p>
        </div>
        <time
          dateTime={new Date(item.at).toISOString()}
          title={dateTime(item.at)}
          className="mt-0.5 shrink-0 text-muted-foreground text-xs"
        >
          {timeAgo(item.at)}
        </time>
      </div>
      <Button
        ref={removeRef}
        size="icon-xs"
        variant="ghost"
        aria-label={`Remove ${item.title}`}
        // not the second click of a double click: the next row has taken this one's place by then
        onClick={(e) => e.detail <= 1 && onRemove()}
      >
        <X />
      </Button>
    </li>
  )
}

const onVisibility = (fn: () => void) => {
  document.addEventListener('visibilitychange', fn)
  return () => document.removeEventListener('visibilitychange', fn)
}

/** Renders the page again every minute, so "just now" does not stand there for hours. */
function useEveryMinute(): void {
  const [, tick] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    const timer = setInterval(tick, 60_000)
    return () => clearInterval(timer)
  }, [])
}

/**
 * Marks everything as read, once somebody can see the page: one that comes in while the tab is in the background
 * waits. Answers which were new on this visit, among the older ones loaded later too, so their mark stays until the
 * page is left.
 */
function useSeen(items: readonly Item[]): (item: Item) => boolean {
  const visible = useSyncExternalStore(onVisibility, () => document.visibilityState === 'visible')
  // the oldest that was unread when the page was opened: those read before are all older, as reading takes every one
  const [newFrom, setNewFrom] = useState<number | null>(null)
  const { mutate } = useMutation(
    trpc.inbox.markRead.mutationOptions({ onSuccess: (r) => setNewFrom((from) => from ?? r.newFrom) }),
  )
  const newest = items.find((i) => !i.read)?.id
  useEffect(() => {
    if (visible && newest !== undefined) mutate({ upTo: newest })
  }, [visible, newest, mutate])
  return (item) => !item.read || (newFrom !== null && item.id >= newFrom)
}
