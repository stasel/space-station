import { useEffect, useRef } from 'react'

/**
 * Runs `reset` when a dialog opens, and not again while it stays open: a live refetch gives the data it starts from
 * a new identity, which must not wipe what is being typed.
 */
export function useOnOpen(open: boolean, reset: () => void): void {
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open && !wasOpen.current) reset()
    wasOpen.current = open
  }, [open, reset])
}
