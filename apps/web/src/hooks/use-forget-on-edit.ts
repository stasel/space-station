import { useEffect } from 'react'

/** Like JSON, but tells NaN (invalid number text) apart from null (an empty field). */
const fingerprint = (v: unknown) =>
  JSON.stringify(v, (_key, x) => (typeof x === 'number' && Number.isNaN(x) ? 'NaN' : x))

/**
 * Forgets how a save went (`reset`, the mutation's) once the edits it sent change, a form's Reset included: why the
 * server refused it is about what was typed then, and that it was saved no longer holds (a section's `saved`). Not one
 * still under way (`pending`): its refusal could then no longer be shown.
 */
export function useForgetOnEdit(reset: () => void, edits: unknown, pending = false): void {
  const key = fingerprint(edits)
  // biome-ignore lint/correctness/useExhaustiveDependencies: forgets whenever the edits change
  useEffect(() => {
    if (!pending) reset()
  }, [key, reset])
}
