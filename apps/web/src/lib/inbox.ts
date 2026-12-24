/** The notification center's bell and page (components/notification-bell.tsx, pages/notifications.tsx). */

/** What the bell shows: red while a problem is unread, blue when all that is unread is news; null for no badge. */
export function unreadBadge(
  unread: { total: number; problems: number } | undefined,
): { tone: 'problem' | 'news'; text: string; words: string } | null {
  if (!unread || unread.total === 0) return null
  const { total, problems } = unread
  return {
    tone: problems > 0 ? 'problem' : 'news',
    text: total > 99 ? '99+' : String(total),
    words: `${total} unread${problems > 0 ? `, ${problems} ${problems === 1 ? 'problem' : 'problems'}` : ''}`,
  }
}

/** A notification's path (`/projects/shop?service=api&deployment=…`) in the parts the router's links take. */
export function pathParts(path: string): { to: string; search: Record<string, string>; hash?: string } {
  const url = new URL(path, 'http://space-station')
  return {
    to: url.pathname,
    search: Object.fromEntries(url.searchParams),
    ...(url.hash && { hash: url.hash.slice(1) }),
  }
}
