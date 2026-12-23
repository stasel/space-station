/**
 * A network's address settings and its members, for the project settings page (the project network) and the Networks
 * page's edit sheet (a shared network); the New network dialog uses the fields alone. Addresses are Automatic (Docker
 * picks them) or Custom: the user types one block, or has the server suggest a free one (networks.suggest), and the
 * form shows its two halves, the containers' (the network's own) and the private names' (its internal `_names` twin,
 * where services reach each other by name). Problems show under each field: the rules at once, overlaps with Docker's
 * networks, other networks and the LAN IP once the server has checked what is typed (networks.check), and a line
 * saying there are none once it has.
 *
 * Settings take effect when Docker creates the networks. Once they exist, a change is saved but Docker keeps their
 * addresses: the state pill reads "Differs from Docker" and says what differs, and nothing changes in Docker until the
 * user recreates the networks ("Recreate network" next to the state: a confirm dialog says what it does, lists the
 * containers that are reconnected in place, from networks.recreatePreview, and why it would be refused now; it
 * applies the saved settings, so it is blocked while the form has unsaved changes). A save that leaves the change
 * pending opens that dialog itself. The state also says which addresses Docker's networks have, the ones it picked
 * when no subnet is set included, and whether a recreate is running or did not finish.
 *
 * A save writes what the server answers into the query's cache at once (as the General form of the project settings
 * page does), so the form, the halves and the state follow it even while the live connection is down; the form is not
 * remounted, so the focus stays where it was (unless the recreate dialog opens), and only an edit that is what was
 * saved is cleared.
 */
import type { NetworkKind, NetworkProblem, NetworkSettings, SubnetHalves } from '@space-station/shared'
import { formatIpv4, parseCidr, sameNetworkSettings, settingsHalves } from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ChevronRight, CircleCheck, RefreshCw, RotateCcw, Save, Sparkles } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  BlockedButton,
  Code,
  ConfirmDialog,
  InfoTip,
  LabelInfo,
  LoadError,
  Loading,
} from '@/components/common'
import { ServiceStatusBadge, TonePill } from '@/components/status'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useDebounced } from '@/hooks/use-debounced'
import { useOnOpen } from '@/hooks/use-on-open'
import {
  alignedBlock,
  canRecreate,
  DEFAULT_PREFIX,
  dockerAddressesText,
  draftChanged,
  draftOf,
  draftProblems,
  fieldProblems,
  halvesDetailText,
  halvesText,
  hasErrors,
  type NetworkDraft,
  NO_OVERLAP_INFO,
  NO_OVERLAP_TEXT,
  noOverlap,
  RECREATE_CAVEATS,
  RECREATING_TEXT,
  recreateContainerText,
  recreatedText,
  recreateSummary,
  SAVE_FIRST_TEXT,
  SAVED_PENDING_TEXT,
  SUBNET_PREFIXES,
  saveDisabled,
  savedText,
  settingsOf,
  stateMark,
  stateText,
  subnetPrefix,
  UNFINISHED_TEXT,
  withPrefix,
} from '@/lib/network-settings'
import { toastLines } from '@/lib/toast-lines'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { usageMark } from '@/lib/usage'
import { cn } from '@/lib/utils'

type Report = RouterOutputs['projects']['network']

/** How long the fields must stay unchanged before the server checks them: each check lists Docker's networks. */
const CHECK_DEBOUNCE_MS = 300

/** Which network networks.check checks the settings for (its own addresses are no overlap). */
export type CheckTarget = { kind: 'project'; id: string } | { kind: 'shared'; id?: string; slug?: string }

/** The server's check of the draft, with the settings it was for; null until it answered (useNetworkCheck). */
export type NetworkCheck = { settings: NetworkSettings; problems: readonly NetworkProblem[] } | null

/**
 * The server's check of the draft (networks.check), once the fields have stopped changing: with the settings it was
 * for, so a stale answer is never shown for what is typed now (draftProblems). The settings are debounced as text:
 * useDebounced sets its state to the value it was given, and a new object each render would never settle. `enabled`
 * false (a closed dialog) checks nothing.
 */
export function useNetworkCheck(target: CheckTarget, draft: NetworkDraft, enabled = true): NetworkCheck {
  const typed = JSON.stringify(settingsOf(draft, target.kind))
  const debouncedText = useDebounced(typed, CHECK_DEBOUNCE_MS)
  const debounced = useMemo(() => JSON.parse(debouncedText) as NetworkSettings, [debouncedText])
  const check = useQuery({
    ...trpc.networks.check.queryOptions({ ...target, settings: debounced }),
    // nothing set: the rules are all there is to check
    enabled: enabled && !!debounced.subnet,
    staleTime: 5_000,
  })
  return check.data ? { settings: debounced, problems: check.data } : null
}

