/**
 * A network's address settings and its members, for the project settings page (the project network) and the Networks
 * page's edit sheet (a shared network); the New network dialog uses the fields alone. The user types one block: the
 * form shows its two halves, the containers' (the network's own) and the private names' (its internal `_names` twin,
 * where services reach each other by name). Problems show under each field: the rules at once, overlaps with Docker's
 * networks, other networks and the LAN IP once the server has checked what is typed (networks.check).
 *
 * Settings take effect when Docker creates the networks. Once they exist, a change is saved but Docker keeps their
 * addresses: the state pill reads "Differs from Docker" and says what differs, and nothing changes in Docker until the
 * user recreates the networks ("Recreate network" next to the state: a confirm dialog lists the containers that are
 * reconnected in place, from networks.recreatePreview, and why it would be refused now; it applies the saved
 * settings, so it is off while the form has unsaved changes). The state also says which addresses Docker's networks
 * have, the ones it picked when no subnet is set included, and whether a recreate is running or did not finish.
 *
 * A save writes what the server answers into the query's cache at once (as the General form of the project settings
 * page does), so the form, the halves and the state follow it even while the live connection is down; the form is not
 * remounted, so the focus stays where it was, and only an edit that is what was saved is cleared.
 */
import type { NetworkKind, NetworkProblem, NetworkSettings } from '@space-station/shared'
import { sameNetworkSettings, settingsHalves } from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { RefreshCw, RotateCcw, Save } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Code, ConfirmDialog, LoadError, Loading } from '@/components/common'
import { ServiceStatusBadge, TonePill } from '@/components/status'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useDebounced } from '@/hooks/use-debounced'
import {
  canRecreate,
  dockerAddressesText,
  draftChanged,
  draftOf,
  draftProblems,
  fieldProblems,
  halvesText,
  hasErrors,
  type NetworkDraft,
  RECREATE_EFFECTS,
  RECREATING_TEXT,
  reconnectHeading,
  recreateContainerText,
  recreatedText,
  SAVE_FIRST_TEXT,
  saveDisabled,
  savedText,
  settingsOf,
  stateMark,
  stateText,
  UNFINISHED_TEXT,
} from '@/lib/network-settings'
import { toastLines } from '@/lib/toast-lines'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { usageMark } from '@/lib/usage'

type Report = RouterOutputs['projects']['network']

/** How long the fields must stay unchanged before the server checks them: each check lists Docker's networks. */
const CHECK_DEBOUNCE_MS = 300

/** Which network networks.check checks the settings for (its own addresses are no overlap). */
export type CheckTarget = { kind: 'project'; id: string } | { kind: 'shared'; id?: string; slug?: string }

/**
 * The server's check of the draft (networks.check), once the fields have stopped changing: with the settings it was
 * for, so a stale answer is never shown for what is typed now (draftProblems). The settings are debounced as text:
 * useDebounced sets its state to the value it was given, and a new object each render would never settle. `enabled`
 * false (a closed dialog) checks nothing.
 */
