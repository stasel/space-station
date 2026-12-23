/**
 * A text field that suggests values while you type, and always takes what you type. Taken out of the New service
 * dialog's image field so other fields (the GitHub repository, host folders, variable names) can share it.
 *
 * `useAutocomplete` holds the list's state and the ARIA wiring of a combobox whose input keeps the focus
 * (aria-activedescendant): arrows move through the suggestions and wrap around, Enter picks one instead of
 * submitting the form, the mouse highlights and picks without taking the focus. `AutocompleteInput` puts it on an
 * input with the list in a popover: in a portal, so a scrolling dialog cannot clip it, and as the topmost layer it
 * takes the first Escape (a dialog around it closes on the next one). A click in the list leaves the focus in the
 * input, so leaving the input closes the list. The line shown in place of suggestions (`empty`: a hint, "loading",
 * an error) is also put in a status region next to the input, so a screen reader says it: the list itself only
 * reports its options.
 */
import {
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'

export interface AutocompleteOption {
  value: string
  content: ReactNode
}

export function useAutocomplete({
  count,
  onPick,
  enabled = true,
  autoHighlight = false,
  hasEmpty = false,
  onOpenChange,
}: {
  /** How many suggestions there are now. */
  count: number
  onPick: (index: number) => void
  /** While false the list stays hidden (e.g. another picker is open over it). */
  enabled?: boolean
  /**
   * Highlights the first suggestion, so Enter picks it at once. It may change while the list is open (e.g. only
   * while the text is no value of its own): a highlight it gave follows it, one the arrows or the mouse gave stays.
   */
  autoHighlight?: boolean
  /** Shows the list with no suggestions too (for an empty or error line). */
  hasEmpty?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const base = useId()
  const listId = `${base}-list`
  const optionId = useCallback((i: number) => `${base}-option-${i}`, [base])
  const [open, setOpenState] = useState(false)
  /** The suggestion that Enter picks, -1 for none. */
  const [highlight, setHighlight] = useState(-1)
  /** The highlight was moved by the arrows or the mouse since the list opened or the text changed. */
  const moved = useRef(false)
  const shown = open && enabled && (count > 0 || hasEmpty)

  const setOpen = useCallback(
    (o: boolean) => {
      setOpenState(o)
      onOpenChange?.(o)
    },
    [onOpenChange],
  )
  const close = useCallback(() => {
    setOpen(false)
    setHighlight(-1)
    moved.current = false
  }, [setOpen])
  /** Opens the list for new input: the highlight starts over. */
  const show = useCallback(() => {
    setOpen(true)
    // autoHighlight is still the one of the text before this input; the effect below follows the new one
    setHighlight(autoHighlight ? 0 : -1)
    moved.current = false
  }, [setOpen, autoHighlight])

  // a hidden list is a closed one: it does not come back by itself when the other picker closes
  useEffect(() => {
    if (!enabled && open) close()
  }, [enabled, open, close])
  // fewer suggestions than before: the highlight stays on one that exists; and it follows autoHighlight unless the
  // arrows or the mouse moved it
  useEffect(() => {
    if (highlight >= count) setHighlight(autoHighlight && count > 0 ? 0 : -1)
    else if (autoHighlight && highlight < 0 && count > 0) setHighlight(0)
    else if (!autoHighlight && highlight >= 0 && !moved.current) setHighlight(-1)
  }, [count, highlight, autoHighlight])
  useEffect(() => {
    if (shown && highlight >= 0)
      document.getElementById(optionId(highlight))?.scrollIntoView({ block: 'nearest' })
  }, [shown, highlight, optionId])

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && count > 0) {
      e.preventDefault()
      const down = e.key === 'ArrowDown'
      moved.current = true
      setOpen(true)
      setHighlight((h) => (!shown || h < 0 ? (down ? 0 : count - 1) : (h + (down ? 1 : -1) + count) % count))
    } else if (e.key === 'Enter' && shown && highlight >= 0 && highlight < count) {
      // picks the suggestion instead of submitting the form
      e.preventDefault()
      onPick(highlight)
    }
  }

  return {
    shown,
    open,
    highlight,
    setHighlight,
    show,
    close,
    onKeyDown,
    /** For the input. */
    inputProps: {
      role: 'combobox',
      'aria-autocomplete': 'list',
      'aria-expanded': shown,
      'aria-controls': shown ? listId : undefined,
      'aria-activedescendant': shown && highlight >= 0 ? optionId(highlight) : undefined,
      autoComplete: 'off',
    } as const,
    listId,
    /** For each suggestion: highlights on hover, picks on click, never takes the focus. */
    optionProps: (i: number) => ({
      id: optionId(i),
      role: 'option' as const,
      'aria-selected': i === highlight,
      tabIndex: -1,
      onMouseDown: (e: { preventDefault(): void }) => e.preventDefault(),
      onMouseMove: () => {
        moved.current = true
        setHighlight(i)
      },
      onClick: () => onPick(i),
    }),
  }
}