const MODE_ITEM =
  'px-3 data-[state=on]:border-primary data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:hover:bg-primary/90'

/** A field's problems: its errors as one alert, then its warnings. `id` is for the field's aria-describedby. */
function Problems({ id, problems }: { id: string; problems: readonly NetworkProblem[] }) {
  if (problems.length === 0) return null
  const errors = problems.filter((p) => p.level === 'error')
  const warnings = problems.filter((p) => p.level === 'warning')
  return (
    <div id={id} className="space-y-1">
      {errors.length > 0 && (
        <FieldError className="whitespace-pre-line">{errors.map((p) => p.message).join('\n')}</FieldError>
      )}
      {warnings.map((p) => (
        <p key={p.message} className="text-sm text-warning">
          {p.message}
        </p>
      ))}
    </div>
  )
}

/** What the subnet is, behind its label's info button (and its accessible description). */
const SUBNET_INFO =
  "One IPv4 block, from /8 to /26, split in two: the lower half is the network's, where containers get their addresses; the upper half is its private names network's, where services reach each other by name."

/**
 * The address fields: the Addresses toggle (Automatic leaves them to Docker), then in Custom the subnet with its
 * prefix select, its halves and what the containers' half holds, and under Advanced the gateway and, for a shared
 * network, the IP range; a shared network's Internal in both modes. `problems` are draftProblems'; `checked` is
 * useNetworkCheck's answer, for the positive state; `target` is the network the "Suggest a block" button asks
 * networks.suggest for (no button without one). Advanced stays open while the gateway or the IP range has a value or
 * a problem, so nothing typed or wrong is folded away.
 */
