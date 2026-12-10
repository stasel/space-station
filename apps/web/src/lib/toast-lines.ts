/**
 * Toasts that say several things. Sonner shows a toast's title and description as one paragraph each, so the line
 * breaks of a string joined with '\n' collapse into spaces and its lines run together. Several lines go in as a list
 * instead: `toastLines` for a description, `messageToast` for a message of several lines (an error listing problems,
 * one per line), whose first line becomes the title. No JSX: unit tests import this file.
 */
import { createElement, type ReactNode } from 'react'

/** A toast's description of the given lines: none, one line as it is, or several as a list (empty lines dropped). */
export function toastLines(lines: readonly string[]): ReactNode {
  const kept = lines.map((l) => l.trim()).filter(Boolean)
  if (kept.length === 0) return undefined
  if (kept.length === 1) return kept[0]
  // the items as separate arguments, not an array: they need no keys
  return createElement(
    'ul',
    { className: 'mt-0.5 list-disc space-y-0.5 ps-4' },
    ...kept.map((l) => createElement('li', null, l)),
  )
}

/**
 * A message of several lines as a toast: its first line the title ("Cannot apply:", or the first problem), the other
 * lines the description's list. A message of one line is the title alone.
 */
export function messageToast(message: string): { title: string; description: ReactNode } {
  const [title = message, ...rest] = message
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  return { title, description: toastLines(rest) }
}
