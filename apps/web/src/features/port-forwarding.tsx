/**
 * The port mappings of a service, one line each: a container port forwarded to a host port, its protocol and the
 * address the host port listens on. In host network mode the app opens its ports on the server itself, so a line has
 * one port. Accessible names of its controls, which screen readers announce and the e2e specs find them by (keep them
 * stable):
 * - each mapping is a group named "Port mapping <container> to <host>/<protocol>", e.g. "Port mapping 5432 to
 *   15432/tcp" ("Port mapping 8123/tcp" in host network mode, "New port mapping" until its numbers are ports);
 * - in it: "Container port", "Host port", "Protocol", "Host IP" (the select), "Host IP address" (the field for a
 *   specific address) and "Remove port mapping"; in host network mode "Port" instead of the two port fields;
 * - the button "Add port mapping".
 * Above the lines, a heading row shows the same names to sighted users (the fields keep their own accessible names,
 * so it is hidden from screen readers).
 */
import { MAX_PORTS, type PortProtocol } from '@space-station/shared'
import { ArrowRight, Plus, Trash2, TriangleAlert } from 'lucide-react'
import { type Ref, useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import { NumberInput } from '@/components/number-input'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  type DraftMapping,
  hostIpValid,
  type IpMode,
  ipModeOf,
  isPortNumber,
  mappingProblem,
  newMapping,
} from '@/lib/port-drafts'

function mappingName(m: DraftMapping, hostMode: boolean): string {
  if (hostMode)
    return isPortNumber(m.containerPort)
      ? `Port mapping ${m.containerPort}/${m.protocol}`
      : 'New port mapping'
  return isPortNumber(m.containerPort) && isPortNumber(m.hostPort)
    ? `Port mapping ${m.containerPort} to ${m.hostPort}/${m.protocol}`
    : 'New port mapping'
}

/** A number typed that is not a port (0, 70000, text): the field is marked. An empty field is only incomplete. */
const notAPort = (n: number | null) => n !== null && !isPortNumber(n)

/** What the parent asks of the list: Forward in the exposed ports adds its mappings through it. */
export interface PortForwardingHandle {
  /** Adds a mapping, which takes the focus as one added with the Add button does. */
  add: (mapping: DraftMapping) => void
}

