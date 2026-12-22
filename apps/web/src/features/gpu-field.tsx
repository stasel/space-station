/**
 * The GPUs field of the Advanced section: a drop-down for none, an Intel or AMD card found on the server, or the GPUs
 * Docker gives (all, a number of them, or with "Choose GPUs…" the chosen ones as chips and a button that opens the
 * server's GPUs to pick from). A card is a device: choosing it fills in Devices and Supplementary groups, whose text
 * this field therefore takes too. lib/gpus.ts decides what is offered and what a choice sets.
 *
 * In the list a pick toggles: it stays open for the next one, and the chosen ones are ticked. A GPU that is not listed
 * can be added by typing its id, and an empty list says so, to screen readers too (a status region). A chip removed
 * with its cross hands the focus on (to the next chip's cross, or the button), as the capability pickers do.
 *
 * Under the field: what the review would warn about on this server (gpuWarnings), and for an NVIDIA card that only
 * lacks the toolkit, how to set it up. Space station does not do that itself: it takes root on the server, and the
 * restart of Docker stops every container, Space station's too.
 */
import { gpuWarnings } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { ExternalLink, Plus, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { CopyButton, LabelInfo } from '@/components/common'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Field, FieldDescription } from '@/components/ui/field'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  BY_HAND,
  chooseGpus,
  type GpuFields,
  gpuChoiceOf,
  gpuChoices,
  gpuItems,
  gpuLabel,
  NO_MEMORY,
  noGpuText,
  toggleGpu,
  toolkitCommands,
} from '@/lib/gpus'
import { trpc, UNBATCHED } from '@/lib/trpc'

const INFO =
  'Gives the container GPUs. An NVIDIA GPU needs the NVIDIA Container Toolkit on the server, as `docker run --gpus` does. An Intel or AMD GPU is a device: choosing it fills in Devices and Supplementary groups.'
const TOOLKIT_GUIDE =
  'https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html'

