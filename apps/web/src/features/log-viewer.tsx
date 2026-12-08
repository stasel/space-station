import Anser from 'anser'
import { ArrowDownToLine, Download, Search, WrapText } from 'lucide-react'
import { memo, type ReactNode, useMemo, useRef, useState } from 'react'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

export interface ViewLine {
  t: number
  s: 'out' | 'err' | 'sys'
  m: string
}

const MAX_LINES = 20_000

/** Appends lines, keeping at most MAX_LINES (the oldest drop off). */
export function appendLines<T>(prev: T[], next: T[]): T[] {
  if (next.length === 0) return prev
  const all = prev.concat(next)
  return all.length > MAX_LINES ? all.slice(all.length - MAX_LINES) : all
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

export function LogViewer({
  lines,
  status,
  emptyText = 'No output yet',
  fileName = 'log.txt',
  className,
  toolbar,
}: {
  lines: ViewLine[]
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

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q && stream === 'all') return lines
    return lines.filter(
      (l) =>
        (stream === 'all' || l.s === stream || l.s === 'sys') &&
        (!q || l.m.replace(ANSI_RE, '').toLowerCase().includes(q)),
    )
  }, [lines, query, stream])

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
    <div
      className={cn(
        'flex min-h-0 flex-col overflow-hidden rounded-lg border bg-[oklch(0.14_0.012_295)]',
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2 border-b px-2 py-1.5">
        <InputGroup className="h-7 w-48 bg-transparent">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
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
                onClick={() => setWrap((w) => !w)}
              >
                <WrapText />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Wrap lines</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button size="icon-sm" variant="ghost" onClick={download} disabled={lines.length === 0}>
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
            followOutput={(bottom) => (bottom ? 'auto' : false)}
            atBottomStateChange={setAtBottom}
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
            onClick={() => ref.current?.scrollToIndex({ index: shown.length - 1, behavior: 'smooth' })}
          >
            <ArrowDownToLine />
            Latest
          </Button>
        )}
      </div>
    </div>
  )
}
