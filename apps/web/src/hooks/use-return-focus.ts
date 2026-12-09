import { type FocusEvent, useCallback, useRef } from 'react'

/**
 * An opener handed on (handOnOpener): a dialog or sheet opened from inside `from`, a dialog that closes as it opens
 * it (the command palette), takes `to()` for its opener, in place of a field of `from`, which is gone by then.
 */
let handedOn: { from: Element; to: () => HTMLElement | null } | null = null

/**
 * For a dialog that closes as it opens another (the command palette, whose entries open sheets and dialogs): what
 * opens from inside `from` gives the focus back to `to()` when it closes (where the focus was before `from` opened,
 * or the page's heading when that is gone). Holds until the next call.
 */
export function handOnOpener(from: Element | null, to: () => HTMLElement | null): void {
  handedOn = from ? { from, to } : null
}

/**
 * Focus handlers for a Radix dialog or sheet with no Trigger, one that a navigation or a plain button opens. Radix
 * gives the focus back to the trigger when it closes, so without one the focus falls to <body> and the next Tab
 * starts over at the top of the page. Spread them on its Content: the focus goes back to what had it when it opened
 * (a service card, a button), while that is still in the page. Opened from the command palette, that is what had the
 * focus before the palette (handOnOpener).
 *
 * `fallback` is where it goes when that is gone by then: the opener was replaced by what the dialog led to (the
 * Space station address section's "Add a domain" link, by the field of the domain just added).
 */
export function useReturnFocus(fallback?: () => HTMLElement | null | undefined) {
  const opener = useRef<HTMLElement | (() => HTMLElement | null) | null>(null)
  // whether this opening's opener is noted yet: only the first focus of an opening says where it came from
  const noted = useRef(false)
  const note = useCallback((el: EventTarget | null) => {
    noted.current = true
    if (handedOn && el instanceof Node && handedOn.from.contains(el)) opener.current = handedOn.to
    else opener.current = el instanceof HTMLElement && el !== document.body ? el : null
  }, [])
  // Radix still moves the focus into the content afterwards: this only notes where it came from
  const onOpenAutoFocus = useCallback(() => note(document.activeElement), [note])
  // A field with autoFocus takes the focus as the content mounts, before Radix would move it. Radix then calls no
  // onOpenAutoFocus (the focus is inside already), so the opener is what that first focus came from.
  const onFocusCapture = useCallback(
    (e: FocusEvent) => {
      if (!noted.current) note(e.relatedTarget)
    },
    [note],
  )
  const onCloseAutoFocus = useCallback(
    (e: Event) => {
      const from = typeof opener.current === 'function' ? opener.current() : opener.current
      opener.current = null
      noted.current = false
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
  return { onOpenAutoFocus, onFocusCapture, onCloseAutoFocus }
}
