/**
 * The project canvas's geometry (features/project-canvas.tsx): where cards without a saved place go, the Arrange
 * layout, where a reference arrow meets a card, and the zoom and pan each browser keeps per project. Pure, so the
 * unit tests import it (no imports from the web app).
 */

/** A card's width on the canvas (Tailwind w-64 on ServiceCard). */
export const CARD_WIDTH = 256
/**
 * A card's usual height. Cards differ by a line or two, which the gap between two rows has room for; one with many
 * ports, a URL and volumes can be taller than that, so Arrange measures them.
 */
export const CARD_HEIGHT = 150
/** Between two cards of a row. */
const GAP_X = 48
/** Between two rows. */
const GAP_Y = 48
/** The least that Arrange leaves below a card taller than usual: the next card's badge sticks out above it. */
const LEAST_GAP_Y = 20
/** Between Arrange's columns, wider so the arrows between them have room. */
const COLUMN_GAP = 120
/** Cards per row where the page places cards itself. */
const COLUMNS = 4

export interface Point {
  x: number
  y: number
}

export interface Rect extends Point {
  width: number
  height: number
}

export interface CanvasService {
  id: string
  /** Its saved place, or null when it has none yet. */
  canvas: Point | null
}

export interface CanvasReference {
  from: string
  to: string
}

/**
 * Every card's place: a saved one where there is one, else the next cell of a grid that starts below the saved
 * ones, in the services' order. Those are shown, not saved: the first drop (dropPlaces) or Arrange saves them.
 */
export function placeNodes(services: readonly CanvasService[]): Map<string, Point> {
  const out = new Map<string, Point>()
  let minX = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const s of services)
    if (s.canvas) {
      out.set(s.id, s.canvas)
      minX = Math.min(minX, s.canvas.x)
      maxY = Math.max(maxY, s.canvas.y)
    }
  const origin = out.size ? { x: minX, y: maxY + CARD_HEIGHT + GAP_Y } : { x: 0, y: 0 }
  let i = 0
  for (const s of services) {
    if (s.canvas) continue
    out.set(s.id, {
      x: origin.x + (i % COLUMNS) * (CARD_WIDTH + GAP_X),
      y: origin.y + Math.floor(i / COLUMNS) * (CARD_HEIGHT + GAP_Y),
    })
    i++
  }
  return out
}

/** A card as the canvas shows it (a React Flow node). */
export interface ShownCard {
  id: string
  position: Point
}

/**
 * What a drop saves: the moved cards, and where every card without a saved place is shown. Saving the moved ones alone
 * would move all the others: their grid starts below the saved places (placeNodes). A service that is gone meanwhile
 * is left out, as the server refuses the whole save for one it does not know.
 */
export function dropPlaces(
  services: readonly CanvasService[],
  shown: readonly ShownCard[],
  moved: readonly ShownCard[],
): ({ id: string } & Point)[] {
  const shownAt = new Map(shown.map((n) => [n.id, n.position]))
  const movedTo = new Map(moved.map((n) => [n.id, n.position]))
  return services.flatMap((s) => {
    const at = movedTo.get(s.id) ?? (s.canvas ? undefined : shownAt.get(s.id))
    return at ? [{ id: s.id, x: Math.round(at.x), y: Math.round(at.y) }] : []
  })
}

/**
 * Arrange: columns by references, so every arrow points right. A service that references nothing is in the right-most
 * column; one that does is a column left of the furthest-left service it references. A reference cycle is cut where
 * it closes. Within a column, cards keep the services' order. Rows are evenly spaced, except below a card too tall for
 * its row: `height` gives a card's measured height, if it has one.
 */
