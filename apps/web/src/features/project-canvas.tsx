/**
 * The project page's canvas: the service cards, placed where someone dragged them, with an arrow from each service to
 * every service it depends on (Depends on, drawn stronger) or its variables reference (`${{db.URL}}`, directly or
 * through a shared variable): one per pair, dashed while only the staged settings have it. Built on React Flow.
 *
 * - Dragging empty space or scrolling pans; pinching, Ctrl+scroll or the zoom buttons zoom. This browser keeps the
 *   zoom and pan per project (lib/canvas.ts); the first time, the canvas fits its cards.
 * - Dropping a card saves its place on the server at once (`services.layout`): it changes nothing that runs, so it is
 *   not staged. Cards that have no place yet are placed by the page (placeNodes); the first drop saves theirs too
 *   (dropPlaces), so dropping one card moves no other. Arrange lays every card out in columns by its arrows, so they
 *   point right, and saves them all.
 * - A card is still a button: a click (not a drag) opens its sheet, the keyboard reaches it in the project's order
 *   (one out of sight is panned to), and its context menu is its own (features/service-card-menu.tsx). React Flow
 *   takes no focus and selects nothing.
 * - The canvas menu (features/project-canvas-menu.tsx) opens on the canvas's empty space only: a right click there
 *   (React Flow's onPaneContextMenu), or a long press on a touch screen, where no contextmenu event comes on every
 *   system. Nothing on the canvas stops an event from bubbling, which would hide it from what listens on the document
 *   (an open menu closing on a click elsewhere).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  type Edge,
  type EdgeProps,
  getBezierPath,
  Handle,
  type Node,
  type NodeChangeset,
  type NodeProps,
  type OnNodeDrag,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useInternalNode,
  useReactFlow,
  useViewportStore,
} from '@xyflow/react'
import { Maximize, Minus, Network, Plus } from 'lucide-react'
import {
  createContext,
  type FocusEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { OnDuplicated } from '@/features/service-actions'
import { ServiceCard, type ServiceCardData } from '@/features/service-card'
import {
  arrange,
  CARD_HEIGHT,
  CARD_WIDTH,
  dropPlaces,
  floatingEdgePoints,
  inView,
  loadViewport,
  placeNodes,
  type Rect,
  type Side,
  saveViewport,
} from '@/lib/canvas'
import type { ServiceTab } from '@/lib/service-tabs'
import { toastError } from '@/lib/toast-error'
import { type RouterOutputs, trpc } from '@/lib/trpc'

type ProjectData = RouterOutputs['projects']['get']

type ServiceNode = Node<{ service: ServiceCardData; selected: boolean }, 'service'>
type ReferenceEdge = Edge<{ staged: boolean; dependsOn: boolean; label: string }, 'reference'>

interface CanvasActions {
  open: (slug: string, tab?: ServiceTab) => void
  duplicated: OnDuplicated
  /** Whether a drag just ended on this card: the click the browser sends after it must not open the sheet. */
  justDragged: (id: string) => boolean
}

/**
 * The page's callbacks, for the cards: kept out of the nodes' data, so a new callback doesn't rebuild every node. The
 * value never changes, as a new one renders every card.
 */
const Actions = createContext<CanvasActions | null>(null)

function ServiceNodeView({ data }: NodeProps<ServiceNode>) {
  const actions = use(Actions)
  const { service: s } = data
  return (
    <div>
      {/* React Flow draws an edge between handles only: one of each kind, out of sight, as the arrows find their own
          ends (ReferenceEdgeView) */}
      <Handle type="target" position={Position.Top} isConnectable={false} className="invisible" />
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="invisible" />
      <ServiceCard
        s={s}
        selected={data.selected}
        onOpen={(tab) => {
          if (!actions?.justDragged(s.id)) actions?.open(s.slug, tab)
        }}
        onDuplicated={(slug, projectSlug) => actions?.duplicated(slug, projectSlug)}
      />
    </div>
  )
}

const HANDLE_POSITION: Record<Side, Position> = {
  left: Position.Left,
  right: Position.Right,
  top: Position.Top,
  bottom: Position.Bottom,
}

