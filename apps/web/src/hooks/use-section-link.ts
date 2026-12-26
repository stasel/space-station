import { useLocation } from '@tanstack/react-router'
import { type MouseEvent, useEffect } from 'react'
import { sectionTitleId } from '@/components/page'

/**
 * Links to a section of a page (`/settings#notifications`), from the command palette, a notification or another page.
 * The section needs that `id` (components/page.tsx `Section`), which lets its heading take the focus.
 */

/**
 * Scrolls the section into view and moves the focus to its heading, as following a link to an anchor does: the next
 * Tab goes on from there, and a screen reader says where it landed.
 */
export function showSection(id: string): void {
  document.getElementById(id)?.scrollIntoView({ block: 'start' })
  document.getElementById(sectionTitleId(id))?.focus({ preventScroll: true })
}

/**
 * Whether this tab is at the section's URL already. The router ignores a link to the URL it is at (no new history
 * entry, so the section is not scrolled to again), so a link or the command palette shows the section itself then.
 */
export const atSection = (page: '/settings' | '/domains' | '/system', id: string): boolean =>
  window.location.pathname === page && window.location.hash === `#${id}`

/** The onClick of such a link: shows the section itself when the tab is at its URL, and leaves the rest to the link. */
export const onSectionLinkClick =
  (page: Parameters<typeof atSection>[0], id: string) =>
  (e: MouseEvent): void => {
    // a click that opens a new tab or window is the browser's
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !atSection(page, id)) return
    e.preventDefault()
    showSection(id)
  }

/**
 * The navigations (the router's history keys) a section was shown for. Module state, so it outlives the page: Back or
 * Forward to one of them leaves the page as the router restores it, the scroll it had and the focus where it is,
 * rather than move the focus to the section again. A reload starts afresh.
 */
const shownFor = new Set<string>()

/**
 * For the section itself: shows it when the URL's hash names it, once what is above it on the page has loaded
 * (`ready`), or that would push it down again. The router scrolls to a hash only as the page renders, when the page
 * may still show its spinner. Once per navigation: a refetch, the user's own scrolling since, and a return to it by
 * Back or Forward are left alone.
 */
export function useSectionLink(id: string, ready = true): void {
  const location = useLocation()
  const navigation = location.state.__TSR_key ?? location.href
  useEffect(() => {
    if (!ready || location.hash !== id || shownFor.has(navigation)) return
    shownFor.add(navigation)
    showSection(id)
  }, [id, ready, location.hash, navigation])
}
