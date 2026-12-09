/**
 * How the service sheet learns which of its parts hold edits that are not staged (or saved) yet: the settings
 * sections and the raw variables editor report here by their title, so the sheet marks their tabs and asks before it
 * closes and throws the edits away. Outside the sheet (the shared variables) nothing listens and the context is null.
 */
import { createContext, useContext, useEffect } from 'react'

export const UnstagedEditsContext = createContext<((section: string, dirty: boolean) => void) | null>(null)

/** Reports whether `section` holds unstaged edits now, and that it holds none once it unmounts. */
export function useReportUnstaged(section: string, dirty: boolean) {
  const report = useContext(UnstagedEditsContext)
  useEffect(() => {
    report?.(section, dirty)
    return () => report?.(section, false)
  }, [report, section, dirty])
}
