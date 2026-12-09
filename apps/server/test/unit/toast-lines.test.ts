import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { messageToast, toastLines } from '../../../web/src/lib/toast-lines.ts'

// Toasts of several lines (apps/web/src/lib/toast-lines.ts): Sonner runs the lines of a '\n'-joined string together,
// so several lines become a list.

type ListProps = { children?: ReactNode }

/** The lines of a description: its items when it is a list, else the text itself. */
function linesOf(node: ReactNode): string[] {
  if (node === undefined) return []
  if (typeof node === 'string') return [node]
  expect(isValidElement(node)).toBe(true)
  const list = node as ReactElement<ListProps>
  expect(list.type).toBe('ul')
  const items = ([] as ReactNode[]).concat(list.props.children ?? [])
  return items.map((item) => {
    const li = item as ReactElement<ListProps>
    expect(li.type).toBe('li')
    return String(li.props.children)
  })
}

describe('toastLines', () => {
  it('gives nothing for no lines, the line itself for one, and a list for several', () => {
    expect(toastLines([])).toBeUndefined()
    expect(toastLines(['', '  '])).toBeUndefined()
    expect(toastLines(['Only one'])).toBe('Only one')
    expect(toastLines(['', 'Only one', ''])).toBe('Only one')
    const many = toastLines(['shop/web: busy', '', 'shop/db: not found '])
    expect(typeof many).not.toBe('string')
    expect(linesOf(many)).toEqual(['shop/web: busy', 'shop/db: not found'])
  })
})

describe('messageToast', () => {
  it('keeps a message of one line as the title', () => {
    expect(messageToast('Port 8080 is taken')).toEqual({
      title: 'Port 8080 is taken',
      description: undefined,
    })
  })

  it('makes the first line the title and lists the others', () => {
    const t = messageToast(
      'Cannot apply:\nPort 8080 is taken\nAn HTTP address uses a domain that was removed\n',
    )
    expect(t.title).toBe('Cannot apply:')
    expect(linesOf(t.description)).toEqual([
      'Port 8080 is taken',
      'An HTTP address uses a domain that was removed',
    ])
    const two = messageToast('name: Required\nimage: Required')
    expect(two.title).toBe('name: Required')
    expect(linesOf(two.description)).toEqual(['image: Required'])
  })
})
