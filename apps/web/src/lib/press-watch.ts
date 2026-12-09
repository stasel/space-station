/**
 * Whether a press that can make a click (the primary mouse button, a pen, a first finger) is under way in the page,
 * and running something once it is over. For `useLeftField` (hooks/use-left-field.ts): a field left by a press marks
 * itself only once the click that press makes has run.
 *
 * A press the page never sees end must not count as one under way: that would hold back, until the next click
 * anywhere, the mark of every field left with the keyboard after it. So only a press that can make a click counts
 * (not a right-click or a middle click, not a second finger), and these end one as well as its release does: a
 * context menu (Ctrl+click on a Mac, a long press), which takes the release; a drag; the window losing the focus;
 * and a key going down, so a field left with Tab is always marked at once.
 */

/** Keys that go down along with a click (Shift+click) without ending the press. */
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Fn'])

/** What is read of a pointer event or a key event (only the DOM's own types have them; unit tests run in Node). */
type PointerLike = Event & { isPrimary?: boolean; button?: number }
type KeyLike = Event & { key?: string }

export interface PressWatch {
  /** Whether a press is under way. */
  readonly pressed: boolean
  /**
   * Runs `fn` once the press under way (if any) is over and the click it makes has run; with none, in the next task.
   * A mouse's click comes in the same task as its release; a tap's mouse events, the press that moves the focus among
   * them, come in one task too. Returns what cancels it.
   */
  afterPress(fn: () => void): () => void
}

/** Watches the presses that reach `target` (the window), from now on. */
export function watchPresses(target: EventTarget): PressWatch {
  let pressed = false
  /** What waits for the press under way to end. */
  const waiting = new Set<() => void>()
  const end = () => {
    pressed = false
    const all = [...waiting]
    waiting.clear()
    for (const fn of all) fn()
  }
  // capture: before any handler of the page, and before the press moves the focus (which blurs the field)
  target.addEventListener(
    'pointerdown',
    (e) => {
      const p = e as PointerLike
      if (p.isPrimary && p.button === 0) pressed = true
    },
    true,
  )
  const released = (e: Event) => {
    if ((e as PointerLike).isPrimary) end()
  }
  target.addEventListener('pointerup', released, true)
  target.addEventListener('pointercancel', released, true)
  target.addEventListener('contextmenu', end, true)
  target.addEventListener('dragstart', end, true)
  target.addEventListener(
    'keydown',
    (e) => {
      if (!MODIFIERS.has((e as KeyLike).key ?? '')) end()
    },
    true,
  )
  // not capture: a field's own blur would reach a capturing listener on the window too
  target.addEventListener('blur', (e) => {
    if (e.target === target) end()
  })
  return {
    get pressed() {
      return pressed
    },
    afterPress(fn) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const later = () => {
        waiting.delete(later)
        timer = setTimeout(fn)
      }
      if (pressed) waiting.add(later)
      else later()
      return () => {
        waiting.delete(later)
        clearTimeout(timer)
      }
    },
  }
}