/** The arrowhead's direction where it meets the referenced card: into the card, across the side it meets. */
const ARROW_ANGLE: Record<Side, number> = { left: 0, right: 180, top: 90, bottom: -90 }

function rectOf(node: ReturnType<typeof useInternalNode>): Rect | null {
  if (!node) return null
  return {
    ...node.internals.positionAbsolute,
    width: node.measured.width ?? CARD_WIDTH,
    height: node.measured.height ?? CARD_HEIGHT,
  }
}

/**
 * An arrow from the card that depends on or references to the other one, meeting each card at its border. A
 * dependency (Depends on) is drawn stronger than a reference alone; a staged one is dashed in the staged colour.
 */
function ReferenceEdgeView({ id, source, target, data }: EdgeProps<ReferenceEdge>) {
  const from = rectOf(useInternalNode(source))
  const to = rectOf(useInternalNode(target))
  if (!from || !to) return null
  const ends = floatingEdgePoints(from, to, 2)
  const [path] = getBezierPath({
    sourceX: ends.source.x,
    sourceY: ends.source.y,
    sourcePosition: HANDLE_POSITION[ends.source.side],
    targetX: ends.target.x,
    targetY: ends.target.y,
    targetPosition: HANDLE_POSITION[ends.target.side],
  })
  const staged = !!data?.staged
  const dependsOn = !!data?.dependsOn
  return (
    <g className={staged ? 'text-staged' : dependsOn ? 'text-foreground/70' : 'text-muted-foreground/60'}>
      <title>{data?.label}</title>
      <BaseEdge
        id={id}
        path={path}
        style={{
          stroke: 'currentColor',
          strokeWidth: dependsOn ? 2.25 : 1.5,
          strokeDasharray: staged ? '6 4' : undefined,
        }}
      />
      <path
        d="M0,0 L-9,-5 L-9,5 Z"
        fill="currentColor"
        transform={`translate(${ends.target.x},${ends.target.y}) rotate(${ARROW_ANGLE[ends.target.side]})`}
      />
    </g>
  )
}

const nodeTypes = { service: ServiceNodeView }
const edgeTypes = { reference: ReferenceEdgeView }

/**
 * How a fit frames the cards: room at the top for the project's heading and at the bottom for the staged changes bar,
 * which float over the canvas, and at the sides for the zoom buttons. With units: React Flow takes a plain number as
 * pixels.
 */
const FIT = { padding: { top: '96px', bottom: '88px', x: '8%' }, maxZoom: 1 } as const

export function ProjectCanvas(props: {
  project: ProjectData
  selectedSlug: string | undefined
  onOpen: (slug: string, tab?: ServiceTab) => void
  onDuplicated: OnDuplicated
  /** Opens the canvas menu at this point of the screen. */
  onCanvasMenu: (x: number, y: number) => void
}) {
  return (
    <ReactFlowProvider>
      <Canvas {...props} />
    </ReactFlowProvider>
  )
}

