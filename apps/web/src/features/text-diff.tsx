/**
 * A line diff as the Files page shows it: a change made on the server under unsaved edits, and a version of a
 * file's history. The lines come from diffLines (packages/shared/src/text-diff.ts): each change with a few
 * unchanged lines around it, the old and the new line number in front, and inside a line that replaces another the
 * part that differs marked.
 */
import type { DiffLine, TextDiff } from '@space-station/shared'
import { plural } from '@/lib/format'
import { cn } from '@/lib/utils'

const ROW: Record<DiffLine['type'], string> = {
  same: '',
  add: 'bg-success/10',
  remove: 'bg-destructive/10',
}
const SIGN: Record<DiffLine['type'], { text: string; className: string; name: string }> = {
  same: { text: ' ', className: '', name: '' },
  add: { text: '+', className: 'text-success', name: 'Added: ' },
  remove: { text: '−', className: 'text-destructive', name: 'Removed: ' },
}
const SPAN: Record<DiffLine['type'], string> = {
  same: '',
  add: 'rounded-xs bg-success/30',
  remove: 'rounded-xs bg-destructive/30',
}

/** How many lines a diff adds and removes, as `+3 −1`. */
export function DiffStat({ diff, className }: { diff: TextDiff; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 font-mono text-xs', className)}>
      <span aria-hidden className="text-success">
        +{diff.added}
      </span>
      <span aria-hidden className="text-destructive">
        −{diff.removed}
      </span>
      <span className="sr-only">
        {plural(diff.added, 'line')} added, {diff.removed} removed
      </span>
    </span>
  )
}

function Skipped({ lines }: { lines: number }) {
  return (
    <div className="sticky left-0 bg-muted/40 px-3 py-0.5 text-[11px] text-muted-foreground">
      {plural(lines, 'unchanged line')}
    </div>
  )
}

function Line({ line }: { line: DiffLine }) {
  const sign = SIGN[line.type]
  const [from, to] = line.span ?? [0, 0]
  return (
    <div className={cn('flex', ROW[line.type])}>
      <span aria-hidden className="w-10 shrink-0 select-none pr-2 text-right text-muted-foreground/70">
        {line.a ?? ''}
      </span>
      <span aria-hidden className="w-10 shrink-0 select-none pr-2 text-right text-muted-foreground/70">
        {line.b ?? ''}
      </span>
      <span aria-hidden className={cn('w-4 shrink-0 select-none text-center', sign.className)}>
        {sign.text}
      </span>
      <span className="whitespace-pre pr-3">
        {sign.name && <span className="sr-only">{sign.name}</span>}
        {line.span ? (
          <>
            {line.text.slice(0, from)}
            <span className={SPAN[line.type]}>{line.text.slice(from, to)}</span>
            {line.text.slice(to)}
          </>
        ) : (
          // an empty line keeps its height
          line.text || ' '
        )}
      </span>
    </div>
  )
}

/**
 * The diff's lines in a box that scrolls both ways. `label` names it for a screen reader ("What changed in
 * default.conf on the server").
 */
export function TextDiffView({
  diff,
  label,
  className,
}: {
  diff: TextDiff
  label: string
  className?: string
}) {
  const none = diff.hunks.length === 0
  return (
    // a scroller that holds no control takes the focus itself, or the keyboard cannot scroll it
    <section
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: see above
      tabIndex={0}
      className={cn(
        'overflow-auto rounded-lg border bg-log font-mono text-xs leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        className,
      )}
    >
      {diff.coarse && (
        <p className="sticky left-0 border-b px-3 py-1.5 font-sans text-muted-foreground text-xs">
          Too many lines differ to match them up: the old text reads as removed, the new one as added.
        </p>
      )}
      {none && !diff.finalNewline ? (
        <p className="px-3 py-2 font-sans text-muted-foreground text-xs">No differences</p>
      ) : (
        <div className="min-w-max py-1">
          {diff.hunks.map((h) => (
            <div key={`${h.lines[0]?.a ?? 'a'}:${h.lines[0]?.b ?? 'b'}`}>
              {h.skipped > 0 && <Skipped lines={h.skipped} />}
              {h.lines.map((l) => (
                <Line key={`${l.type}:${l.a ?? ''}:${l.b ?? ''}`} line={l} />
              ))}
            </div>
          ))}
          {diff.tail > 0 && !none && <Skipped lines={diff.tail} />}
          {diff.finalNewline && (
            <p className="sticky left-0 px-3 py-0.5 font-sans text-[11px] text-muted-foreground">
              {diff.finalNewline === 'added'
                ? 'The file now ends with a line break'
                : 'The file no longer ends with a line break'}
            </p>
          )}
        </div>
      )}
    </section>
  )
}