export function GpuField({ value, onChange }: { value: GpuFields; onChange: (next: GpuFields) => void }) {
  // A request of its own, as system.host is: it can wait for Docker's deadline and for the look at the server's cards
  const server = useQuery({
    ...trpc.system.gpus.queryOptions(undefined, UNBATCHED),
    staleTime: 30_000,
    // the first look at the cards can take longer than the server waits (the helper's image is pulled): ask again for
    // a minute, not for as long as the page is open on a server that cannot look
    refetchInterval: (q) => (q.state.data?.cards === null && q.state.dataUpdateCount < 12 ? 5_000 : false),
  })
  const host = server.data ?? null
  const [memory, setMemory] = useState(NO_MEMORY)
  const { gpus } = value
  const warnings = gpus.type === 'ids' && !gpus.ids.length ? [] : gpuWarnings(gpus, host)
  const commands = toolkitCommands(host, gpus)
  const choice = gpuChoiceOf(host, value)
  return (
    <Field>
      <LabelInfo htmlFor="adv-gpus" label="GPUs" info={INFO} descriptionId="adv-gpus-info" />
      <Select
        value={choice}
        // which card these devices are, and so which groups go with them, is only known with the answer
        disabled={server.isPending && choice === BY_HAND}
        onValueChange={(v) => {
          const next = chooseGpus(v, host, value, memory)
          setMemory(next.memory)
          onChange(next.fields)
        }}
      >
        <SelectTrigger id="adv-gpus" aria-describedby="adv-gpus-info" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {gpuChoices(host, value, memory).map((c) => (
            <SelectItem key={c.value} value={c.value} disabled={c.disabled}>
              {c.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {gpus.type === 'ids' && (
        <GpuPicker
          host={host}
          value={gpus.ids}
          onChange={(ids) => onChange({ ...value, gpus: { type: 'ids', ids } })}
        />
      )}
      {warnings.length > 0 && (
        <FieldDescription className="text-warning">
          {warnings.map((w) => (
            <span key={w} className="block">
              {w}
            </span>
          ))}
        </FieldDescription>
      )}
      {commands && <ToolkitSetup commands={commands} />}
    </Field>
  )
}

/** How to set up NVIDIA's toolkit on the server: its install guide, and the commands after it. */
function ToolkitSetup({ commands }: { commands: string[] }) {
  return (
    <div className="grid gap-1.5 text-muted-foreground text-xs">
      <p>
        Follow{' '}
        <a
          href={TOOLKIT_GUIDE}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-foreground hover:underline"
        >
          NVIDIA's install guide
          <ExternalLink className="size-3 text-muted-foreground" />
        </a>
        , then run on the server:
      </p>
      <div className="flex items-start gap-1 rounded-md border bg-muted/40 py-1.5 pr-1 pl-2.5">
        <pre className="min-w-0 flex-1 whitespace-pre-wrap break-words font-mono text-[12px] text-foreground leading-relaxed">
          {commands.join('\n')}
        </pre>
        <CopyButton value={commands.join('\n')} label="Copy commands" />
      </div>
      <p>The restart stops every container for a moment, Space station too.</p>
    </div>
  )
}

function GpuPicker({
  host,
  value,
  onChange,
}: {
  host: Parameters<typeof gpuItems>[0]
  /** The ids chosen, as stored. */
  value: readonly string[]
  onChange: (next: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const chipsRef = useRef<HTMLUListElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  /** After a remove, the chip whose cross takes the focus (-1: the button that opens the list). */
  const [focusChip, setFocusChip] = useState<number | null>(null)
  useEffect(() => {
    if (focusChip === null) return
    const cross =
      focusChip >= 0 ? chipsRef.current?.querySelectorAll<HTMLElement>('[data-chip-remove]')[focusChip] : null
    ;(cross ?? buttonRef.current)?.focus()
    setFocusChip(null)
  }, [focusChip])
  const items = open ? gpuItems(host, value, search) : []
  const remove = (index: number) => {
    onChange(value.filter((_, i) => i !== index))
    setFocusChip(value.length > 1 ? Math.min(index, value.length - 2) : -1)
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {value.length > 0 ? (
        <ul ref={chipsRef} aria-label="Chosen GPUs" className="flex min-w-0 flex-wrap gap-1.5">
          {value.map((id, i) => (
            <li
              key={id}
              title={id}
              className="inline-flex max-w-full items-center rounded-md border bg-muted/40 py-0.5 pl-2 text-xs"
            >
              <span className="truncate">{gpuLabel(id, host)}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="mx-0.5 size-5 shrink-0"
                aria-label={`Remove ${gpuLabel(id, host)}`}
                data-chip-remove
                onClick={() => remove(i)}
              >
                <X className="size-3" />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <span className="text-muted-foreground text-sm">Choose at least one GPU</span>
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
            Add GPU
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-[min(24rem,calc(100vw-2rem))] p-0" align="start">
          {/* narrowed and ordered by lib/gpus.ts, not by cmdk's fuzzy match */}
          <Command shouldFilter={false} loop>
            <CommandInput
              aria-label="Search GPUs"
              placeholder="Search, or type an id"
              value={search}
              onValueChange={setSearch}
            />
            <CommandList>
              {/* only shown: the status region below is what a screen reader says */}
              <CommandEmpty aria-hidden className="px-4">
                {noGpuText(host)}
              </CommandEmpty>
              <CommandGroup>
                {items.map((g) => (
                  <CommandItem
                    key={g.id}
                    value={g.id}
                    data-checked={g.chosen}
                    onSelect={() => onChange(toggleGpu(value, g.id))}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">
                        {g.label}
                        {/* the tick only shows */}
                        {g.chosen && <span className="sr-only"> (chosen)</span>}
                      </span>
                      {g.detail && (
                        <span className="block truncate font-mono text-[12px] text-muted-foreground">
                          {g.detail}
                        </span>
                      )}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
          <span role="status" className="sr-only">
            {open && items.length === 0 ? noGpuText(host) : null}
          </span>
        </PopoverContent>
      </Popover>
    </div>
  )
}
