/**
 * The update arrows (lib/updates.ts says when and what they say): the accent colour for an update within the tag,
 * which Update installs, and `--newer` for a version beyond the tag, which takes a change of the tag. The same arrow
 * in two colours, on the service card, in the sheet's header and beside the Updates part's lines.
 */
import { ArrowUp } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { type UpdateInfo, type UpdateTone, updateArrows } from '@/lib/updates'
import { cn } from '@/lib/utils'

const TONE: Record<UpdateTone, string> = {
  available: 'bg-primary/15 text-primary',
  newer: 'bg-newer/15 text-newer',
}

/** One arrow, without a name: the text beside it or the tooltip of UpdateArrows says what it means. */
export function UpdateArrow({ tone, className }: { tone: UpdateTone; className?: string }) {
  return (
    <span
      data-tone={tone}
      className={cn('inline-flex flex-none items-center rounded-full p-0.5', TONE[tone], className)}
    >
      <ArrowUp aria-hidden className="size-3" strokeWidth={2.5} />
    </span>
  )
}

/** The arrows of a service's updates, each with its text in a tooltip and as sr-only text; nothing without any. */
export function UpdateArrows({ update }: { update: UpdateInfo | null | undefined }) {
  const arrows = updateArrows(update)
  if (arrows.length === 0) return null
  return (
    <span className="inline-flex items-center gap-1">
      {arrows.map((a) => (
        <Tooltip key={a.tone}>
          <TooltipTrigger asChild>
            <span
              data-update={a.tone}
              className={cn('inline-flex items-center rounded-full p-0.5', TONE[a.tone])}
            >
              <ArrowUp aria-hidden className="size-3" strokeWidth={2.5} />
              <span className="sr-only">{a.text}</span>
            </span>
          </TooltipTrigger>
          <TooltipContent>{a.text}</TooltipContent>
        </Tooltip>
      ))}
    </span>
  )
}
