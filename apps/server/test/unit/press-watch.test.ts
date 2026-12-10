import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchPresses } from '../../../web/src/lib/press-watch.ts'

// The presses a field left by a click waits for (apps/web/src/lib/press-watch.ts, for useLeftField): only one that can
// make a click counts, and one whose release the page never sees must not hold back a field left with the keyboard.

/** A pointer event as the browser sends it: the primary pointer's main button unless `init` says otherwise. */
function pointer(type: string, init: { isPrimary?: boolean; button?: number } = {}): Event {
  return Object.assign(new Event(type), { isPrimary: true, button: 0, ...init })
}

function keydown(key: string): Event {
  return Object.assign(new Event('keydown'), { key })
}

describe('watchPresses', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('runs in the next task when no press is under way', () => {
    const watch = watchPresses(new EventTarget())
    const fn = vi.fn()
    watch.afterPress(fn)
    expect(fn).not.toHaveBeenCalled()
    vi.runAllTimers()
    expect(fn).toHaveBeenCalledOnce()
  })

  it('waits for the release of a press, then for the click it makes', () => {
    const page = new EventTarget()
    const watch = watchPresses(page)
    const fn = vi.fn()
    page.dispatchEvent(pointer('pointerdown'))
    expect(watch.pressed).toBe(true)
    watch.afterPress(fn)
    vi.runAllTimers()
    expect(fn).not.toHaveBeenCalled()
    page.dispatchEvent(pointer('pointerup'))
    expect(watch.pressed).toBe(false)
    // the click comes in the same task as the release: only after it
    expect(fn).not.toHaveBeenCalled()
    vi.runAllTimers()
    expect(fn).toHaveBeenCalledOnce()
  })

  it('a cancelled pointer ends the press too', () => {
    const page = new EventTarget()
    const watch = watchPresses(page)
    const fn = vi.fn()
    page.dispatchEvent(pointer('pointerdown'))
    watch.afterPress(fn)
    page.dispatchEvent(pointer('pointercancel'))
    vi.runAllTimers()
    expect(fn).toHaveBeenCalledOnce()
  })

  it('does not count a press that makes no click: the right or middle button, a second finger', () => {
    const page = new EventTarget()
    const watch = watchPresses(page)
    for (const init of [{ button: 2 }, { button: 1 }, { isPrimary: false }]) {
      page.dispatchEvent(pointer('pointerdown', init))
      expect(watch.pressed).toBe(false)
    }
    const fn = vi.fn()
    watch.afterPress(fn)
    vi.runAllTimers()
    expect(fn).toHaveBeenCalledOnce()
  })

  it("a second finger's release does not end the first finger's press", () => {
    const page = new EventTarget()
    const watch = watchPresses(page)
    page.dispatchEvent(pointer('pointerdown'))
    page.dispatchEvent(pointer('pointerdown', { isPrimary: false }))
    page.dispatchEvent(pointer('pointerup', { isPrimary: false }))
    expect(watch.pressed).toBe(true)
  })

  it('ends a press whose release the page never sees: a context menu, a drag, a key, the window left', () => {
    const ends: [string, (page: EventTarget) => void][] = [
      // Ctrl+click on a Mac is the main button: its menu takes the release
      ['a context menu', (page) => page.dispatchEvent(new Event('contextmenu'))],
      ['a drag', (page) => page.dispatchEvent(new Event('dragstart'))],
      ['Tab', (page) => page.dispatchEvent(keydown('Tab'))],
      ['the window losing the focus', (page) => page.dispatchEvent(new Event('blur'))],
    ]
    for (const [what, end] of ends) {
      const page = new EventTarget()
      const watch = watchPresses(page)
      const fn = vi.fn()
      page.dispatchEvent(pointer('pointerdown'))
      watch.afterPress(fn)
      end(page)
      expect(watch.pressed, what).toBe(false)
      vi.runAllTimers()
      expect(fn, what).toHaveBeenCalledOnce()
      // and a field left with the keyboard afterwards is not held back
      const later = vi.fn()
      watch.afterPress(later)
      vi.runAllTimers()
      expect(later, what).toHaveBeenCalledOnce()
    }
  })

  it('keeps the press through a modifier key held with the click (Shift+click)', () => {
    const page = new EventTarget()
    const watch = watchPresses(page)
    page.dispatchEvent(pointer('pointerdown'))
    for (const key of ['Shift', 'Control', 'Alt', 'Meta']) page.dispatchEvent(keydown(key))
    expect(watch.pressed).toBe(true)
  })

  it('cancelled, it runs neither while it waits nor once it is scheduled', () => {
    const page = new EventTarget()
    const watch = watchPresses(page)
    const waiting = vi.fn()
    page.dispatchEvent(pointer('pointerdown'))
    const cancelWaiting = watch.afterPress(waiting)
    cancelWaiting()
    page.dispatchEvent(pointer('pointerup'))
    const scheduled = vi.fn()
    const cancelScheduled = watch.afterPress(scheduled)
    cancelScheduled()
    vi.runAllTimers()
    expect(waiting).not.toHaveBeenCalled()
    expect(scheduled).not.toHaveBeenCalled()
  })
})
