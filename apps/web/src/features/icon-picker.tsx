import { ICON_COLOR_LABELS, ICON_COLORS, type IconColor, parseIconColor } from '@space-station/shared'
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { gridMove, iconSections } from '@/lib/icon-picker'
import { ServiceIcon } from '@/lib/icons'
import { cn } from '@/lib/utils'

/**
 * A service's icon and its colour, for the General section and the New service dialog. The trigger is the icon
 * itself; the popover holds the colour dots, a search box and the catalogue's icons by group.
 *
 * The popover is modal: a non-modal one inside a dialog or the sheet cannot be scrolled with the wheel (the dialog's
 * scroll lock keeps the wheel for itself), and the grid scrolls. Picking a colour keeps it open, so the grid shows the
 * icons in the new colour; picking an icon closes it, and the focus goes back to the trigger.
 *
 * The grid is one tab stop (a roving tabindex): Tab goes from the search box to the icon picked, or to the first one
 * the search finds, and the arrow keys move from there (`gridMove`, lib/icon-picker.ts).
 */
export function IconPicker({
  icon,
  color,
  seed,
  onIconChange,
  onColorChange,
}: {
  icon: string
  /** The icon colour ('' is Auto, from seed). */
  color: string
  /** What Auto picks the colour from: the service's slug. */
  seed: string
  onIconChange: (icon: string) => void
  onColorChange: (color: IconColor | '') => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen} modal>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Change icon"
          className="rounded-lg outline-offset-2 hover:opacity-85"
        >
          <ServiceIcon icon={icon} seed={seed} color={color} size="lg" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Icon"
        className="w-80"
        // the search box rather than the first colour dot: finding an icon is what the popover is mostly for
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          ;(e.currentTarget as HTMLElement | null)?.querySelector('input')?.focus()
        }}
      >
        <PickerBody
          icon={icon}
          color={color}
          seed={seed}
          onIconChange={(id) => {
            onIconChange(id)
            setOpen(false)
          }}
          onColorChange={onColorChange}
        />
      </PopoverContent>
    </Popover>
  )
}

