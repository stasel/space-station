import {
  ULIMIT_NAMES,
  ULIMIT_UNLIMITED,
  type Ulimit,
  type UlimitName,
  ulimitIssues,
} from '@space-station/shared'
import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { EmptyHint, InfoTip } from '@/components/common'
import { NumberInput } from '@/components/number-input'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'

/** Every row has valid numbers (an empty or invalid field is NaN) and no name is listed twice. */
export function ulimitsValid(ulimits: readonly Ulimit[]): boolean {
  return (
    ulimits.every((u) => ulimitIssues(u).length === 0) &&
    new Set(ulimits.map((u) => u.name)).size === ulimits.length
  )
}

/** The name a new row gets: the first one not listed yet, the likeliest first. */
const ADD_ORDER: readonly UlimitName[] = [
  ...new Set<UlimitName>(['nofile', 'nproc', 'memlock', 'core', 'stack', ...ULIMIT_NAMES]),
]

/** What each limit counts, in the kernel's unit: behind each row's info button. */
const HINTS: Readonly<Record<UlimitName, string>> = {
  core: 'Core dump size, in bytes.',
  cpu: 'CPU time, in seconds.',
  data: 'Data segment size, in bytes.',
  fsize: 'Largest file it may write, in bytes.',
  locks: 'File locks.',
  memlock: 'Locked memory, in bytes.',
  msgqueue: 'POSIX message queues, in bytes.',
  nice: 'Nice ceiling: 20 minus the lowest nice value it may set.',
  nofile: 'Open files, 64 to 1048576. Docker 29 starts containers with 1024; databases may need 65536.',
  nproc: 'Processes of its user ID, counted across the host; root ignores it.',
  rss: 'Resident memory, in bytes. Linux ignores it: use the memory limit.',
  rtprio: 'Real-time priority ceiling, 0 to 99.',
  rttime: 'Real-time CPU time without blocking, in microseconds.',
  sigpending: 'Queued signals.',
  stack: 'Stack size, in bytes.',
}

const hint = (name: UlimitName) => (name === 'nofile' ? HINTS[name] : `${HINTS[name]} -1 is unlimited.`)

const isUnlimited = (u: Ulimit) =>
  u.name !== 'nofile' && u.soft === ULIMIT_UNLIMITED && u.hard === ULIMIT_UNLIMITED

/**
 * The ulimits of a service: one row per limit with its name, soft and hard limits and, where it may be, an Unlimited
 * switch. A name listed in one row cannot be picked in another. What a limit counts is behind an info button beside
 * its name, and is the description of the row's fields (an sr-only copy), as a line under every row was too busy.
 */
