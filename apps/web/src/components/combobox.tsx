import { ChevronsUpDown } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'

export interface ComboItem {
  value: string
  /** What the list shows; defaults to the value. */
  label?: ReactNode
  /** Extra words the search matches (descriptions, authors). */
  keywords?: string[]
}

/**
 * A searchable picker that also accepts a typed value the list doesn't have (a repository URL, a branch that was
 * just pushed, a commit SHA), when `custom` turns the text into one.
 */
export function Combobox({
  id,
  value,
  display,
  placeholder,
  searchPlaceholder,
  items,
  onChange,
  custom,
  loading,
  empty = 'Nothing found',
  invalid,
  disabled,
  className,
  onOpenChange,
}: {
  id?: string
  value: string
  display?: ReactNode
  placeholder: string
  searchPlaceholder?: string
  items: ComboItem[]
  onChange: (value: string) => void
  custom?: (typed: string) => string | null
  loading?: boolean
  empty?: ReactNode
  invalid?: boolean
  disabled?: boolean
  className?: string
  /** Called when the list opens or closes, e.g. to load the items only once they are wanted. */
  onOpenChange?: (open: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const list = useRef<HTMLDivElement>(null)
  // cmdk highlights the first match whenever the search changes, but can leave the list scrolled to where that item
  // was before it sorted the matches (e.g. after a paste), so the item Enter picks is out of sight: back to the top
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs whenever the search changes
  useEffect(() => {
    const frame = requestAnimationFrame(() => list.current?.scrollTo({ top: 0 }))
    return () => cancelAnimationFrame(frame)
  }, [search])
  const typed = custom && search.trim() ? custom(search.trim()) : null
  const showTyped = typed !== null && !items.some((i) => i.value === typed)
  const changeOpen = (o: boolean) => {
    setOpen(o)
    if (!o) setSearch('')
    onOpenChange?.(o)
  }
  const pick = (v: string) => {
    onChange(v)
    changeOpen(false)
  }
  return (
    // modal: inside a dialog, the dialog's scroll lock would otherwise swallow wheel events in the list
    <Popover modal open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-invalid={invalid || undefined}
          disabled={disabled}
          className={cn('w-full justify-between px-3 font-normal', className)}
        >
          <span className={cn('min-w-0 truncate text-left', !value && 'text-muted-foreground')}>
            {value ? (display ?? value) : placeholder}
          </span>
          {loading ? <Spinner /> : <ChevronsUpDown className="opacity-50" />}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-(--radix-popover-trigger-width) min-w-80 p-0" align="start">
        <Command>
          <CommandInput placeholder={searchPlaceholder} value={search} onValueChange={setSearch} />
          <CommandList ref={list}>
            <CommandEmpty>{loading ? 'Loading…' : empty}</CommandEmpty>
            {items.length > 0 && (
              <CommandGroup>
                {items.map((i) => (
                  <CommandItem
                    key={i.value}
                    value={i.value}
                    keywords={i.keywords}
                    data-checked={i.value === value}
                    onSelect={() => pick(i.value)}
                  >
                    {i.label ?? i.value}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {/* After the list: cmdk highlights the first match in the order shown (it sorts the items inside a group,
                never the groups), so Enter after a partial search ("8-alp") takes the best tag or branch it matches,
                and the typed text only when nothing in the list does. Its keyword is the search itself, which always
                matches, also where `custom` rewrites it (a pasted GitHub URL becomes owner/name). */}
            {showTyped && typed && (
              <CommandGroup>
                <CommandItem value={`typed:${typed}`} keywords={[search]} onSelect={() => pick(typed)}>
                  <span className="text-muted-foreground">Use</span>
                  <span className="truncate font-mono">{typed}</span>
                </CommandItem>
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