/** The popover's contents: mounted while it is open, so each opening starts with an empty search. */
function PickerBody({
  icon,
  color,
  seed,
  onIconChange,
  onColorChange,
}: {
  icon: string
  color: string
  seed: string
  onIconChange: (icon: string) => void
  onColorChange: (color: IconColor | '') => void
}) {
  const [query, setQuery] = useState('')
  const sections = useMemo(() => iconSections(query), [query])
  const found = sections.flatMap((s) => s.entries)
  /** The icon that holds the grid's tab stop, as the arrow keys last left it. */
  const [active, setActive] = useState(icon)
  /** The icon under the pointer, named in the line under the grid. */
  const [hovered, setHovered] = useState<string | null>(null)
  /** The icon that has the keyboard focus, named there when no pointer is over one. */
  const [focused, setFocused] = useState<string | null>(null)
  // the tab stop stays on an icon the search still finds: the one moved to, else the one picked, else the first
  const tabStop = [active, icon].find((id) => found.some((e) => e.id === id)) ?? found[0]?.id
  const grid = useRef<HTMLDivElement>(null)
  const button = (id: string) => grid.current?.querySelector<HTMLElement>(`[data-icon="${CSS.escape(id)}"]`)

  // a logo far down the list shows where it is when the popover opens. scrollTop, not scrollIntoView: the popover
  // is still being placed, and scrollIntoView would scroll the page or the dialog behind it too
  useEffect(() => {
    const el = grid.current?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (grid.current && el) grid.current.scrollTop = el.offsetTop - grid.current.clientHeight / 2
  }, [])

  const onGridKey = (e: KeyboardEvent<HTMLElement>) => {
    const from = e.currentTarget.dataset.icon
    if (!from) return
    const to = gridMove(sections, from, e.key)
    if (to === undefined) return
    e.preventDefault()
    setActive(to)
    button(to)?.focus()
  }

  const picked = parseIconColor(color)
  // the pointer's icon, else the focused one, else the picked one: only one the search still shows
  const named = [hovered, focused, icon].map((id) => found.find((e) => e.id === id)).find(Boolean)?.label

  return (
    <>
      <RadioGroup
        aria-label="Icon colour"
        className="flex w-auto flex-wrap gap-2 px-0.5 py-1"
        value={picked || 'auto'}
        onValueChange={(v) => onColorChange(parseIconColor(v))}
      >
        {(['auto', ...ICON_COLORS] as const).map((c) => {
          const label = c === 'auto' ? 'Auto' : ICON_COLOR_LABELS[c]
          return (
            <Tooltip key={c}>
              <TooltipTrigger asChild>
                {/* the generated radio, made a dot of the colour. The tooltip trigger sets its own data-state on
                    the dot, so the checked ring keys on aria-checked, which the radio keeps; after:inset-0 keeps
                    the radio's wider click area from reaching into the next dot */}
                <RadioGroupItem
                  value={c}
                  aria-label={label}
                  className="size-5 cursor-pointer border-0 after:inset-0 focus-visible:outline-2 focus-visible:outline-foreground focus-visible:outline-offset-[4px] focus-visible:outline-solid aria-checked:ring-2 aria-checked:ring-foreground aria-checked:ring-offset-2 aria-checked:ring-offset-popover"
                  // Auto is every colour, as it may land on any of them
                  style={{
                    background:
                      c === 'auto'
                        ? `conic-gradient(${ICON_COLORS.map((k) => `var(--icon-${k})`).join(', ')}, var(--icon-red))`
                        : `var(--icon-${c})`,
                  }}
                />
              </TooltipTrigger>
              <TooltipContent side="bottom">{label}</TooltipContent>
            </Tooltip>
          )
        })}
      </RadioGroup>
      <Input
        aria-label="Search icons"
        placeholder="postgres, mail, camera…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          // into the grid, as from a combobox into its list
          if (e.key !== 'ArrowDown' || !tabStop) return
          e.preventDefault()
          setActive(tabStop)
          button(tabStop)?.focus()
        }}
      />
      {/* relative: the icons' offsetTop is measured from here, for the scroll on open */}
      <div ref={grid} className="relative -mx-1 max-h-64 overflow-y-auto px-1">
        {sections.map((s) => (
          // a fieldset is the group element: its legend names the group for a screen reader
          <fieldset key={s.group} className="m-0 min-w-0 border-0 p-0 pb-2">
            <legend className="py-1 font-medium text-muted-foreground text-xs">{s.group}</legend>
            <div className="grid grid-cols-8 gap-1">
              {s.entries.map((e) => (
                <button
                  key={e.id}
                  type="button"
                  data-icon={e.id}
                  aria-label={e.label}
                  aria-pressed={e.id === icon}
                  tabIndex={e.id === tabStop ? 0 : -1}
                  className={cn(
                    'flex items-center justify-center rounded-md p-0.5 outline-offset-1 hover:bg-muted',
                    e.id === icon && 'bg-muted ring-1 ring-foreground/60',
                  )}
                  onClick={() => onIconChange(e.id)}
                  onFocus={() => {
                    setActive(e.id)
                    setFocused(e.id)
                  }}
                  onBlur={() => setFocused((f) => (f === e.id ? null : f))}
                  onKeyDown={onGridKey}
                  onPointerEnter={() => setHovered(e.id)}
                  onPointerLeave={() => setHovered((h) => (h === e.id ? null : h))}
                >
                  <ServiceIcon icon={e.id} seed={seed} color={color} size="sm" />
                </button>
              ))}
            </div>
          </fieldset>
        ))}
        <div role="status">
          {found.length === 0 && (
            <p className="py-6 text-center text-muted-foreground text-sm">No icon matches “{query.trim()}”</p>
          )}
        </div>
      </div>
      {/* the name of the icon under the pointer, else the focused one, else the one picked; screen readers have it as
          the button's name */}
      <p aria-hidden className="h-4 truncate text-muted-foreground text-xs">
        {named}
      </p>
    </>
  )
}