export function NetworkAddressFields({
  kind,
  idPrefix,
  draft,
  onChange,
  problems,
  checked = null,
  target,
}: {
  kind: NetworkKind
  /** Prefixes the fields' ids, so two forms on a page never share one. */
  idPrefix: string
  draft: NetworkDraft
  onChange: (draft: NetworkDraft) => void
  problems: readonly NetworkProblem[]
  checked?: NetworkCheck
  target?: CheckTarget
}) {
  // kept open once a value is typed in it, so emptying Gateway or IP range never folds the field away under the cursor
  const [advancedShown, setAdvancedShown] = useState(false)
  // the draft as it is when a suggestion arrives, not as it was when the button was pressed
  const latest = useRef(draft)
  latest.current = draft
  const suggest = useMutation(trpc.networks.suggest.mutationOptions())
  const set = (patch: Partial<NetworkDraft>) => onChange({ ...draft, ...patch })
  const custom = draft.mode === 'custom'
  const settings = settingsOf(draft, kind)
  const subnetProblems = fieldProblems(problems, 'subnet')
  const gatewayProblems = fieldProblems(problems, 'gateway')
  const ipRangeProblems = fieldProblems(problems, 'ipRange')
  const subnetErrors = hasErrors(subnetProblems)
  const halves = subnetErrors ? null : settingsHalves(settings)
  const showHalves = !!halves || !custom || !draft.subnet.trim()
  const detail = custom ? halvesDetailText(settings, kind) : null
  const prefix = subnetPrefix(draft.subnet)
  const aligned = custom ? alignedBlock(draft.subnet) : null
  const clear = custom && noOverlap(draft, kind, checked)
  const advancedOpen =
    advancedShown ||
    !!draft.gateway.trim() ||
    (kind === 'shared' && !!draft.ipRange.trim()) ||
    gatewayProblems.length > 0 ||
    ipRangeProblems.length > 0
  const id = (field: string) => `${idPrefix}-${field}`
  /** What a field's aria-describedby lists: only elements that are there. */
  const describedBy = (...ids: (string | false)[]) => ids.filter(Boolean).join(' ')
  const typeSubnet = (subnet: string) => {
    if (suggest.error) suggest.reset()
    set({ subnet })
  }
  const gatewayInfo =
    kind === 'project'
      ? "An address of the containers' half: the containers reach the outside through it. Empty: the first one."
      : draft.internal
        ? "An address of the containers' half. Docker gives it to the network, but on an internal network no container's traffic out goes through it. Empty: the first one."
        : "An address of the containers' half. Empty: the first one."
  const halvesLine = (
    <p
      id={id('halves')}
      className={cn('font-mono text-sm', !custom && 'text-muted-foreground')}
      data-testid="network-halves"
    >
      {halvesText(halves)}
    </p>
  )
  return (
    <>
      <Field>
        <div id={id('mode-label')} className="font-medium text-sm leading-snug">
          Addresses
        </div>
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          aria-labelledby={id('mode-label')}
          value={draft.mode}
          onValueChange={(v) => v && set({ mode: v as NetworkDraft['mode'] })}
        >
          {/* the generated "on" style (bg-muted) hardly differs from a card on the neutral page: the chosen one is
              filled with the accent */}
          <ToggleGroupItem value="auto" className={MODE_ITEM}>
            Automatic
          </ToggleGroupItem>
          <ToggleGroupItem value="custom" className={MODE_ITEM}>
            Custom
          </ToggleGroupItem>
        </ToggleGroup>
        {!custom && halvesLine}
      </Field>
      {custom && (
        <>
          <Field data-invalid={subnetErrors}>
            <LabelInfo
              htmlFor={id('subnet')}
              label="Subnet"
              info={SUBNET_INFO}
              descriptionId={id('subnet-hint')}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id={id('subnet')}
                className="max-w-xs font-mono"
                placeholder="10.20.0.0/24"
                spellCheck={false}
                autoComplete="off"
                value={draft.subnet}
                aria-invalid={subnetErrors}
                aria-describedby={describedBy(
                  showHalves && id('halves'),
                  !!detail && id('halves-detail'),
                  subnetProblems.length > 0 && id('subnet-problems'),
                  clear && id('subnet-clear'),
                  id('subnet-hint'),
                )}
                onChange={(e) => typeSubnet(e.target.value)}
              />
              <Select
                // no selection for a prefix it does not offer, so the field's own message says what is wrong
                value={prefix === null ? '' : String(prefix)}
                onValueChange={(v) => typeSubnet(withPrefix(draft.subnet, Number(v)))}
              >
                <SelectTrigger aria-label="Prefix length" className="w-20 font-mono">
                  <SelectValue placeholder="/…" />
                </SelectTrigger>
                <SelectContent>
                  {SUBNET_PREFIXES.map((n) => (
                    <SelectItem key={n} value={String(n)} className="font-mono">
                      /{n}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {target && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={suggest.isPending}
                  onClick={() =>
                    suggest.mutate(
                      { ...target, prefix: prefix ?? DEFAULT_PREFIX },
                      { onSuccess: (r) => onChange({ ...latest.current, mode: 'custom', subnet: r.subnet }) },
                    )
                  }
                >
                  {suggest.isPending ? <Spinner /> : <Sparkles />}
                  Suggest a block
                </Button>
              )}
            </div>
            {showHalves && halvesLine}
            {detail && (
              <p
                id={id('halves-detail')}
                className="font-mono text-muted-foreground text-xs"
                data-testid="network-halves-detail"
              >
                {detail}
              </p>
            )}
            <Problems id={id('subnet-problems')} problems={subnetProblems} />
            {aligned && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-fit font-mono"
                onClick={() => {
                  typeSubnet(aligned)
                  // the button goes once the block is aligned: the focus stays in the form, on the field it changed
                  document.getElementById(id('subnet'))?.focus()
                }}
              >
                Use {aligned}
              </Button>
            )}
            {suggest.error && (
              <FieldError className="whitespace-pre-line">{errorMessage(suggest.error)}</FieldError>
            )}
            {clear && (
              <div className="flex items-center gap-1 text-sm text-success">
                <CircleCheck className="size-4 shrink-0" />
                <span id={id('subnet-clear')}>{NO_OVERLAP_TEXT}</span>
                <InfoTip label="About the overlap check" text={NO_OVERLAP_INFO} />
              </div>
            )}
          </Field>
          <Collapsible open={advancedOpen} onOpenChange={setAdvancedShown}>
            <CollapsibleTrigger asChild>
              <Button type="button" variant="ghost" size="sm" className="-ml-2">
                <ChevronRight className={cn('transition-transform', advancedOpen && 'rotate-90')} />
                Advanced
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <FieldGroup className="pt-3">
                <Field data-invalid={hasErrors(gatewayProblems)}>
                  <LabelInfo
                    htmlFor={id('gateway')}
                    label="Gateway"
                    info={gatewayInfo}
                    descriptionId={id('gateway-hint')}
                  />
                  <Input
                    id={id('gateway')}
                    className="max-w-xs font-mono"
                    placeholder={halves ? firstAddress(halves) : '10.20.0.1'}
                    spellCheck={false}
                    autoComplete="off"
                    value={draft.gateway}
                    aria-invalid={hasErrors(gatewayProblems)}
                    aria-describedby={describedBy(
                      gatewayProblems.length > 0 && id('gateway-problems'),
                      id('gateway-hint'),
                    )}
                    onChange={(e) => {
                      setAdvancedShown(true)
                      set({ gateway: e.target.value })
                    }}
                  />
                  <Problems id={id('gateway-problems')} problems={gatewayProblems} />
                </Field>
                {kind === 'shared' && (
                  <Field data-invalid={hasErrors(ipRangeProblems)}>
                    <LabelInfo
                      htmlFor={id('ip-range')}
                      label="IP range"
                      info="A block inside the containers' half that Docker gives containers their addresses from, so the rest stays free for addresses you hand out yourself. Empty: all of it."
                      descriptionId={id('ip-range-hint')}
                    />
                    <Input
                      id={id('ip-range')}
                      className="max-w-xs font-mono"
                      placeholder={halves?.containers ?? '10.20.0.64/26'}
                      spellCheck={false}
                      autoComplete="off"
                      value={draft.ipRange}
                      aria-invalid={hasErrors(ipRangeProblems)}
                      aria-describedby={describedBy(
                        ipRangeProblems.length > 0 && id('ip-range-problems'),
                        id('ip-range-hint'),
                      )}
                      onChange={(e) => {
                        setAdvancedShown(true)
                        set({ ipRange: e.target.value })
                      }}
                    />
                    <Problems id={id('ip-range-problems')} problems={ipRangeProblems} />
                  </Field>
                )}
              </FieldGroup>
            </CollapsibleContent>
          </Collapsible>
        </>
      )}
      {kind === 'shared' && (
        <div className="flex items-center gap-1">
          <label className="flex items-center gap-2.5 text-sm" htmlFor={id('internal')}>
            <Checkbox
              id={id('internal')}
              checked={draft.internal}
              aria-describedby={id('internal-hint')}
              onCheckedChange={(v) => set({ internal: v === true })}
            />
            Internal
          </label>
          <InfoTip label="About Internal" text={INTERNAL_INFO} />
          <span id={id('internal-hint')} className="sr-only">
            {INTERNAL_INFO}
          </span>
        </div>
      )}
    </>
  )
}

/** What Internal does, behind its info button (and its accessible description). */
const INTERNAL_INFO =
  "Docker gives this network no route out: traffic on it stays between the containers on it. It does not cut them off the internet: each container still goes out through its project's network."

/** The containers' half's first address after its own: the gateway Docker picks. */
function firstAddress(halves: SubnetHalves): string {
  const c = parseCidr(halves.containers)
  return c ? formatIpv4(c.address + 1) : ''
}

/**
 * The state's pill, with what it means, what differs, and the addresses Docker's networks have. With an `id` it can
 * take the focus (tabIndex -1, no ring): after a recreate the Recreate button is gone, and the focus comes here.
 */
export function NetworkState({
  kind,
  state,
  id,
}: {
  kind: NetworkKind
  state: Report['state']
  id?: string
}) {
  const mark = stateMark(state.state)
  const inDocker = dockerAddressesText(state.docker)
  return (
    <div
      id={id}
      tabIndex={id ? -1 : undefined}
      className="space-y-1.5 outline-none"
      data-testid="network-state"
    >
      <div className="flex flex-wrap items-center gap-2">
        <TonePill tone={mark.tone}>{mark.label}</TonePill>
        <span className="text-muted-foreground text-xs">{stateText(state.state, kind)}</span>
      </div>
      {inDocker && (
        <p className="font-mono text-muted-foreground text-xs" data-testid="network-docker-addresses">
          {inDocker}
        </p>
      )}
      {state.differences.length > 0 && (
        <ul className="list-disc pl-5 text-muted-foreground text-xs">
          {state.differences.map((d) => (
            <li key={d}>{d}</li>
          ))}
        </ul>
      )}
      {state.error && <p className="text-muted-foreground text-xs">{state.error}</p>}
    </div>
  )
}

/** Which network a recreate is about: a project's (the project's id) or a shared one (the network's id). */
type RecreateTarget = { kind: NetworkKind; id: string }

/** How a save went (engine/networks.ts SaveNetworkResult['outcome']). */
type SaveOutcome = Parameters<typeof savedText>[0]

/**
 * "Recreate network" and its confirm dialog, for networks that differ from their settings: what recreating them does
 * to the containers on them (one line, recreateSummary), the containers it puts back from the server's preview
 * (networks.recreatePreview, fetched afresh each time the dialog opens, and again on the live updates of the services'
 * deploys and states), when a service needs a restart after all (a fold), and why it would be refused now, which
 * keeps the confirm button off. The button shows while `show`, and is blocked while the form has unsaved changes
 * (`blocked`, SAVE_FIRST_TEXT): a recreate applies the saved settings, never what is typed.
 *
 * The form holds the dialog's open state, as a save whose outcome is `pending` opens it too (`afterSave`: it then
 * says the settings are saved, and Cancel leaves them pending). The dialog stays mounted when the button goes, which
 * it does once the networks are in sync: after a recreate the new state is fetched before the dialog closes, so the
 * button is gone by then and the focus goes to `focusFallback` (the state) rather than to <body>.
 */
function RecreateNetwork({
  target,
  dockerNames,
  show,
  blocked,
  unfinished,
  open,
  onOpenChange,
  afterSave,
  buttonId,
  focusFallback,
}: {
  target: RecreateTarget
  dockerNames: { network: string; names: string }
  show: boolean
  blocked: string | null
  unfinished: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  afterSave: boolean
  buttonId: string
  focusFallback: () => HTMLElement | null
}) {
  const qc = useQueryClient()
  const [caveatsOpen, setCaveatsOpen] = useState(false)
  const recreate = useMutation(
    trpc.networks.recreate.mutationOptions({
      onSuccess: async (r) => {
        const t = recreatedText(r)
        if (t.warning) toast.warning(t.title, { description: t.description })
        else toast.success(t.title, { description: t.description })
        // the state and the members' new addresses at once, as the live updates would, and before the dialog closes
        await Promise.all([
          qc.invalidateQueries({ queryKey: trpc.projects.network.queryKey() }),
          qc.invalidateQueries({ queryKey: trpc.networks.list.queryKey() }),
          qc.invalidateQueries({ queryKey: trpc.networks.projects.queryKey() }),
        ])
        onOpenChange(false)
      },
    }),
  )
  // not while it runs: what was confirmed stays in view
  const preview = useQuery({
    ...trpc.networks.recreatePreview.queryOptions(target),
    enabled: open && !recreate.isPending,
    staleTime: 0,
  })
  const data = preview.data
  // each opening starts over, by the button or after a save: without the error of an earlier attempt, and with no
  // preview (nor the confirm button) until the one for the settings saved now has come
  useOnOpen(open, () => {
    recreate.reset()
    void qc.resetQueries({ queryKey: trpc.networks.recreatePreview.queryKey(target) })
  })
  const halves = data?.halves
  // those it takes off and puts back; one Space station did not create blocks it, and the refusals name it
  const reconnect = data?.containers.filter((c) => c.ours) ?? []
  return (
    <>
      {show && (
        <BlockedButton
          id={buttonId}
          type="button"
          variant="outline"
          size="sm"
          className="w-fit"
          blocked={blocked}
          onClick={() => onOpenChange(true)}
        >
          <RefreshCw />
          Recreate network
        </BlockedButton>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={onOpenChange}
        title={`Recreate ${dockerNames.network}?`}
        description={
          <p>
            Space station removes <span className="font-mono">{dockerNames.network}</span> and{' '}
            <span className="font-mono">{dockerNames.names}</span> and creates them again with the saved
            settings
            {halves ? (
              <>
                {' '}
                (<span className="font-mono">{halvesText(halves)}</span>)
              </>
            ) : null}
            , then puts every container that was on them back, in place.
          </p>
        }
        confirmLabel="Recreate network"
        // nothing is deleted or restarted: the summary says what it does to the containers
        destructive={false}
        pending={recreate.isPending}
        confirmDisabled={!data || data.refusals.length > 0}
        onConfirm={() => recreate.mutate(target)}
        focusFallback={focusFallback}
      >
        {afterSave && (
          <p className="text-sm" data-testid="recreate-after-save">
            {SAVED_PENDING_TEXT}
          </p>
        )}
        {preview.error ? (
          <p className="whitespace-pre-line text-destructive text-sm">{errorMessage(preview.error)}</p>
        ) : !data ? (
          <Loading className="py-4" />
        ) : (
          <div className="space-y-3 text-sm">
            <p>{recreateSummary(reconnect.length, unfinished)}</p>
            {reconnect.length > 0 && (
              <ul aria-label="Containers to reconnect" className="space-y-0.5">
                {reconnect.map((c) => (
                  <li key={c.id} className="text-xs">
                    <span className="font-mono">{c.name}</span>
                    <span className="text-muted-foreground"> · {recreateContainerText(c)}</span>
                  </li>
                ))}
              </ul>
            )}
            <Collapsible open={caveatsOpen} onOpenChange={setCaveatsOpen}>
              <CollapsibleTrigger asChild>
                <Button type="button" variant="ghost" size="sm" className="-ml-2 text-muted-foreground">
                  <ChevronRight className={cn('transition-transform', caveatsOpen && 'rotate-90')} />
                  When a service needs a restart
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <ul className="list-disc space-y-0.5 pt-1 pl-5 text-muted-foreground text-xs">
                  {RECREATE_CAVEATS.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              </CollapsibleContent>
            </Collapsible>
            {data.refusals.length > 0 && (
              <div className="text-destructive" data-testid="recreate-refusals">
                <div className="font-medium">Cannot recreate the networks now:</div>
                <ul className="list-disc pl-5 text-xs">
                  {data.refusals.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
        {recreate.error && (
          <p className="whitespace-pre-line text-destructive text-sm">{errorMessage(recreate.error)}</p>
        )}
      </ConfirmDialog>
    </>
  )
}

/**
 * The form of a network's address settings, its state and save button. `edit` is what was typed (null: untouched,
 * so the form follows the saved settings, which another tab can change); the parent keeps it, so a save clears it
 * only when it is what was saved. `onSave` sends the cleaned settings and answers how the save went once the parent
 * has put the answer in the query's cache (undefined when no settings were sent); `extra` goes above the address
 * fields (the shared network's description), and `extraChanged` says it changed.
 *
 * A save whose settings Docker's existing networks do not have (`pending`) opens the recreate dialog at once, rather
 * than a toast that says so: the focus is put on the Recreate network button first, so that Cancel gives it back
 * there, and the button stays, as the change is still pending.
 */
function SettingsForm({
  kind,
  idPrefix,
  report,
  checkTarget,
  recreateTarget,
  edit,
  onEdit,
  pending,
  error,
  onSave,
  extra,
  extraChanged = false,
  onReset,
}: {
  kind: NetworkKind
  idPrefix: string
  report: Pick<Report, 'settings' | 'state' | 'dockerNames' | 'unfinishedRecreate' | 'recreating'>
  checkTarget: CheckTarget
  recreateTarget: RecreateTarget
  edit: NetworkDraft | null
  onEdit: (draft: NetworkDraft | null) => void
  pending: boolean
  error: string | null
  onSave: (settings: NetworkSettings, changed: boolean) => Promise<SaveOutcome | undefined>
  extra?: ReactNode
  extraChanged?: boolean
  onReset?: () => void
}) {
  const draft = edit ?? draftOf(report.settings)
  const checked = useNetworkCheck(checkTarget, draft)
  const problems = draftProblems(draft, kind, checked)
  const changed = draftChanged(draft, report.settings, kind)
  const [recreateOpen, setRecreateOpen] = useState(false)
  const [afterSave, setAfterSave] = useState(false)
  // set by a save that left the change pending; acted on once the saved state is rendered, with its button
  const [openAfterSave, setOpenAfterSave] = useState(false)
  const recreateButtonId = `${idPrefix}-recreate`
  useEffect(() => {
    if (!openAfterSave) return
    setOpenAfterSave(false)
    // the dialog gives the focus back to what had it when it opened: the button, not the Save button now disabled
    document.getElementById(recreateButtonId)?.focus()
    setAfterSave(true)
    setRecreateOpen(true)
  }, [openAfterSave, recreateButtonId])
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        onSave(settingsOf(draft, kind), changed).then(
          (outcome) => outcome === 'pending' && setOpenAfterSave(true),
          // the mutation's error shows under the form
          () => {},
        )
      }}
    >
      <FieldGroup>
        <NetworkState kind={kind} state={report.state} id={`${idPrefix}-state`} />
        {report.recreating && (
          <p className="text-muted-foreground text-sm" data-testid="network-recreating">
            {RECREATING_TEXT}
          </p>
        )}
        {report.unfinishedRecreate && (
          <p className="text-sm text-warning" data-testid="network-unfinished">
            {UNFINISHED_TEXT}
          </p>
        )}
        <RecreateNetwork
          target={recreateTarget}
          dockerNames={report.dockerNames}
          show={canRecreate(report.state.state, !!report.unfinishedRecreate, report.recreating)}
          blocked={changed ? SAVE_FIRST_TEXT : null}
          unfinished={!!report.unfinishedRecreate}
          open={recreateOpen}
          onOpenChange={(open) => {
            setRecreateOpen(open)
            if (!open) setAfterSave(false)
          }}
          afterSave={afterSave}
          buttonId={recreateButtonId}
          focusFallback={() => document.getElementById(`${idPrefix}-state`)}
        />
        {extra}
        <NetworkAddressFields
          kind={kind}
          idPrefix={idPrefix}
          draft={draft}
          onChange={onEdit}
          problems={problems}
          checked={checked}
          target={checkTarget}
        />
        {error && <FieldError className="whitespace-pre-line">{error}</FieldError>}
        <div className="flex gap-2">
          <Button type="submit" disabled={saveDisabled({ changed, extraChanged, problems, pending })}>
            {pending ? <Spinner /> : <Save />}
            Save
          </Button>
          {(changed || extraChanged) && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                onEdit(null)
                onReset?.()
              }}
            >
              <RotateCcw />
              Reset
            </Button>
          )}
        </div>
        <p className="text-muted-foreground text-xs">
          Docker networks <Code>{report.dockerNames.network}</Code> and{' '}
          <Code>{report.dockerNames.names}</Code>
        </p>
      </FieldGroup>
    </form>
  )
}

/** The edit, unless it is what was saved: then the form follows the saved settings again. */
const keepEdit =
  (saved: NetworkSettings, kind: NetworkKind) =>
  (edit: NetworkDraft | null): NetworkDraft | null =>
    edit && sameNetworkSettings(settingsOf(edit, kind), saved) ? null : edit

/**
 * The toast after a save, with the warnings of the settings saved; none for a pending change, as the form opens the
 * recreate dialog instead, which says the settings are saved (the warnings stay under their fields).
 */
function toastSaved(outcome: SaveOutcome, warnings: readonly string[]) {
  if (outcome === 'pending') return
  const t = savedText(outcome)
  toast.success(t.title, { description: toastLines([t.description ?? '', ...warnings]) })
}

/** The project network's settings and members, for the project settings page. */
export function ProjectNetworkSettings({ projectId }: { projectId: string }) {
  const qc = useQueryClient()
  const report = useQuery(trpc.projects.network.queryOptions({ id: projectId }))
  const [edit, setEdit] = useState<NetworkDraft | null>(null)
  const save = useMutation(
    trpc.projects.setNetwork.mutationOptions({
      onSuccess: (r) => {
        toastSaved(r.outcome, r.warnings)
        // at once, so the form, the halves and the state show what was saved rather than the old settings until the
        // live refetch comes (later, or not at all while the live connection is down)
        qc.setQueryData(
          trpc.projects.network.queryKey({ id: projectId }),
          (old) =>
            old && { ...old, settings: r.settings, halves: settingsHalves(r.settings), state: r.state },
        )
        setEdit(keepEdit(r.settings, 'project'))
      },
    }),
  )
  if (!report.data)
    return report.error ? (
      <LoadError error={report.error} retrying={report.isFetching} onRetry={() => void report.refetch()} />
    ) : (
      <Loading />
    )
  const r = report.data
  return (
    <div className="space-y-6">
      <Card>
        <CardContent>
          <SettingsForm
            kind="project"
            idPrefix="project-network"
            report={r}
            checkTarget={{ kind: 'project', id: projectId }}
            recreateTarget={{ kind: 'project', id: projectId }}
            edit={edit}
            onEdit={(draft) => {
              // why the last save was refused is about what was typed then
              if (save.isError) save.reset()
              setEdit(draft)
            }}
            pending={save.isPending}
            error={save.error ? errorMessage(save.error) : null}
            onSave={async (settings) => (await save.mutateAsync({ id: projectId, settings })).outcome}
          />
        </CardContent>
      </Card>
      <NetworkMembers report={r} />
    </div>
  )
}

type SharedNetwork = RouterOutputs['networks']['list'][number]

/** A shared network's description, address settings and members, for the Networks page's edit sheet. */
export function SharedNetworkSettings({ network }: { network: SharedNetwork }) {
  const qc = useQueryClient()
  const [description, setDescription] = useState<string | null>(null)
  const [edit, setEdit] = useState<NetworkDraft | null>(null)
  const update = useMutation(
    trpc.networks.update.mutationOptions({
      onSuccess: (r, vars) => {
        if (r.saved) toastSaved(r.saved.outcome, r.saved.warnings)
        else toast.success('Saved')
        // at once, as ProjectNetworkSettings does
        const saved = r.saved
        qc.setQueryData(trpc.networks.list.queryKey(), (list) =>
          list?.map((n) =>
            n.id !== vars.id
              ? n
              : {
                  ...n,
                  ...(vars.description !== undefined ? { description: vars.description } : {}),
                  ...(saved
                    ? {
                        settings: saved.settings,
                        halves: settingsHalves(saved.settings),
                        state: saved.state,
                        created: !!saved.state.docker.network?.ours,
                        unreadable: null,
                      }
                    : {}),
                },
          ),
        )
        // the edits that were saved, unless typed on since
        setDescription((d) => (d === vars.description ? null : d))
        if (saved) setEdit(keepEdit(saved.settings, 'shared'))
      },
    }),
  )
  // why the last save was refused is about what was typed then: any edit clears it, and Reset
  const clearError = () => {
    if (update.isError) update.reset()
  }
  const descriptionNow = description ?? network.description
  const descriptionChanged = descriptionNow !== network.description
  return (
    <div className="space-y-6">
      {network.unreadable && <p className="text-destructive text-sm">{network.unreadable}</p>}
      <SettingsForm
        kind="shared"
        idPrefix={`network-${network.slug}`}
        report={network}
        checkTarget={{ kind: 'shared', id: network.id }}
        recreateTarget={{ kind: 'shared', id: network.id }}
        edit={edit}
        onEdit={(draft) => {
          clearError()
          setEdit(draft)
        }}
        pending={update.isPending}
        error={update.error ? errorMessage(update.error) : null}
        extra={
          <Field>
            <FieldLabel htmlFor={`network-${network.slug}-description`}>Description</FieldLabel>
            <Input
              id={`network-${network.slug}-description`}
              value={descriptionNow}
              maxLength={300}
              onChange={(e) => {
                clearError()
                setDescription(e.target.value)
              }}
            />
          </Field>
        }
        extraChanged={descriptionChanged}
        onReset={() => setDescription(null)}
        onSave={async (settings, changed) =>
          (
            await update.mutateAsync({
              id: network.id,
              ...(descriptionChanged ? { description: descriptionNow } : {}),
              ...(changed ? { settings } : {}),
            })
          ).saved?.outcome
        }
      />
      <NetworkMembers report={network} />
    </div>
  )
}

/**
 * The services on the network, each linking to its Networking tab, with its status and its addresses on the network
 * and on the private names network; then the containers on it that are no member's: those Space station did not
 * create, which it never touches (a recreate is refused while one is there), and its own containers of services that
 * left the network, which a recreate reconnects like the members'.
 */
export function NetworkMembers({ report }: { report: Pick<Report, 'members' | 'others' | 'dockerNames'> }) {
  return (
    <section className="space-y-3">
      <div>
        <h3 className="font-medium text-sm">Members</h3>
        <p className="text-muted-foreground text-xs">
          The services on <span className="font-mono">{report.dockerNames.network}</span>, with their
          addresses there and on <span className="font-mono">{report.dockerNames.names}</span>, where their
          private names lead.
        </p>
      </div>
      {report.members.length === 0 ? (
        <p className="text-muted-foreground text-sm">No service uses this network.</p>
      ) : (
        <div className="overflow-hidden rounded-lg border">
          <Table aria-label="Members">
            <TableHeader>
              <TableRow>
                <TableHead>Service</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Address</TableHead>
                <TableHead>Private names</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {report.members.map((m) => {
                const mark = usageMark(m)
                return (
                  <TableRow key={m.serviceId}>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Link
                          to="/projects/$projectSlug"
                          params={{ projectSlug: m.projectSlug }}
                          search={{ service: m.serviceSlug, tab: 'networking' }}
                          className="font-mono text-xs hover:underline"
                        >
                          {m.label}
                        </Link>
                        {mark && <TonePill tone={mark.tone}>{mark.label}</TonePill>}
                      </div>
                    </TableCell>
                    <TableCell>
                      <ServiceStatusBadge status={m.status} />
                    </TableCell>
                    <TableCell className="font-mono text-xs">{m.ip ?? '–'}</TableCell>
                    <TableCell className="font-mono text-xs">{m.namesIp ?? '–'}</TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      )}
      {report.others.length > 0 && (
        <div className="text-sm">
          <div className="font-medium text-sm">Other containers on it</div>
          <p className="text-muted-foreground text-xs">
            Space station never touches a container it did not create, and does not recreate the networks
            while one is on them.
          </p>
          <ul aria-label="Other containers" className="mt-1 space-y-0.5">
            {report.others.map((o) => (
              <li key={o.id} className="text-xs">
                <span className="font-mono">{o.name}</span>
                {o.ip && <span className="font-mono text-muted-foreground"> {o.ip}</span>}
                <span className="text-muted-foreground"> · {o.why}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
