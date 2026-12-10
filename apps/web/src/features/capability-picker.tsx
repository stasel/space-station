/**
 * Add capabilities and Drop capabilities in the Advanced section: the chosen ones as chips (what each allows in a
 * tooltip, a remove button each) and a button that opens the catalog to search, by name or by what one allows, and
 * pick from. A pick toggles: the list stays open for the next one, and the chosen ones are ticked. A typed name the
 * catalog lacks can still be added, as long as it is one the spec takes; it shows as unknown to Space station, and a
 * search that finds nothing says how to add one, to screen readers too (`NO_CAP_MATCH`, in a status region). Names
 * stay as they are stored (`CAP_NET_ADMIN` is not rewritten to `NET_ADMIN`); lib/capabilities.ts decides what is
 * offered, and in which order. Under the chips: what the section's warnings say of this list (`capabilityWarnings`).
 * A chip removed with its cross hands the focus on (to the next chip's cross, or the button), so it does not drop to
 * the top of the sheet.
 */
import { Plus, TriangleAlert, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTapTooltip } from '@/components/common'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Field, FieldDescription, FieldTitle } from '@/components/ui/field'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  type CapList,
  capabilityGroups,
  capChip,
  NO_CAP_MATCH,
  noneText,
  riskSentence,
  toggleCap,
} from '@/lib/capabilities'
import { cn } from '@/lib/utils'

const LABELS: Record<CapList, { title: string; button: string }> = {
  add: { title: 'Add capabilities', button: 'Add capability' },
  drop: { title: 'Drop capabilities', button: 'Drop capability' },
}

/**
 * A chosen capability. Its name is a button that does nothing but show what the capability allows (and why it is
 * risky), on hover, keyboard focus or a tap, as InfoTip does; the cross removes it.
 */
function Chip({ name, list, onRemove }: { name: string; list: CapList; onRemove: () => void }) {
  const chip = capChip(name, list)
  const tip = useTapTooltip()
  const text = chip.risk ? `${chip.summary}. ${riskSentence(chip.risk)}` : chip.summary
  return (
    <li
      className={cn(
        'inline-flex max-w-full items-center rounded-md border bg-muted/40 text-xs',
        !chip.known && 'border-dashed',
      )}
    >
      <Tooltip {...tip.root}>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="inline-flex min-w-0 items-center gap-1 rounded-l-md py-0.5 pr-1 pl-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            {...tip.trigger}
          >
            <span className="truncate font-mono">{name}</span>
            {/* a space between the words for the text and the button's name; flex shows none */}
            {!chip.known && ' '}
            {!chip.known && <span className="shrink-0 text-muted-foreground">unknown to Space station</span>}
            {chip.risk && <TriangleAlert aria-hidden className="size-3 shrink-0 text-warning" />}
          </button>
        </TooltipTrigger>
        {/* one span, as the content lays out its children as flex items; the plain text for screen readers */}
        <TooltipContent className="max-w-xs" aria-label={text}>
          <span>
            <span className="block">{chip.summary}</span>
            {chip.risk && <span className="mt-1 block">{riskSentence(chip.risk)}</span>}
          </span>
        </TooltipContent>
      </Tooltip>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="mr-0.5 size-5 shrink-0"
        aria-label={`Remove ${name}`}
        data-chip-remove
        onClick={onRemove}
      >
        <X className="size-3" />
      </Button>
    </li>
  )
}

