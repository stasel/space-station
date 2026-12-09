import { useCallback, useRef } from 'react'

/**
 * Focus handlers for a Radix dialog or sheet with no Trigger, one that a navigation or a plain button opens. Radix
 * gives the focus back to the trigger when it closes, so without one the focus falls to <body> and the next Tab
 * starts over at the top of the page. Spread them on its Content: the focus goes back to what had it when it opened
 * (a service card, a button), while that is still in the page.
 *
 * `fallback` is where it goes when that is gone by then: the opener was replaced by what the dialog led to (the
 * Space station address section's "Add a domain" link, by the field of the domain just added).
 */
export function useReturnFocus(fallback?: () => HTMLElement | null | undefined) {
  const opener = useRef<HTMLElement | null>(null)
  // Radix still moves the focus into the content afterwards: this only notes where it came from
  const onOpenAutoFocus = useCallback(() => {
    const el = document.activeElement
    opener.current = el instanceof HTMLElement && el !== document.body ? el : null
  }, [])
  const onCloseAutoFocus = useCallback(
    (e: Event) => {
      const from = opener.current
      opener.current = null
      // something else has the focus by now (a sheet that opened in this one's place)
      const active = document.activeElement
      if (active && active !== document.body) return
      // the opener gone with its page, and no fallback either: Radix's own default, which leaves it on <body>
      const el = from?.isConnected ? from : fallback?.()
      if (!el?.isConnected) return
      e.preventDefault()
      // the page behind didn't move (the project page's navigations keep its scroll), and neither does this
      el.focus({ preventScroll: true })
    },
    [fallback],
  )
  return { onOpenAutoFocus, onCloseAutoFocus }
}
