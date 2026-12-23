/**
 * The service sheet's controls, in its header above the tabs: stop or start, restart, and pull (or build) and
 * redeploy, as icon buttons. Start, stop and restart act on the active deployment; serviceActionState says which
 * apply, the same rule as the cards' menus. A never-deployed service has none of them.
 *
 * Each button's name is its accessible name and the first line of its tooltip. What Stop and the redeploy do beyond
 * their names is the tooltip's second line and the button's accessible description, from sr-only spans in the group:
 * for Stop and Start, also that services that depend on it, or that it depends on, go first, when there are any (a
 * dialog names them before it happens: useStartStop).
 * One that cannot run now says why instead (NO_DEPLOYMENT, redeployBlocked), as the card's menu does: it is dimmed and
 * does nothing, but keeps the focus and its tooltip, which a tap then opens too, as BlockedButton's. The tooltip hangs
 * on a span around the button, so the button's description stays its note alone.
 * While one of them runs, started here, from the drift banner or from the service card's menu (useRunningControl), its
 * button shows a spinner and all of them wait (`heldControl`), as the menu's do, with what runs as the last part of
 * their description and their tooltip. Stop and Start share one button, so the focus stays on it when one turns into
 * the other.
 */
import { useQuery } from '@tanstack/react-query'
import { Play, RefreshCw, RotateCcw, Square } from 'lucide-react'
import { type ReactNode, useId } from 'react'
import { useTapTooltip } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { heldControl, useRunningControl, useServiceActions, useStartStop } from '@/features/service-actions'
import type { ServiceDetail } from '@/features/service-settings'
import { CONTROL_RUNNING, NO_DEPLOYMENT, redeployBlocked, serviceActionState } from '@/lib/service-actions'
import { trpc } from '@/lib/trpc'

function ControlButton({
  label,
  note,
  blocked,
  held,
  onClick,
  describedBy,
  children,
}: {
  label: string
  /** What it does beyond its name, why it cannot run now, or what runs while it waits. */
  note: string | null
  /** It cannot run now (`note` says why). */
  blocked: boolean
  held: boolean
  onClick: () => void
  describedBy: string | undefined
  children: ReactNode
}) {
  const tip = useTapTooltip()
  return (
    <Tooltip {...tip.root}>
      <TooltipTrigger asChild>
        <span className="inline-flex" {...(blocked ? tip.trigger : {})}>
          <Button
            size="icon-sm"
            variant="outline"
            aria-label={label}
            {...heldControl(held || blocked, onClick)}
            aria-describedby={describedBy}
          >
            {children}
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs flex-col items-start gap-0.5">
        <p className="font-medium">{label}</p>
        {note && <p className="opacity-80">{note}</p>}
      </TooltipContent>
    </Tooltip>
  )
}

export function ServiceControls({
  service: s,
  onDeployment,
}: {
  service: ServiceDetail
  onDeployment: (id: string) => void
}) {
  const { redeploy, restart, start, stop } = useServiceActions(s.id, { onDeployment })
  const startStop = useStartStop(s, { start, stop })
  const running = useRunningControl(s.id)
  const held = running !== null
  const id = useId()
  // a held button says why: what runs, the last part of its description
  const describedBy = (...ids: (string | null)[]) =>
    [...ids, held && `${id}-running`].filter(Boolean).join(' ') || undefined
  const state = serviceActionState(s)
  // the project page's query, which the canvas already has: whether other services depend on this one
  const project = useQuery(trpc.projects.get.queryOptions({ slug: s.projectSlug }))
  if (s.isNew) return null
  // what Start and Stop do to other services, only when there are any (the dialog names them before it happens)
  const needed = !!project.data?.references.some((r) => r.to === s.id && r.dependsOn)
  const needs = (s.spec?.dependsOn.length ?? 0) > 0
  const stopsOthers = needed ? ' The services that depend on it stop first.' : ''
  const startsOthers = needs ? ' The services it depends on start first.' : ''
  const stopNote = !state.canControl
    ? NO_DEPLOYMENT
    : state.running
      ? `Stop keeps the service stopped, across reboots too, until you start it again.${stopsOthers}`
      : s.desiredState === 'stopped'
        ? `Stopped: the service stays stopped, across reboots too, until you start it.${startsOthers}`
        : `Start runs the active deployment's container again.${startsOthers}`
  const applied = s.spec?.source
  const rebuilds =
    applied?.type === 'github'
      ? applied.commit
        ? 'Build and redeploy builds the pinned commit again'
        : 'Build and redeploy builds the newest commit of the branch'
      : 'Pull and redeploy pulls the image again'
  // a redeploy someone asks for runs the service, a stopped one too
  const redeployWhy = redeployBlocked(s)
  const redeployNote =
    redeployWhy ??
    `${rebuilds} and deploys it${s.staged ? ' with the applied settings' : ''}${
      s.desiredState === 'stopped' ? ', which starts the service' : ''
    }.${s.staged ? ' The staged changes wait for Review & deploy.' : ''}`
  const runningNote = running ? CONTROL_RUNNING[running] : null
  return (
    <fieldset aria-label="Controls" className="m-0 flex min-w-0 flex-none items-center gap-1.5 border-0 p-0">
      <ControlButton
        label={state.running ? 'Stop' : 'Start'}
        note={runningNote ?? stopNote}
        blocked={!state.canControl}
        held={held}
        onClick={() => startStop.run(state.running ? 'stop' : 'start')}
        describedBy={describedBy(`${id}-stop`)}
      >
        {running === 'stop' || running === 'start' ? <Spinner /> : state.running ? <Square /> : <Play />}
      </ControlButton>
      <ControlButton
        label="Restart"
        note={runningNote ?? (state.canControl ? null : NO_DEPLOYMENT)}
        blocked={!state.canControl}
        held={held}
        onClick={() => restart.mutate({ id: s.id })}
        // the same reason as Stop's
        describedBy={describedBy(state.canControl ? null : `${id}-stop`)}
      >
        {running === 'restart' ? <Spinner /> : <RotateCcw />}
      </ControlButton>
      <ControlButton
        label={state.redeployLabel}
        note={runningNote ?? redeployNote}
        blocked={redeployWhy !== null}
        held={held}
        onClick={() => redeploy.mutate({ id: s.id })}
        describedBy={describedBy(`${id}-redeploy`)}
      >
        {running === 'redeploy' ? <Spinner /> : <RefreshCw />}
      </ControlButton>
      {/* the buttons' descriptions: the tooltips show them too, and what runs shows as a spinner */}
      {running && (
        <span id={`${id}-running`} className="sr-only">
          {CONTROL_RUNNING[running]}
        </span>
      )}
      <span id={`${id}-stop`} className="sr-only">
        {stopNote}
      </span>
      <span id={`${id}-redeploy`} className="sr-only">
        {redeployNote}
      </span>
      {startStop.dialog}
    </fieldset>
  )
}