export function CapabilityPicker({
  list,
  value,
  other,
  privileged,
  onChange,
  warnings,
}: {
  list: CapList
  /** The names chosen, as stored. */
  value: readonly string[]
  /** The other picker's names: an ALL there changes what matters here. */
  other: readonly string[]
  /** Privileged mode, which gives every capability whatever the lists say. */
  privileged: boolean
  onChange: (next: string[]) => void
  /** What capabilityWarnings says of this list. */
  warnings: readonly string[]
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  // a new search starts at the top of the list, where its best match is (as in components/combobox.tsx)
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs whenever the search changes
  useEffect(() => {
    const frame = requestAnimationFrame(() => listRef.current?.scrollTo({ top: 0 }))
    return () => cancelAnimationFrame(frame)
  }, [search])
  const chipsRef = useRef<HTMLUListElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  /**
   * After a remove, the chip whose cross takes the focus (-1: the button that opens the list). The focused cross goes
   * with its chip, and the browser would drop the focus to the page, which the sheet then takes: a keyboard user's
   * next Tab would start over at its top.
   */
  const [focusChip, setFocusChip] = useState<number | null>(null)
  useEffect(() => {
    if (focusChip === null) return
    const cross =
      focusChip >= 0 ? chipsRef.current?.querySelectorAll<HTMLElement>('[data-chip-remove]')[focusChip] : null
    ;(cross ?? buttonRef.current)?.focus()
    setFocusChip(null)
  }, [focusChip])
  const labels = LABELS[list]
  const groups = open ? capabilityGroups({ list, chosen: value, other, search }) : []
  const remove = (index: number) => {
    onChange(value.filter((_, i) => i !== index))
    // the chip that takes its place, or the one before it, or the button
    setFocusChip(value.length > 1 ? Math.min(index, value.length - 2) : -1)
  }
  return (
    <Field aria-labelledby={`${id}-title`}>
      <FieldTitle id={`${id}-title`}>{labels.title}</FieldTitle>
      <div className="flex flex-wrap items-center gap-1.5">
        {value.length > 0 ? (
          <ul ref={chipsRef} aria-label={labels.title} className="flex flex-wrap gap-1.5">
            {value.map((name, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a stored list may hold a name twice
              <Chip key={`${name}-${i}`} name={name} list={list} onRemove={() => remove(i)} />
            ))}
          </ul>
        ) : (
          <span className="text-muted-foreground text-sm">{noneText(list, other, privileged)}</span>
        )}
        <Popover
          // modal: inside the sheet, its scroll lock would otherwise swallow wheel events in the list
          modal
          open={open}
          onOpenChange={(o) => {
            setOpen(o)
            if (!o) setSearch('')
          }}
        >
          <PopoverTrigger asChild>
            <Button ref={buttonRef} type="button" variant="outline" size="sm" className="h-7">
              <Plus />
              {labels.button}
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-[min(28rem,calc(100vw-2rem))] p-0" align="start">
            {/* the list is narrowed and ordered by lib/capabilities.ts, not by cmdk's fuzzy match */}
            <Command shouldFilter={false} loop>
              <CommandInput
                aria-label={`Search capabilities to ${list}`}
                placeholder="Search by name or what it allows"
                value={search}
                onValueChange={setSearch}
              />
              <CommandList ref={listRef}>
                {/* only shown: the status region below is what a screen reader says (the list only reports its
                    options), and this one, which cmdk leaves in the accessibility tree, would say it a second time */}
                <CommandEmpty aria-hidden>{NO_CAP_MATCH}</CommandEmpty>
                {groups.map((g) => (
                  <CommandGroup key={g.id} heading={g.heading}>
                    {g.choices.map((c) => (
                      <CommandItem
                        key={c.name}
                        value={c.name}
                        data-checked={c.chosen}
                        onSelect={() => onChange(toggleCap(value, c.name))}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="font-mono text-[13px]">{c.name}</span>
                            {c.risk && <TriangleAlert aria-hidden className="size-3.5 text-warning" />}
                            {/* the tick only shows */}
                            {c.chosen && <span className="sr-only">(chosen)</span>}
                          </span>
                          <span className="block text-muted-foreground text-xs">{c.summary}</span>
                          {c.risk && (
                            <span className="block text-warning text-xs">{riskSentence(c.risk)}</span>
                          )}
                        </span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ))}
              </CommandList>
            </Command>
            {/* there from the list's opening, so a search that empties it is said; inside the popover, as a modal one
                hides the rest of the page from screen readers (as components/autocomplete-input.tsx does) */}
            <span role="status" className="sr-only">
              {open && groups.length === 0 ? NO_CAP_MATCH : null}
            </span>
          </PopoverContent>
        </Popover>
      </div>
      {warnings.length > 0 && (
        <FieldDescription className="text-warning">
          {warnings.map((w) => (
            <span key={w} className="block">
              {w}
            </span>
          ))}
        </FieldDescription>
      )}
    </Field>
  )
}