export function AutocompleteInput({
  id,
  value,
  onValueChange,
  options,
  onPick,
  listLabel,
  enabled = true,
  autoHighlight = false,
  openOnFocus = false,
  empty,
  loading = false,
  startAddon,
  onOpenChange,
  onEnter,
  inputProps,
  continues,
  className,
  listClassName,
}: {
  id: string
  value: string
  onValueChange: (value: string) => void
  options: AutocompleteOption[]
  onPick: (value: string) => void
  /** The list's accessible name, e.g. "Docker Hub images". */
  listLabel: string
  enabled?: boolean
  autoHighlight?: boolean
  /**
   * Shows the suggestions on focus, before anything is typed. When it only turns true while the field has the focus
   * (what it depends on was still loading), they show then, unless the user typed or pressed a key meanwhile.
   */
  openOnFocus?: boolean
  /**
   * A line shown in place of the suggestions when there are none (a hint or an error); omit for no list. Plain text
   * is best: a screen reader hears it through a status region.
   */
  empty?: ReactNode
  /** A spinner at the end of the field. */
  loading?: boolean
  startAddon?: ReactNode
  /** Whether the list is open, e.g. to fetch suggestions only then. */
  onOpenChange?: (open: boolean) => void
  /**
   * Enter that picks no suggestion (none is highlighted), e.g. to take the typed text at once. Preventing the
   * default closes the list; otherwise Enter submits the form around the field.
   */
  onEnter?: (e: KeyboardEvent<HTMLInputElement>) => void
  inputProps?: Omit<ComponentProps<'input'>, 'id' | 'value' | 'onChange' | 'role'>
  /**
   * Whether a picked value goes on with suggestions of its own, e.g. a folder whose sub-folders follow: the list then
   * stays open for them, with nothing highlighted, instead of closing.
   */
  continues?: (value: string) => boolean
  /** For the field's box, e.g. its place in a grid. */
  className?: string
  /** For the list, which is as wide as the field: e.g. a minimum width for suggestions of two lines. */
  listClassName?: string
}) {
  const anchor = useRef<HTMLDivElement>(null)
  const hasEmpty = empty !== undefined && empty !== null && empty !== false
  const ac = useAutocomplete({
    count: options.length,
    enabled,
    autoHighlight,
    hasEmpty,
    onOpenChange,
    onPick: (i) => {
      const o = options[i]
      if (!o) return
      onPick(o.value)
      if (continues?.(o.value)) ac.show()
      else ac.close()
    },
  })
  /** The field got the focus while openOnFocus was false, and nothing was done in it since. */
  const waiting = useRef(false)
  const { show } = ac
  useEffect(() => {
    if (!openOnFocus || !waiting.current) return
    waiting.current = false
    show()
  }, [openOnFocus, show])
  return (
    <Popover open={ac.shown} onOpenChange={(o) => !o && ac.close()}>
      <PopoverAnchor asChild>
        <InputGroup ref={anchor} className={className}>
          {startAddon && <InputGroupAddon>{startAddon}</InputGroupAddon>}
          <InputGroupInput
            spellCheck={false}
            {...inputProps}
            {...ac.inputProps}
            id={id}
            value={value}
            onChange={(e) => {
              waiting.current = false
              onValueChange(e.target.value)
              ac.show()
            }}
            onFocus={(e) => {
              inputProps?.onFocus?.(e)
              if (openOnFocus) ac.show()
              else waiting.current = true
            }}
            onBlur={(e) => {
              inputProps?.onBlur?.(e)
              waiting.current = false
              ac.close()
            }}
            onKeyDown={(e) => {
              waiting.current = false
              inputProps?.onKeyDown?.(e)
              if (!e.defaultPrevented) ac.onKeyDown(e)
              // ac.onKeyDown prevents the default of an Enter that picks a suggestion
              if (e.key !== 'Enter' || e.defaultPrevented || !onEnter) return
              onEnter(e)
              if (e.defaultPrevented) ac.close()
            }}
          />
          <InputGroupAddon align="inline-end">{loading && <Spinner />}</InputGroupAddon>
        </InputGroup>
      </PopoverAnchor>
      {/* always there, so a change of its text is announced (a region that appears with its text often is not) */}
      <span role="status" className="sr-only">
        {ac.shown && options.length === 0 && hasEmpty ? empty : null}
      </span>
      <PopoverContent
        align="start"
        className={cn(
          'max-h-[min(18rem,var(--radix-popover-content-available-height))] w-(--radix-popover-trigger-width) gap-0 overflow-y-auto p-1',
          listClassName,
        )}
        // the input keeps the focus while the list is open, also when the list is clicked (between options, its
        // scrollbar): the popover itself could take it
        onOpenAutoFocus={(e) => e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onInteractOutside={(e) => {
          if (anchor.current?.contains(e.target as Node)) e.preventDefault()
        }}
      >
        <div id={ac.listId} role="listbox" aria-label={listLabel}>
          {options.map((o, i) => (
            // the input handles the keys (aria-activedescendant); optionProps adds the mouse handlers
            <div
              key={o.value}
              {...ac.optionProps(i)}
              className={cn(
                'flex cursor-default items-start gap-2.5 rounded-md px-2 py-1.5',
                i === ac.highlight && 'bg-accent',
              )}
            >
              {o.content}
            </div>
          ))}
        </div>
        {/* outside the list, which holds only options; the status region above says it */}
        {options.length === 0 && hasEmpty && (
          <div aria-hidden className="px-2 py-1.5 text-muted-foreground text-sm">
            {empty}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
