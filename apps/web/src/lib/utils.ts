import { type ClassValue, clsx } from 'clsx'
import type { MouseEvent } from 'react'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

/** An Apple computer, phone or tablet, whose shortcuts take Cmd where the others take Ctrl. */
export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent)

/** Saves text as a file. The object URL lives a moment longer than the click, which some browsers need. */
export function downloadText(filename: string, text: string, type = 'text/plain'): void {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/**
 * Whether a click on a table row asks for the row's own action (the Resources page: the service's Metrics tab; the
 * Volumes page: the volume's files). Not a click on a link or a button in the row, which act for themselves; not one
 * in what the row shows elsewhere on the page (a tooltip: React hands its clicks to the row too); not a modified
 * click (the browser's: a new tab); and not the end of a text selection.
 */
export function isRowClick(e: MouseEvent<HTMLElement>): boolean {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false
  if (!(e.target instanceof Element) || !e.currentTarget.contains(e.target)) return false
  if (e.target.closest('a, button')) return false
  return !window.getSelection()?.toString()
}
