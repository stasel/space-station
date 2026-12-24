import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Bell } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { unreadBadge } from '@/lib/inbox'
import { trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'

/**
 * The bell at the right end of every page's top bar: opens the Notifications page. Its badge counts what was not seen
 * there yet, red while a problem is among it and blue when it is only news. Live: the server says when one comes in
 * or was read (lib/live.ts, `notifications`).
 */
export function NotificationBell() {
  const unread = useQuery(trpc.inbox.unread.queryOptions())
  const badge = unreadBadge(unread.data)
  return (
    <Button size="icon-sm" variant="ghost" className="relative" asChild>
      <Link to="/notifications" aria-label={badge ? `Notifications, ${badge.words}` : 'Notifications'}>
        <Bell />
        {badge && (
          <span
            aria-hidden
            data-tone={badge.tone}
            className={cn(
              'pointer-events-none absolute -top-1 -right-1 h-4 min-w-4 rounded-full px-1 text-center font-semibold text-[10px] text-white tabular-nums leading-4',
              badge.tone === 'problem' ? 'bg-red-600' : 'bg-blue-600',
            )}
          >
            {badge.text}
          </span>
        )}
      </Link>
    </Button>
  )
}