export function PortForwarding({
  mappings,
  onChange,
  hostMode = false,
  serverLanIp,
  ref,
}: {
  mappings: DraftMapping[]
  onChange: (mappings: DraftMapping[]) => void
  hostMode?: boolean
  serverLanIp: string
  ref?: Ref<PortForwardingHandle>
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const addRef = useRef<HTMLButtonElement>(null)
  // A mapping added (here, or with Forward in the exposed ports) takes the focus on its first field to fill in: the
  // container port of a blank line, the host port of one forwarded from a port (selected, so typing replaces it).
  // Only one added through the list: `addedHere` is the count it makes. Lines that come from outside (a change staged in
  // another tab, which starts the edits again from the staged settings) leave the focus where the user has it.
  const count = useRef(mappings.length)
  const addedHere = useRef<number | null>(null)
  const add = (m: DraftMapping) => {
    addedHere.current = mappings.length + 1
    onChange([...mappings, m])
  }
  useImperativeHandle(ref, () => ({ add }))
  useEffect(() => {
    const added = mappings.length === count.current + 1 && addedHere.current === mappings.length
    if (mappings.length !== count.current) addedHere.current = null
    count.current = mappings.length
    if (!added) return
    const rows = listRef.current?.querySelectorAll<HTMLElement>('[data-mapping]')
    const last = rows?.[rows.length - 1]
    const forwarded = !hostMode && isPortNumber(mappings[mappings.length - 1]?.containerPort)
    const field = last?.querySelector<HTMLInputElement>(forwarded ? 'input[data-host-port]' : 'input')
    field?.focus()
    if (forwarded) field?.select()
  }, [mappings, hostMode])
  /** After a remove, the line whose first field takes the focus (-1: the Add button), so it does not drop to the page. */
  const [focusRow, setFocusRow] = useState<number | null>(null)
  useEffect(() => {
    if (focusRow === null) return
    const row =
      focusRow >= 0 ? listRef.current?.querySelectorAll<HTMLElement>('[data-mapping]')[focusRow] : null
    ;(row?.querySelector<HTMLElement>('input') ?? addRef.current)?.focus()
    setFocusRow(null)
  }, [focusRow])
  /**
   * A key per line that stays with it when a line above is removed, so a field never shows the text typed into the
   * line it replaced (NumberInput keeps text that is no number). Lines replaced from outside (Reset) get the keys of
   * their positions.
   */
  const keys = useRef<number[]>([])
  const lastKey = useRef(0)
  while (keys.current.length < mappings.length) keys.current.push(++lastKey.current)
  keys.current.length = mappings.length
  const update = (i: number, m: DraftMapping) => onChange(mappings.map((x, j) => (j === i ? m : x)))
  const remove = (i: number) => {
    keys.current.splice(i, 1)
    onChange(mappings.filter((_, j) => j !== i))
    // the line that takes its place, or the one before it, or the Add button
    setFocusRow(mappings.length > 1 ? Math.min(i, mappings.length - 2) : -1)
  }
  return (
    <div ref={listRef} className="space-y-2">
      {mappings.length === 0 ? (
        <p className="rounded-lg border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
          {hostMode
            ? "Host network mode: the app's ports open on the server itself. List them so that Space station checks no other service uses them."
            : 'No port mappings. Map a port to reach the service from your LAN, such as a database from a desktop tool. Other containers reach it on its networks without one.'}
        </p>
      ) : (
        // the names of the fields, lined up with them (the border and padding of a line, its widths and gaps)
        <div
          aria-hidden="true"
          className="flex items-center gap-2 border border-transparent px-3 text-muted-foreground text-xs"
        >
          {hostMode ? (
            <>
              <span className="w-24 shrink-0">Port</span>
              <span className="w-20 shrink-0">Protocol</span>
            </>
          ) : (
            <>
              <span className="w-24 shrink-0">Container port</span>
              <span className="w-4 shrink-0" />
              <span className="w-24 shrink-0">Host port</span>
              <span className="w-20 shrink-0">Protocol</span>
              <span className="w-4 shrink-0" />
              <span>Listens on</span>
            </>
          )}
        </div>
      )}
      {mappings.map((m, i) => (
        <MappingRow
          key={keys.current[i]}
          mapping={m}
          hostMode={hostMode}
          serverLanIp={serverLanIp}
          problem={mappingProblem(mappings, i, hostMode)}
          onChange={(next) => update(i, next)}
          onRemove={() => remove(i)}
        />
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          ref={addRef}
          type="button"
          variant="outline"
          size="sm"
          disabled={mappings.length >= MAX_PORTS}
          onClick={() => add(newMapping())}
        >
          <Plus />
          Add port mapping
        </Button>
        {mappings.length > MAX_PORTS && (
          <span className="text-destructive text-xs">
            A service can have at most {MAX_PORTS} port mappings: remove {mappings.length - MAX_PORTS}.
          </span>
        )}
      </div>
    </div>
  )
}

function MappingRow({
  mapping: m,
  hostMode,
  serverLanIp,
  problem,
  onChange,
  onRemove,
}: {
  mapping: DraftMapping
  hostMode: boolean
  serverLanIp: string
  /** Why it cannot be staged beside the others (a host port used twice), or null. */
  problem: string | null
  onChange: (m: DraftMapping) => void
  onRemove: () => void
}) {
  const id = useId()
  const ipChoice = ipModeOf(m)
  const ipInvalid = !hostMode && !hostIpValid(m)
  const everywhere = m.hostIp === '0.0.0.0' || m.hostIp === '::'
  // the host port follows the container port while they are the same, as a new mapping starts
  const setContainerPort = (v: number | null) =>
    onChange({
      ...m,
      containerPort: v,
      hostPort: hostMode || m.hostPort === m.containerPort ? v : m.hostPort,
    })
  const protocol = (
    <Select value={m.protocol} onValueChange={(v) => onChange({ ...m, protocol: v as PortProtocol })}>
      <SelectTrigger size="sm" className="w-20" aria-label="Protocol">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="tcp">TCP</SelectItem>
        <SelectItem value="udp">UDP</SelectItem>
      </SelectContent>
    </Select>
  )
  const remove = (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      className="ml-auto text-muted-foreground"
      onClick={onRemove}
      title="Remove port mapping"
      aria-label="Remove port mapping"
    >
      <Trash2 />
    </Button>
  )
  // the field the problem is about says it, as a screen reader reads it on the way in
  const problemId = problem ? `${id}-problem` : undefined
  // a host port that is open wider than the LAN: said under the line, and by the Host IP select
  const noLanIp = !hostMode && !serverLanIp && ipChoice === 'lan'
  const exposureId = !hostMode && (everywhere || noLanIp) ? `${id}-exposure` : undefined
  return (
    <fieldset
      data-mapping
      aria-label={mappingName(m, hostMode)}
      className="min-w-0 rounded-lg border bg-card/40 px-3 py-2"
    >
      {hostMode ? (
        <div className="flex flex-wrap items-center gap-2">
          <NumberInput
            className="h-8 w-24 font-mono"
            placeholder="8080"
            aria-label="Port"
            value={m.containerPort}
            aria-invalid={notAPort(m.containerPort) || !!problem}
            aria-describedby={problemId}
            onValueChange={setContainerPort}
          />
          {protocol}
          <span className="text-muted-foreground text-xs">open on the server (host network)</span>
          {remove}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <NumberInput
            className="h-8 w-24 font-mono"
            placeholder="5432"
            aria-label="Container port"
            value={m.containerPort}
            aria-invalid={notAPort(m.containerPort)}
            onValueChange={setContainerPort}
          />
          <ArrowRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <NumberInput
            data-host-port
            className="h-8 w-24 font-mono"
            placeholder="15432"
            aria-label="Host port"
            value={m.hostPort}
            aria-invalid={notAPort(m.hostPort) || !!problem}
            aria-describedby={problemId}
            onValueChange={(v) => onChange({ ...m, hostPort: v })}
          />
          {protocol}
          <span className="w-4 shrink-0 text-center text-muted-foreground text-xs">on</span>
          <Select
            value={ipChoice}
            onValueChange={(v) =>
              onChange({
                ...m,
                ipMode: v as IpMode,
                hostIp: v === 'lan' ? '' : v === 'all' ? '0.0.0.0' : '127.0.0.1',
              })
            }
          >
            <SelectTrigger size="sm" className="w-48" aria-label="Host IP" aria-describedby={exposureId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="lan">
                LAN IP {serverLanIp ? `(${serverLanIp})` : '(set in Settings)'}
              </SelectItem>
              <SelectItem value="all">All interfaces (0.0.0.0)</SelectItem>
              <SelectItem value="custom">Specific address…</SelectItem>
            </SelectContent>
          </Select>
          {ipChoice === 'custom' && (
            <Input
              className="h-8 w-36 font-mono"
              value={m.hostIp}
              placeholder="127.0.0.1"
              aria-label="Host IP address"
              aria-invalid={ipInvalid}
              aria-describedby={ipInvalid ? `${id}-ip-error` : undefined}
              // a saved mapping has no ipMode yet: keep "Specific address…" while the field is emptied
              onChange={(e) => onChange({ ...m, ipMode: 'custom', hostIp: e.target.value.trim() })}
            />
          )}
          {remove}
        </div>
      )}
      {(problem || ipInvalid || exposureId) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {problem && (
            <span id={`${id}-problem`} className="text-destructive">
              {problem}
            </span>
          )}
          {ipInvalid && (
            <span id={`${id}-ip-error`} className="text-destructive">
              Enter an IPv4 or IPv6 address
            </span>
          )}
          {/* written out, not in a tooltip: keyboard, screen reader and touch users read it too */}
          {exposureId && (
            <span id={exposureId} className="inline-flex items-start gap-1 text-warning">
              <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
              {everywhere
                ? 'Open on every network the server is on, past ufw: Docker writes its own firewall rules.'
                : 'No LAN IP set (Settings): Docker publishes on every interface, past ufw.'}
            </span>
          )}
        </div>
      )}
    </fieldset>
  )
}
