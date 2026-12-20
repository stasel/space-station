/**
 * Depends on, in a service's General tab: the services it needs, one per line with a remove button each, and a button
 * under them that opens the project's other services to search and pick from. The section's heading names it, so it
 * has no title of its own. A pick toggles: the list stays open for the next one, and the chosen ones are ticked. The
 * services its settings reference come first; one that depends on this service, directly or through others, is there
 * but cannot be picked, and says why (lib/dependencies.ts decides what is offered). A line removed with its button
 * hands the focus on (to the next line's button, or the one that opens the list), as the capability pickers do.
 */
import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { EmptyHint } from '@/components/common'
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
import { dependencyChoices, type ProjectService, type ServiceLink } from '@/lib/dependencies'

const NO_MATCH = 'No service of this project matches'

export function DependsOnPicker({
  self,
  services,
  links,
  value,
  onChange,
  disabled,
}: {
  self: ProjectService
  services: readonly ProjectService[]
  /** The canvas's arrows, for what every other service depends on and what this one references. */
  links: readonly ServiceLink[]
  /** The slugs chosen, as stored. */
  value: readonly string[]
  onChange: (next: string[]) => void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const listRef = useRef<HTMLUListElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  /** After a remove, the line whose button takes the focus (-1: the button that opens the list). */
  const [focusLine, setFocusLine] = useState<number | null>(null)
  useEffect(() => {
    if (focusLine === null) return
    const remove =
      focusLine >= 0 ? listRef.current?.querySelectorAll<HTMLElement>('[data-line-remove]')[focusLine] : null
    ;(remove ?? buttonRef.current)?.focus()
    setFocusLine(null)
  }, [focusLine])
  const others = services.filter((s) => s.id !== self.id)
  const nameOf = new Map(services.map((s) => [s.slug, s.name]))
  const choices = open ? dependencyChoices({ self, services, links, chosen: value, search }) : []
  const toggle = (slug: string) =>
    onChange(value.includes(slug) ? value.filter((s) => s !== slug) : [...value, slug])
  const remove = (index: number) => {
    onChange(value.filter((_, i) => i !== index))
    setFocusLine(value.length > 1 ? Math.min(index, value.length - 2) : -1)
  }
  return (
    <div className="space-y-2">
      {value.length > 0 ? (
        <ul ref={listRef} aria-label="Depends on" className="divide-y rounded-lg border text-sm">
          {value.map((slug, i) => {
            const name = nameOf.get(slug)
            return (
              <li key={slug} className="flex items-center gap-2 py-1 pr-1.5 pl-3">
                <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                  <span className="truncate">{name ?? slug}</span>
                  {!name ? (
                    <span className="text-muted-foreground text-xs">Not a service of this project</span>
                  ) : (
                    // the slug (its address) only when the name doesn't say it already
                    name !== slug && (
                      <span className="font-mono text-[12px] text-muted-foreground">{slug}</span>
                    )
                  )}
                </span>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  data-line-remove
                  className="text-muted-foreground"
                  title="Remove"
                  aria-label={`Remove ${name ?? slug}`}
                  disabled={disabled}
                  onClick={() => remove(i)}
                >
                  <Trash2 />
                </Button>
              </li>
            )
          })}
        </ul>
      ) : (
        <EmptyHint className="py-3">
          {others.length === 0
            ? 'This project has no other service to depend on'
            : 'This service depends on no other service'}
        </EmptyHint>
      )}
      <div>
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
            <Button
              ref={buttonRef}
              type="button"
              variant="outline"
              size="sm"
              className="h-7"
              disabled={disabled || others.length === 0}
            >
              <Plus />
              Add service
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-[min(24rem,calc(100vw-2rem))] p-0" align="start">
            <Command shouldFilter={false} loop>
              <CommandInput
                aria-label="Search services"
                placeholder="Search services"
                value={search}
                onValueChange={setSearch}
              />
              <CommandList>
                {/* only shown: the status region below is what a screen reader says */}
                <CommandEmpty aria-hidden>{NO_MATCH}</CommandEmpty>
                <CommandGroup>
                  {choices.map((c) => (
                    <CommandItem
                      key={c.slug}
                      value={c.slug}
                      data-checked={c.chosen}
                      disabled={!!c.unavailable}
                      onSelect={() => toggle(c.slug)}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate">{c.name}</span>
                          {c.name !== c.slug && (
                            <span className="font-mono text-[12px] text-muted-foreground">{c.slug}</span>
                          )}
                          {c.chosen && <span className="sr-only">(chosen)</span>}
                        </span>
                        {c.unavailable ? (
                          <span className="block text-muted-foreground text-xs">{c.unavailable}</span>
                        ) : (
                          c.referenced && (
                            <span className="block text-muted-foreground text-xs">
                              Referenced in its settings
                            </span>
                          )
                        )}
                      </span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              </CommandList>
            </Command>
            <span role="status" className="sr-only">
              {open && choices.length === 0 ? NO_MATCH : null}
            </span>
          </PopoverContent>
        </Popover>
      </div>
    </div>
  )
}