function Canvas({
  project,
  selectedSlug,
  onOpen,
  onDuplicated,
  onCanvasMenu,
}: {
  project: ProjectData
  selectedSlug: string | undefined
  onOpen: (slug: string, tab?: ServiceTab) => void
  onDuplicated: OnDuplicated
  onCanvasMenu: (x: number, y: number) => void
}) {
  const qc = useQueryClient()
  const flow = useReactFlow<ServiceNode, ReferenceEdge>()
  const services = project.services
  const [savedViewport] = useState(() => loadViewport(localStorage, project.id))

  /** Cards being dragged keep their place on the screen when the project is refetched underneath them. */
  const dragging = useRef(new Set<string>())
  const dragged = useRef<{ id: string; at: number } | null>(null)

  const build = useCallback(
    (prev: readonly ServiceNode[]): ServiceNode[] => {
      const places = placeNodes(services)
      const old = new Map(prev.map((n) => [n.id, n]))
      return services.map((s) => {
        const before = old.get(s.id)
        const position =
          before && dragging.current.has(s.id) ? before.position : (places.get(s.id) ?? { x: 0, y: 0 })
        return {
          ...before,
          id: s.id,
          type: 'service',
          position,
          data: { service: s, selected: s.slug === selectedSlug },
          width: CARD_WIDTH,
        }
      })
    },
    [services, selectedSlug],
  )
  const [nodes, setNodes] = useState<ServiceNode[]>(() => build([]))
  useEffect(() => setNodes(build), [build])

  const edges = useMemo<ReferenceEdge[]>(() => {
    const name = new Map(services.map((s) => [s.id, s.name]))
    return project.references.map((r) => ({
      id: `${r.from}->${r.to}`,
      source: r.from,
      target: r.to,
      type: 'reference',
      data: {
        staged: r.staged,
        dependsOn: r.dependsOn,
        label: `${name.get(r.from)} ${
          r.dependsOn ? `depends on${r.references ? ' and references' : ''}` : 'references'
        } ${name.get(r.to)}${r.staged ? ' (staged)' : ''}`,
      },
    }))
  }, [services, project.references])

  const onNodesChange = useCallback(
    (changes: NodeChangeset<ServiceNode>) => setNodes((ns) => changes.applyTo(ns)),
    [],
  )

  const queryKey = trpc.projects.get.queryKey({ slug: project.slug })
  const layout = useMutation(
    trpc.services.layout.mutationOptions({
      onError: (e) => {
        toastError(e)
        void qc.invalidateQueries({ queryKey })
      },
    }),
  )
  /** Saves places: on this page at once (the cards stay where they were dropped), then on the server. */
  const save = (positions: { id: string; x: number; y: number }[]) => {
    const at = new Map(positions.map((p) => [p.id, { x: p.x, y: p.y }]))
    qc.setQueryData(
      queryKey,
      (old) =>
        old && { ...old, services: old.services.map((s) => ({ ...s, canvas: at.get(s.id) ?? s.canvas })) },
    )
    layout.mutate({ projectId: project.id, positions })
  }

  const onNodeDragStart: OnNodeDrag<ServiceNode> = (_e, _node, moving) => {
    for (const n of moving) dragging.current.add(n.id)
  }
  const onNodeDragStop: OnNodeDrag<ServiceNode> = (_e, node, moving) => {
    for (const n of moving) dragging.current.delete(n.id)
    dragged.current = { id: node.id, at: Date.now() }
    const places = dropPlaces(services, nodes, moving)
    if (places.length) save(places)
  }

  const width = useViewportStore((s) => s.width)
  const height = useViewportStore((s) => s.height)
  /** Pans to the card's middle, unless all of it is in sight. */
  const reveal = useCallback(
    (id: string, duration?: number) => {
      const rect = rectOf(flow.getInternalNode(id))
      if (!rect || !width || !height) return
      const viewport = flow.getViewport()
      if (inView(rect, viewport, { width, height })) return
      void flow.setCenter(rect.x + rect.width / 2, rect.y + rect.height / 2, {
        zoom: viewport.zoom,
        duration,
      })
    },
    [flow, width, height],
  )

  // A service opened from elsewhere (the palette, a link) that is out of sight is brought into it.
  useEffect(() => {
    const s = selectedSlug && services.find((x) => x.slug === selectedSlug)
    if (s) reveal(s.id, 300)
  }, [selectedSlug, services, reveal])
  // So is a card that Tab reached: the browser cannot scroll to it, as React Flow keeps the canvas from scrolling. At
  // once, so the next Tab looks from where the canvas ends up. Not on a click (:focus-visible), which would move a
  // card half in sight away from the pointer, nor for a focus in a card's menu or dialog, which is not in its node.
  const keyboardFocus = {
    onFocus: (e: FocusEvent<HTMLDivElement>) => {
      const id = e.target.closest<HTMLElement>('.react-flow__node')?.dataset.id
      if (id && e.target.matches(':focus-visible')) reveal(id)
    },
  }

  /** What the cards' actions call: the last render's, while the actions themselves stay the same object. */
  const latest = useRef({ onOpen, onDuplicated })
  useEffect(() => {
    latest.current = { onOpen, onDuplicated }
  }, [onOpen, onDuplicated])
  const actions = useMemo<CanvasActions>(
    () => ({
      open: (slug, tab) => latest.current.onOpen(slug, tab),
      duplicated: (slug, projectSlug) => latest.current.onDuplicated(slug, projectSlug),
      // the click comes right after the pointer is released
      justDragged: (id) => dragged.current?.id === id && Date.now() - dragged.current.at < 300,
    }),
    [],
  )

  // A long press on empty space, on a touch screen: held still for as long as Radix's context menus wait for one.
  // Moving (a pan) or lifting the finger first cancels it.
  const press = useRef<{ timer: number; x: number; y: number } | null>(null)
  const endPress = useCallback(() => {
    if (press.current) window.clearTimeout(press.current.timer)
    press.current = null
  }, [])
  useEffect(() => endPress, [endPress])
  const longPress = {
    onPointerDown: (e: ReactPointerEvent) => {
      endPress()
      if (e.pointerType === 'mouse' || !(e.target as Element).classList.contains('react-flow__pane')) return
      const { clientX: x, clientY: y } = e
      press.current = { x, y, timer: window.setTimeout(() => onCanvasMenu(x, y), 700) }
    },
    onPointerMove: (e: ReactPointerEvent) => {
      const p = press.current
      if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) endPress()
    },
    onPointerUp: endPress,
    onPointerCancel: endPress,
  }

  const arrangeAll = () => {
    const places = arrange(services, project.references, (id) => flow.getInternalNode(id)?.measured.height)
    save(services.map((s) => ({ id: s.id, ...(places.get(s.id) ?? { x: 0, y: 0 }) })))
    // once the cards have moved
    requestAnimationFrame(() => void flow.fitView({ ...FIT, duration: 300 }))
  }

  return (
    <Actions value={actions}>
      <div data-testid="project-canvas" className="absolute inset-0" {...longPress} {...keyboardFocus}>
        <ReactFlow<ServiceNode, ReferenceEdge>
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={onNodesChange}
          onNodeDragStart={onNodeDragStart}
          onNodeDragStop={onNodeDragStop}
          defaultViewport={savedViewport ?? undefined}
          fitView={!savedViewport}
          fitViewOptions={FIT}
          onMoveStart={endPress}
          onMoveEnd={(_e, viewport) => saveViewport(localStorage, project.id, viewport)}
          onPaneContextMenu={(e) => {
            e.preventDefault()
            onCanvasMenu(e.clientX, e.clientY)
          }}
          minZoom={0.25}
          maxZoom={2}
          nodeDragThreshold={4}
          panOnScroll
          zoomOnPinch
          zoomOnDoubleClick={false}
          nodesConnectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          elementsSelectable={false}
          selectionOnDrag={false}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="oklch(1 0 0 / 12%)" />
          <Panel position="bottom-left" className="m-4 max-sm:mb-24">
            {/* on a narrow screen, above the staged changes bar, which is as wide as the screen there */}
            <div className="flex flex-col gap-1 rounded-lg border bg-popover/95 p-1 shadow-sm backdrop-blur">
              <CanvasButton label="Zoom in" onClick={() => void flow.zoomIn({ duration: 150 })}>
                <Plus />
              </CanvasButton>
              <CanvasButton label="Zoom out" onClick={() => void flow.zoomOut({ duration: 150 })}>
                <Minus />
              </CanvasButton>
              <CanvasButton
                label="Fit every service in view"
                onClick={() => void flow.fitView({ ...FIT, duration: 300 })}
              >
                <Maximize />
              </CanvasButton>
              <CanvasButton
                label="Arrange: services that reference others to the left of them"
                onClick={arrangeAll}
              >
                <Network />
              </CanvasButton>
            </div>
          </Panel>
        </ReactFlow>
      </div>
    </Actions>
  )
}

function CanvasButton({
  label,
  onClick,
  children,
}: {
  label: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={label} onClick={onClick}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  )
}
