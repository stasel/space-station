import { type KeyboardEvent, type MouseEvent as ReactMouseEvent, useCallback, useRef } from 'react'

/**
 * For a menu (a context menu, or the one of a "…" button) whose items open a sheet or a dialog: an item's action runs
 * once the menu has closed and given the focus back, not while the menu is still open. A dialog or sheet opened from
 * the menu then notes the element the focus went back to as its opener (useReturnFocus), and gives the focus back
 * there when it closes, rather than to the menu's item, which is gone by then; and its focus trap never fights the
 * menu's, which holds the focus until the menu has animated out.
 *
 * Spread `contentProps` on the ContextMenuContent or DropdownMenuContent and hand each item's action to `later` from
 * its onSelect. An item that must act in the click itself (a link, a copy to the clipboard, which browsers allow only
 * in a user's gesture) acts in onSelect instead.
 *
 * `returnTo` is where the focus goes when the menu closes, after an item, Escape or a click outside: a card's menu
 * gives it to the card, a "…" button's to that button, whether the menu was opened with the keyboard or the mouse (a right click does not focus a
 * button in every browser); the project canvas's to the project's heading, as a right click on empty space leaves it
 * on <body>, from where the next Tab would start over at the top of the page. When `returnTo` gives nothing still in
 * the page, Radix gives the focus back to what had it before the menu opened. What took the focus while the menu went
 * keeps it.
 *
 * A contextmenu event inside the open menu opens no browser menu over it: a right click on an item, or the
 * context-menu key's own event, which Windows browsers fire as the key comes up, by when the menu (opened as it went
 * down, openMenuFromKeyboard) has the focus. A link item keeps the browser's menu, for its link.
 */
export function useMenuActions(returnTo: () => HTMLElement | null | undefined) {
  const pending = useRef<(() => void) | null>(null)
  const later = useCallback((action: () => void) => {
    pending.current = action
  }, [])
  const onCloseAutoFocus = useCallback(
    (e: Event) => {
      const action = pending.current
      pending.current = null
      // The menu has left the page by now, and the focus with it, for <body>. Something that took the focus while the
      // menu animated out keeps it, as with useReturnFocus: neither `returnTo` nor Radix (what had the focus before
      // the menu) pulls it back
      const active = document.activeElement
      if (active && active !== document.body) e.preventDefault()
      else {
        const to = returnTo()
        if (to?.isConnected) {
          e.preventDefault()
          to.focus({ preventScroll: true })
        }
      }
      action?.()
    },
    [returnTo],
  )
  return { later, contentProps: { onCloseAutoFocus, onContextMenu: keepOwnMenu } }
}

function keepOwnMenu(e: ReactMouseEvent<HTMLElement>): void {
  if (!(e.target instanceof Element && e.target.closest('a[href]'))) e.preventDefault()
}

/**
 * The context-menu key or Shift+F10 on a context menu's trigger (a focused service card): opens its menu, as a right
 * click would, near the trigger's top left corner. Radix opens a context menu only on a contextmenu event, which
 * browsers fire for these keys on some systems only (on a Mac, for neither). The key's own default is prevented, so a
 * browser that would fire one as the key goes down does not open the menu a second time, and a synthetic event opens
 * it; the menu then starts on its first item, as after any key. One fired as the key comes up (Windows) finds the
 * menu open, which keeps it from opening the browser's own (useMenuActions).
 *
 * Only for the key pressed on the trigger itself: one that comes up from inside it (a card's link) is left to the
 * browser, which opens that element's own menu, as a right click on the link does.
 */
export function openMenuFromKeyboard(e: KeyboardEvent<HTMLElement>): void {
  if (e.target !== e.currentTarget) return
  const plain = !e.altKey && !e.ctrlKey && !e.metaKey
  if (!plain || !(e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey))) return
  e.preventDefault()
  const box = e.currentTarget.getBoundingClientRect()
  e.currentTarget.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: box.left + 16,
      clientY: box.top + 16,
    }),
  )
}