export function UlimitsEditor({ ulimits, onChange }: { ulimits: Ulimit[]; onChange: (u: Ulimit[]) => void }) {
  const id = useId()
  const rowsRef = useRef<HTMLDivElement>(null)
  const addRef = useRef<HTMLButtonElement>(null)
  /** After an add or a remove, the row whose name select takes the focus (-1: the Add button). */
  const [focusRow, setFocusRow] = useState<number | null>(null)
  useEffect(() => {
    if (focusRow === null) return
    const select =
      focusRow >= 0 ? rowsRef.current?.querySelectorAll<HTMLElement>('[data-ulimit-name]')[focusRow] : null
    ;(select ?? addRef.current)?.focus()
    setFocusRow(null)
  }, [focusRow])

  /**
   * A key per row that stays with it when a row above is removed, so a field never shows the text typed into the
   * row it replaced (both invalid: NaN). Rows replaced from outside (Reset) get the keys of their positions.
   */
  const keys = useRef<number[]>([])
  const lastKey = useRef(0)
  while (keys.current.length < ulimits.length) keys.current.push(++lastKey.current)
  keys.current.length = ulimits.length

  const used = new Set(ulimits.map((u) => u.name))
  const next = ADD_ORDER.find((n) => !used.has(n))
  const update = (i: number, u: Ulimit) => onChange(ulimits.map((x, j) => (j === i ? u : x)))
  const remove = (i: number) => {
    keys.current.splice(i, 1)
    onChange(ulimits.filter((_, j) => j !== i))
    // the row that takes its place, or the one before it, or the Add button
    setFocusRow(ulimits.length > 1 ? Math.min(i, ulimits.length - 2) : -1)
  }

  return (
    <div className="space-y-2">
      {ulimits.length === 0 && <EmptyHint>No ulimits.</EmptyHint>}
      {ulimits.length > 0 && (
        <div ref={rowsRef} className="space-y-2">
          {ulimits.map((u, i) => {
            const row = `${id}-${i}`
            const unlimited = isUnlimited(u)
            const issues = ulimitIssues(u)
            const messages = [...new Set(issues.map((x) => x.message))]
            const invalid = (field: 'soft' | 'hard') => issues.some((x) => x.field === field)
            const describedBy = (field: 'soft' | 'hard') =>
              invalid(field) ? `${row}-error ${row}-hint` : `${row}-hint`
            return (
              <fieldset
                key={keys.current[i]}
                aria-label={`Ulimit ${u.name}`}
                className="min-w-0 rounded-lg border bg-card/40 px-3 py-2"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Select value={u.name} onValueChange={(v) => update(i, { ...u, name: v as UlimitName })}>
                    <SelectTrigger
                      size="sm"
                      className="w-32 font-mono"
                      aria-label="Ulimit name"
                      aria-describedby={`${row}-hint`}
                      data-ulimit-name=""
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {ULIMIT_NAMES.map((n) => (
                        <SelectItem
                          key={n}
                          value={n}
                          disabled={n !== u.name && used.has(n)}
                          className="font-mono"
                        >
                          {n}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <InfoTip label={`About ${u.name}`} text={hint(u.name)} />
                  {(['soft', 'hard'] as const).map((field) => (
                    <div key={field} className="flex items-center gap-1.5">
                      <span aria-hidden className="text-muted-foreground text-xs">
                        {field === 'soft' ? 'Soft' : 'Hard'}
                      </span>
                      <NumberInput
                        className="h-8 w-32 font-mono"
                        aria-label={`${u.name} ${field} limit`}
                        aria-invalid={invalid(field)}
                        aria-describedby={describedBy(field)}
                        disabled={unlimited}
                        placeholder={unlimited ? 'unlimited' : undefined}
                        value={unlimited ? null : u[field]}
                        onValueChange={(v) => update(i, { ...u, [field]: v ?? Number.NaN })}
                      />
                    </div>
                  ))}
                  {u.name !== 'nofile' && (
                    <div className="flex items-center gap-1.5">
                      <Switch
                        id={`${row}-unlimited`}
                        aria-label={`Unlimited ${u.name}`}
                        checked={unlimited}
                        onCheckedChange={(on) =>
                          update(i, {
                            ...u,
                            soft: on ? ULIMIT_UNLIMITED : Number.NaN,
                            hard: on ? ULIMIT_UNLIMITED : Number.NaN,
                          })
                        }
                      />
                      <Label
                        htmlFor={`${row}-unlimited`}
                        className="font-normal text-muted-foreground text-xs"
                      >
                        Unlimited
                      </Label>
                    </div>
                  )}
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    className="ml-auto text-muted-foreground"
                    onClick={() => remove(i)}
                    title={`Remove ulimit ${u.name}`}
                    aria-label={`Remove ulimit ${u.name}`}
                  >
                    <Trash2 />
                  </Button>
                </div>
                <span id={`${row}-hint`} className="sr-only">
                  {hint(u.name)}
                </span>
                {messages.length > 0 && (
                  <p id={`${row}-error`} className="mt-0.5 text-destructive text-xs">
                    {messages.join('. ')}
                  </p>
                )}
              </fieldset>
            )
          })}
        </div>
      )}
      <Button
        ref={addRef}
        type="button"
        variant="outline"
        size="sm"
        disabled={!next}
        onClick={() => {
          if (!next) return
          onChange([...ulimits, { name: next, soft: Number.NaN, hard: Number.NaN }])
          setFocusRow(ulimits.length)
        }}
      >
        <Plus />
        Add ulimit
      </Button>
    </div>
  )
}