export function useNetworkCheck(target: CheckTarget, draft: NetworkDraft, enabled = true) {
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

/**
 * The address fields: the subnet with its halves, the gateway and, for a shared network, the IP range and Internal.
 * `problems` are draftProblems'.
 */
export function NetworkAddressFields({
  kind,
  idPrefix,
  draft,
  onChange,
  problems,
}: {
  kind: NetworkKind
  /** Prefixes the fields' ids, so two forms on a page never share one. */
  idPrefix: string
  draft: NetworkDraft
  onChange: (draft: NetworkDraft) => void
  problems: readonly NetworkProblem[]
}) {
  const set = (patch: Partial<NetworkDraft>) => onChange({ ...draft, ...patch })
  const subnetProblems = fieldProblems(problems, 'subnet')
  const gatewayProblems = fieldProblems(problems, 'gateway')
  const ipRangeProblems = fieldProblems(problems, 'ipRange')
  const subnetErrors = hasErrors(subnetProblems)
  const halves = subnetErrors ? null : settingsHalves(settingsOf(draft, kind))
  const showHalves = !!halves || !draft.subnet.trim()
  const id = (field: string) => `${idPrefix}-${field}`
  /** What a field's aria-describedby lists: only elements that are there. */
  const describedBy = (...ids: (string | false)[]) => ids.filter(Boolean).join(' ')
  return (
    <>
      <Field data-invalid={subnetErrors}>
        <FieldLabel htmlFor={id('subnet')}>Subnet</FieldLabel>
        <Input
          id={id('subnet')}
          className="max-w-xs font-mono"
          placeholder="Docker picks"
          spellCheck={false}
          autoComplete="off"
          value={draft.subnet}
          aria-invalid={subnetErrors}
          aria-describedby={describedBy(
            showHalves && id('halves'),
            subnetProblems.length > 0 && id('subnet-problems'),
            id('subnet-hint'),
          )}
          onChange={(e) => set({ subnet: e.target.value })}
        />
        {showHalves && (
          <p id={id('halves')} className="font-mono text-sm" data-testid="network-halves">
            {halvesText(halves)}
          </p>
        )}
        <Problems id={id('subnet-problems')} problems={subnetProblems} />
        <FieldDescription id={id('subnet-hint')}>
          One IPv4 block, from /8 to /26, split in two: the lower half is the network's, where containers get
          their addresses; the upper half is its private names network's, where services reach each other by
          name. Pick a private block that your LAN, your VPNs and Docker's own address pools don't use.
        </FieldDescription>
      </Field>
      <Field data-invalid={hasErrors(gatewayProblems)}>
        <FieldLabel htmlFor={id('gateway')}>Gateway</FieldLabel>
        <Input
          id={id('gateway')}
          className="max-w-xs font-mono"
          placeholder={halves ? 'the first address' : 'Docker picks'}
          spellCheck={false}
          autoComplete="off"
          value={draft.gateway}
          aria-invalid={hasErrors(gatewayProblems)}
          aria-describedby={describedBy(
            gatewayProblems.length > 0 && id('gateway-problems'),
            id('gateway-hint'),
          )}
          onChange={(e) => set({ gateway: e.target.value })}
        />
        <Problems id={id('gateway-problems')} problems={gatewayProblems} />
        <FieldDescription id={id('gateway-hint')}>
          {kind === 'project'
            ? "An address of the containers' half: the containers reach the outside through it. Empty: the first one."
            : draft.internal
              ? "An address of the containers' half. Docker gives it to the network, but on an internal network no container's traffic out goes through it. Empty: the first one."
              : "An address of the containers' half. Empty: the first one."}
        </FieldDescription>
      </Field>
      {kind === 'shared' && (
        <>
          <Field data-invalid={hasErrors(ipRangeProblems)}>
            <FieldLabel htmlFor={id('ip-range')}>IP range</FieldLabel>
            <Input
              id={id('ip-range')}
              className="max-w-xs font-mono"
              placeholder="the whole half"
              spellCheck={false}
              autoComplete="off"
              value={draft.ipRange}
              aria-invalid={hasErrors(ipRangeProblems)}
              aria-describedby={describedBy(
                ipRangeProblems.length > 0 && id('ip-range-problems'),
                id('ip-range-hint'),
              )}
              onChange={(e) => set({ ipRange: e.target.value })}
            />
            <Problems id={id('ip-range-problems')} problems={ipRangeProblems} />
            <FieldDescription id={id('ip-range-hint')}>
              A block inside the containers' half that Docker gives containers their addresses from, so the
              rest stays free for addresses you hand out yourself. Empty: all of it.
            </FieldDescription>
          </Field>
          <label className="flex items-start gap-2.5 text-sm" htmlFor={id('internal')}>
            <Checkbox
              id={id('internal')}
              className="mt-0.5"
              checked={draft.internal}
              aria-describedby={id('internal-hint')}
              onCheckedChange={(v) => set({ internal: v === true })}
            />
            <span>
              Internal
              <span id={id('internal-hint')} className="block text-muted-foreground text-xs">
                Docker gives this network no route out: traffic on it stays between the containers on it. It
                does not cut them off the internet: each container still goes out through its project's
                network.
              </span>
            </span>
          </label>
        </>
      )}
    </>
  )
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

/**
 * "Recreate network" and its confirm dialog, for networks that differ from their settings: what recreating them does
 * to each container on them, the containers it puts back from the server's preview (networks.recreatePreview, fetched
 * afresh each time the dialog opens, and again on the live updates of the services' deploys and states) and why it
 * would be refused now, which keeps the confirm button off. The button shows while `show`, and is off while the form
 * has unsaved changes (`saveFirst`): a recreate applies the saved settings, never what is typed.
 *
 * The dialog stays mounted when the button goes, which it does once the networks are in sync: after a recreate the
 * new state is fetched before the dialog closes, so the button is gone by then and the focus goes to `focusFallback`
 * (the state) rather than to <body>.
 */
function RecreateNetwork({
  target,
  dockerNames,
  show,
  saveFirst,
  hintId,
  focusFallback,
}: {
  target: RecreateTarget
  dockerNames: { network: string; names: string }
  show: boolean
  saveFirst: boolean
  hintId: string
  focusFallback: () => HTMLElement | null
}) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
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
        ])
        setOpen(false)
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
  const halves = data?.halves
  // those it takes off and puts back; one Space station did not create blocks it, and the refusals name it
  const reconnect = data?.containers.filter((c) => c.ours) ?? []
  return (
    <>
      {show && (
        <div className="space-y-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saveFirst}
            aria-describedby={saveFirst ? hintId : undefined}
            onClick={() => {
              recreate.reset()
              setOpen(true)
            }}
          >
            <RefreshCw />
            Recreate network
          </Button>
          {saveFirst && (
            <p id={hintId} className="text-muted-foreground text-xs">
              {SAVE_FIRST_TEXT}
            </p>
          )}
        </div>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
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
        // nothing is deleted or restarted: the effects below say what it does to the containers
        destructive={false}
        pending={recreate.isPending}
        confirmDisabled={!data || data.refusals.length > 0}
        onConfirm={() => recreate.mutate(target)}
        focusFallback={focusFallback}
      >
        {preview.error ? (
          <p className="whitespace-pre-line text-destructive text-sm">{errorMessage(preview.error)}</p>
        ) : !data ? (
          <Loading className="py-4" />
        ) : (
          <div className="space-y-3 text-sm">
            <div>
              <div className="font-medium">{reconnectHeading(reconnect.length)}</div>
              {reconnect.length > 0 && (
                <ul aria-label="Containers to reconnect" className="mt-1 space-y-0.5">
                  {reconnect.map((c) => (
                    <li key={c.id} className="text-xs">
                      <span className="font-mono">{c.name}</span>
                      <span className="text-muted-foreground"> · {recreateContainerText(c)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground text-xs">
              {RECREATE_EFFECTS.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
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
 * only when it is what was saved. `onSave` sends the cleaned settings; `extra` goes above the address fields (the
 * shared network's description), and `extraChanged` says it changed.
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
  onSave: (settings: NetworkSettings, changed: boolean) => void
  extra?: ReactNode
  extraChanged?: boolean
  onReset?: () => void
}) {
  const draft = edit ?? draftOf(report.settings)
  const checked = useNetworkCheck(checkTarget, draft)
  const problems = draftProblems(draft, kind, checked)
  const changed = draftChanged(draft, report.settings, kind)
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        onSave(settingsOf(draft, kind), changed)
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
          saveFirst={changed}
          hintId={`${idPrefix}-recreate-hint`}
          focusFallback={() => document.getElementById(`${idPrefix}-state`)}
        />
        {extra}
        <NetworkAddressFields
          kind={kind}
          idPrefix={idPrefix}
          draft={draft}
          onChange={onEdit}
          problems={problems}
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

/** The toast after a save, with the warnings of the settings saved. */
function toastSaved(outcome: Parameters<typeof savedText>[0], warnings: readonly string[]) {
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
            onEdit={setEdit}
            pending={save.isPending}
            error={save.error ? errorMessage(save.error) : null}
            onSave={(settings) => save.mutate({ id: projectId, settings })}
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
        onEdit={setEdit}
        pending={update.isPending}
        error={update.error ? errorMessage(update.error) : null}
        extra={
          <Field>
            <FieldLabel htmlFor={`network-${network.slug}-description`}>Description</FieldLabel>
            <Input
              id={`network-${network.slug}-description`}
              value={descriptionNow}
              maxLength={300}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>
        }
        extraChanged={descriptionChanged}
        onReset={() => setDescription(null)}
        onSave={(settings, changed) =>
          update.mutate({
            id: network.id,
            ...(descriptionChanged ? { description: descriptionNow } : {}),
            ...(changed ? { settings } : {}),
          })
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
