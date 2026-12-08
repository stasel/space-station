import { useCallback, useRef } from 'react'

/**
 * Focus handlers for a Radix dialog or sheet with no Trigger, one that a navigation or a plain button opens. Radix
 * gives the focus back to the trigger when it closes, so without one the focus falls to <body> and the next Tab
 * starts over at the top of the page. Spread them on its Content: the focus goes back to what had it when it opened
 * (a service card, a button), while that is still in the page.
 */
export function useReturnFocus() {
  const opener = useRef<HTMLElement | null>(null)
  // Radix still moves the focus into the content afterwards: this only notes where it came from
  const onOpenAutoFocus = useCallback(() => {
    const el = document.activeElement
    opener.current = el instanceof HTMLElement && el !== document.body ? el : null
  }, [])
  const onCloseAutoFocus = useCallback((e: Event) => {
    const el = opener.current
    opener.current = null
    // gone with its page, or something else has the focus by now (a sheet that opened in this one's place)
    const active = document.activeElement
    if (!el?.isConnected || (active && active !== document.body)) return
    e.preventDefault()
    // the page behind didn't move (the project page's navigations keep its scroll), and neither does this
    el.focus({ preventScroll: true })
  }, [])
  return { onOpenAutoFocus, onCloseAutoFocus }
}
