import { useEffect, useState } from 'react'

/**
 * `value`, once it has stopped changing for `ms`: for queries that should not run on every keystroke. `value` is
 * compared by identity, so pass a primitive (a string; JSON for settings): an object made anew each render changes
 * every render, and each timer that sets it renders again, so it never settles.
 */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}
