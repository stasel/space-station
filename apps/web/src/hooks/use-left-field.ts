import { useCallback, useEffect, useRef, useState } from 'react'
import { type PressWatch, watchPresses } from '@/lib/press-watch'

/** The presses of the page, watched from the first field that asks on (lib/press-watch.ts). */
let presses: PressWatch | null = null
const watched = (): PressWatch => {
  presses ??= watchPresses(window)
  return presses
}

/**
 * Whether a field was left, for a field that says what is wrong with it only once the user has been there (an empty
 * subdomain is no error while it is being typed). What it then says appears under the field and moves what is below
 * it. Left with a click elsewhere, the field is marked only once that click is over: marked as the press moves the
 * focus, the line would push the button pressed (a section's Reset, a dialog's Cancel) away from under the pointer
 * before the release, and the click would miss it. Left with the keyboard, it is marked in the next task, whatever
 * press came before (one whose release the page never saw, a right-click's context menu, holds nothing back:
 * lib/press-watch.ts). The field's aria-invalid and its description change with it, so a screen reader says the
 * problem when it comes back to the field.
 *
 * Spread `onBlur` on the field; `mark` marks it at once (Enter in it), `reset` forgets it (a dialog opened again).
 */
export function useLeftField(): { left: boolean; onBlur: () => void; mark: () => void; reset: () => void } {
  const [left, setLeft] = useState(false)
  const pending = useRef<(() => void) | null>(null)
  const cancel = useCallback(() => {
    pending.current?.()
    pending.current = null
  }, [])
  useEffect(() => {
    watched()
    // a field that goes away (its row removed by the very click that left it) marks nothing
    return cancel
  }, [cancel])
  const onBlur = useCallback(() => {
    cancel()
    pending.current = watched().afterPress(() => {
      pending.current = null
      setLeft(true)
    })
  }, [cancel])
  const mark = useCallback(() => {
    cancel()
    setLeft(true)
  }, [cancel])
  const reset = useCallback(() => {
    cancel()
    setLeft(false)
  }, [cancel])
  return { left, onBlur, mark, reset }
}
