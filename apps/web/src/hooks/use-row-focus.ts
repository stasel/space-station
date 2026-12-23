import { type RefObject, useEffect, useState } from 'react'

/**
 * Where the focus goes after a row of a list editor is removed (`removed`, right after the change): to the row that
 * takes its place, or the one before it, or, with none left, to `fallback`, the button that adds one. The button
 * pressed goes with its row, and the browser would drop the focus to the page, which a sheet then takes: a keyboard
 * user's next Tab would start over at its top.
 *
 * `find` gives what takes the focus in the row at an index, as the page shows the list after the change (a remove
 * button, the row's first field). `focusRow` moves it there after any other change (a row added).
 */
export function useRowFocus(
  find: (index: number) => HTMLElement | null | undefined,
  fallback: RefObject<HTMLElement | null>,
): { focusRow: (index: number) => void; removed: (index: number, length: number) => void } {
  /** The row that takes the focus once the change is on the page (-1: the fallback). */
  const [row, setRow] = useState<number | null>(null)
  useEffect(() => {
    if (row === null) return
    ;((row >= 0 ? find(row) : null) ?? fallback.current)?.focus()
    setRow(null)
  }, [row, find, fallback])
  return {
    focusRow: setRow,
    /** `length`: how many rows there were, the removed one included. */
    removed: (index, length) => setRow(length > 1 ? Math.min(index, length - 2) : -1),
  }
}