export function arrange(
  services: readonly CanvasService[],
  references: readonly CanvasReference[],
  height: (id: string) => number | undefined = () => undefined,
): Map<string, Point> {
  const ids = new Set(services.map((s) => s.id))
  const deps = new Map<string, string[]>()
  for (const r of references)
    if (ids.has(r.from) && ids.has(r.to) && r.from !== r.to)
      deps.set(r.from, [...(deps.get(r.from) ?? []), r.to])
  const level = new Map<string, number>()
  const visiting = new Set<string>()
  const levelOf = (id: string): number => {
    const known = level.get(id)
    if (known !== undefined) return known
    // a cycle closes here: count it as referencing nothing
    if (visiting.has(id)) return -1
    visiting.add(id)
    let l = 0
    for (const d of deps.get(id) ?? []) l = Math.max(l, levelOf(d) + 1)
    visiting.delete(id)
    level.set(id, l)
    return l
  }
  for (const s of services) levelOf(s.id)
  const max = Math.max(0, ...level.values())
  /** Where the next card of each column goes. */
  const next = new Map<number, number>()
  const out = new Map<string, Point>()
  for (const s of services) {
    const column = max - (level.get(s.id) ?? 0)
    const y = next.get(column) ?? 0
    const tall = Math.ceil(height(s.id) ?? CARD_HEIGHT) + LEAST_GAP_Y
    next.set(column, y + Math.max(CARD_HEIGHT + GAP_Y, tall))
    out.set(s.id, { x: column * (CARD_WIDTH + COLUMN_GAP), y })
  }
  return out
}

export type Side = 'left' | 'right' | 'top' | 'bottom'

/**
 * Where the line between two cards' centres leaves the first card's border, and from which side, `gap` outside it
 * (room for the arrowhead).
 */
function exit(from: Rect, to: Rect, gap: number): Point & { side: Side } {
  const c = { x: from.x + from.width / 2, y: from.y + from.height / 2 }
  const dx = to.x + to.width / 2 - c.x
  const dy = to.y + to.height / 2 - c.y
  if (dx === 0 && dy === 0) return { x: c.x, y: from.y + from.height + gap, side: 'bottom' }
  const tx = dx === 0 ? Number.POSITIVE_INFINITY : (from.width / 2 + gap) / Math.abs(dx)
  const ty = dy === 0 ? Number.POSITIVE_INFINITY : (from.height / 2 + gap) / Math.abs(dy)
  const t = Math.min(tx, ty)
  const side: Side = tx <= ty ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'bottom' : 'top'
  return { x: c.x + dx * t, y: c.y + dy * t, side }
}

/** The two ends of a reference arrow: on the borders of the two cards, along the line between their centres. */
export function floatingEdgePoints(
  source: Rect,
  target: Rect,
  gap = 4,
): { source: Point & { side: Side }; target: Point & { side: Side } } {
  return { source: exit(source, target, 0), target: exit(target, source, gap) }
}

/** Whether a card is fully in sight: viewport is the pan and zoom, size the canvas's size on the screen. */
export function inView(rect: Rect, viewport: Viewport, size: { width: number; height: number }): boolean {
  const left = rect.x * viewport.zoom + viewport.x
  const top = rect.y * viewport.zoom + viewport.y
  return (
    left >= 0 &&
    top >= 0 &&
    left + rect.width * viewport.zoom <= size.width &&
    top + rect.height * viewport.zoom <= size.height
  )
}

export interface Viewport {
  x: number
  y: number
  zoom: number
}

const viewportKey = (projectId: string) => `space-station.canvas.${projectId}`

/** The zoom and pan this browser last had on the project's canvas; null the first time (the canvas fits its cards). */
export function loadViewport(storage: Pick<Storage, 'getItem'>, projectId: string): Viewport | null {
  try {
    const v: unknown = JSON.parse(storage.getItem(viewportKey(projectId)) ?? 'null')
    if (!v || typeof v !== 'object') return null
    const { x, y, zoom } = v as Record<string, unknown>
    if (![x, y, zoom].every((n) => typeof n === 'number' && Number.isFinite(n))) return null
    if ((zoom as number) <= 0) return null
    return { x: x as number, y: y as number, zoom: zoom as number }
  } catch {
    return null
  }
}

export function saveViewport(storage: Pick<Storage, 'setItem'>, projectId: string, viewport: Viewport): void {
  try {
    storage.setItem(viewportKey(projectId), JSON.stringify(viewport))
  } catch {
    // storage full or turned off: the canvas fits its cards next time instead
  }
}
