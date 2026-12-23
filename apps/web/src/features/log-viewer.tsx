import Anser from 'anser'
import { ArrowDownToLine, Download, Search, WrapText } from 'lucide-react'
import { memo, type ReactNode, useMemo, useRef, useState } from 'react'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { shownDropped } from '@/lib/log-lines'
import { cn } from '@/lib/utils'

export interface ViewLine {
  t: number
  s: 'out' | 'err' | 'sys'
  m: string
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escape sequences is the point
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

const Ansi = memo(function Ansi({ text }: { text: string }) {
  if (!text.includes('\u001b')) return <>{text}</>
  const parts = Anser.ansiToJson(text, { remove_empty: true, json: true })
  return (
    <>
      {parts.map((p, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: segments of one immutable line
          key={i}
          style={{
            color: p.fg ? `rgb(${p.fg})` : undefined,
            backgroundColor: p.bg ? `rgb(${p.bg})` : undefined,
            fontWeight: p.decorations.includes('bold') ? 600 : undefined,
            opacity: p.decorations.includes('dim') ? 0.7 : undefined,
            fontStyle: p.decorations.includes('italic') ? 'italic' : undefined,
            textDecoration: p.decorations.includes('underline') ? 'underline' : undefined,
          }}
        >
          {p.content}
        </span>
      ))}
    </>
  )
})

const time = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

/**
 * The height of a line that does not wrap, as Virtuoso rounds it (12px × 1.55). Without it, Virtuoso takes the first
 * line it measures for the height of all it has not: a long one that wraps then makes the text drift away under someone
 * who scrolled up in a full log.
 */
const LINE_PX = 19

/** How long after an input that scrolls up the view may still be on its way: a smooth scroll starts a few frames later. */
const SCROLLING_MS = 300

export function LogViewer({
  lines,
  dropped = 0,
  status,
  emptyText = 'No output yet',
  fileName = 'log.txt',
  className,
  toolbar,
}: {
  lines: ViewLine[]
  /** How many lines dropped off the front of `lines` so far (lib/log-lines.ts), for a log that is capped. */
  dropped?: number
  /** Shown at the end of the toolbar, e.g. "Following" or a note. */
  status?: ReactNode
  emptyText?: string
  fileName?: string
  className?: string
  toolbar?: ReactNode
}) {
  const ref = useRef<VirtuosoHandle>(null)
  const [query, setQuery] = useState('')
  const [stream, setStream] = useState<'all' | 'out' | 'err'>('all')
  const [wrap, setWrap] = useState(true)
  const [atBottom, setAtBottom] = useState(true)
  /** The user's own scrolling took the view up from the newest line, and it has not been back there since. */
  const [left, setLeft] = useState(false)
  /** Until when a view that goes up does so because of the user (performance.now(), in ms). */
  const scrolling = useRef(0)
  const scrollsUp = () => {
    scrolling.current = performance.now() + SCROLLING_MS
    // off the end already, on its own: from here on it is the user's
    if (!atBottom) setLeft(true)
  }

  const letGo = () => {
    if (scrolling.current === Number.POSITIVE_INFINITY) scrolling.current = performance.now() + SCROLLING_MS
  }

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q && stream === 'all') return null
    return (l: ViewLine) =>
      (stream === 'all' || l.s === stream || l.s === 'sys') &&
      (!q || l.m.replace(ANSI_RE, '').toLowerCase().includes(q))
  }, [query, stream])
  const shown = useMemo(() => (matches ? lines.filter(matches) : lines), [lines, matches])

  // Once the log is full, old lines drop off the front as new ones come. Virtuoso places the lines by their index, so
  // it is told how many of the shown ones went (firstItemIndex), or the text would move away under someone who
  // scrolled up to read it. Only how much the number grows counts, so another filter or a log that starts over goes
  // on from it. While the view follows the newest line it stays as it is, or that would hold it on the lines it shows.
  // `atBottom` alone does not tell: a long line that wraps takes the view off the bottom until it is measured.
  const [seen, setSeen] = useState({ lines, dropped, first: 0 })
  if (seen.lines !== lines || seen.dropped !== dropped)
    setSeen({
      lines,
      dropped,
      first: seen.first + (atBottom || !left ? 0 : shownDropped(seen, { lines, dropped }, matches)),
    })

  const download = () => {
    const text = lines
      .map((l) => `${new Date(l.t).toISOString()} ${l.s === 'err' ? 'ERR ' : ''}${l.m.replace(ANSI_RE, '')}`)
      .join('\n')
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  return (
    <div className={cn('flex min-h-0 flex-col overflow-hidden rounded-lg border bg-log', className)}>
      <div className="flex flex-wrap items-center gap-2 border-b px-2 py-1.5">
        <InputGroup className="h-7 w-48 bg-transparent">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            aria-label="Filter lines"
            placeholder="Filter"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="text-xs"
          />
        </InputGroup>
        <ToggleGroup
          type="single"
          size="sm"
          variant="outline"
          value={stream}
          onValueChange={(v) => v && setStream(v as typeof stream)}
          className="h-7"
        >
          <ToggleGroupItem value="all" className="h-7 px-2 text-xs">
            All
          </ToggleGroupItem>
          <ToggleGroupItem value="out" className="h-7 px-2 text-xs">
            stdout
          </ToggleGroupItem>
          <ToggleGroupItem value="err" className="h-7 px-2 text-xs">
            stderr
          </ToggleGroupItem>
        </ToggleGroup>
        {toolbar}
        <div className="ml-auto flex items-center gap-1">
          {status && <span className="mr-1 text-muted-foreground text-xs">{status}</span>}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon-sm"
                variant={wrap ? 'secondary' : 'ghost'}
                aria-label="Wrap lines"
                aria-pressed={wrap}
                onClick={() => setWrap((w) => !w)}
              >
                <WrapText />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Wrap lines</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Download"
                onClick={download}
                disabled={lines.length === 0}
              >
                <Download />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Download</TooltipContent>
          </Tooltip>
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        {shown.length === 0 ? (
          <div className="flex h-full items-center justify-center p-6 text-muted-foreground text-xs">
            {lines.length ? 'No matching lines' : emptyText}
          </div>
        ) : (
          <Virtuoso
            ref={ref}
            data={shown}
            firstItemIndex={seen.first}
            defaultItemHeight={LINE_PX}
            followOutput={(bottom) => (bottom ? 'auto' : false)}
            atBottomStateChange={(bottom) => {
              setAtBottom(bottom)
              setLeft(!bottom && performance.now() < scrolling.current)
            }}
            onWheel={(e) => e.deltaY < 0 && scrollsUp()}
            onTouchMove={scrollsUp}
            onKeyDown={(e) =>
              (['ArrowUp', 'PageUp', 'Home'].includes(e.key) || (e.key === ' ' && e.shiftKey)) && scrollsUp()
            }
            // held down, the pointer may drag the scrollbar, or a selection past the top
            onPointerDown={() => {
              scrolling.current = Number.POSITIVE_INFINITY
            }}
            // not every browser says when a scrollbar is let go
            onPointerMove={(e) => e.buttons === 0 && letGo()}
            onPointerUp={letGo}
            onPointerCancel={letGo}
            atBottomThreshold={40}
            initialTopMostItemIndex={shown.length - 1}
            increaseViewportBy={400}
            className="font-mono text-[12px] leading-[1.55]"
            itemContent={(_, l) => (
              <div
                className={cn(
                  'flex gap-3 px-3 hover:bg-white/[0.03]',
                  l.s === 'err' && 'bg-destructive/[0.06]',
                  l.s === 'sys' && 'text-sky-300',
                )}
              >
                <span className="shrink-0 select-none text-muted-foreground/60 tabular-nums">
                  {time.format(l.t)}
                </span>
                <span
                  className={cn('min-w-0 flex-1', wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre')}
                >
                  <Ansi text={l.m} />
                </span>
              </div>
            )}
          />
        )}
        {!atBottom && shown.length > 0 && (
          <Button
            size="sm"
            variant="secondary"
            className="absolute right-4 bottom-3 shadow-md"
            onClick={() => {
              setLeft(false)
              // a jump: a smooth scroll stays behind the end of a busy log, which moves on meanwhile
              ref.current?.scrollToIndex({ index: 'LAST', align: 'end' })
            }}
          >
            <ArrowDownToLine />
            Latest
          </Button>
        )}
      </div>
    </div>
  )
}
