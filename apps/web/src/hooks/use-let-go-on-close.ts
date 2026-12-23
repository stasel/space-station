import { useEffect } from 'react'

/**
 * Lets go of a dialog's save when the dialog is closed while it runs (Cancel, Escape). What was sent is still made,
 * and the mutation's own onSuccess still says so in a toast. The callbacks given to `mutate` no longer run, though:
 * what closes the dialog, which may be open again by then for something else, and what goes on to the thing made (a
 * page to open, a caller to tell) belong there, as the user cancelled them.
 */
export function useLetGoOnClose(open: boolean, save: { isPending: boolean; reset: () => void }): void {
  const { isPending, reset } = save
  useEffect(() => {
    if (!open && isPending) reset()
  }, [open, isPending, reset])
}
