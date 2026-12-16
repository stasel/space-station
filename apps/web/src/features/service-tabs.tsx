/**
 * What the service sheet's settings tabs hold (lib/service-tabs.ts lists the tabs): General (the controls, name and
 * icon, source, Duplicate…, Danger zone), Networking (exposed ports, port mappings, HTTP addresses, networks), Environment
 * (variables), Volumes and Advanced (deploy, resources, low-level options). The sections themselves are in
 * service-settings.tsx; each tab starts with the staged-deletion lock and the risky settings that belong on it.
 */
import { stableStringify } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { Play, RefreshCw, RotateCcw, Square, Trash2, TriangleAlert } from 'lucide-react'
import { useId } from 'react'
import { InfoTip } from '@/components/common'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { heldControl, useRunningControl, useServiceActions } from '@/features/service-actions'
import {
  AdvancedSection,
  DangerZone,
  DeploySection,
  DuplicateSection,
  GeneralSection,
  MountsSection,
  NetworkingSection,
  PortsSections,
  ResourcesSection,
  type ServiceDetail,
  SourceSection,
} from '@/features/service-settings'
import { VariablesEditor } from '@/features/variables'
import { timeAgo } from '@/lib/format'
import { CONTROL_RUNNING, serviceActionState } from '@/lib/service-actions'
import { type ServiceTab, warningTab } from '@/lib/service-tabs'
import { trpc } from '@/lib/trpc'

/** Settings of a service staged for deletion cannot change: its tabs say so and hide their sections. */
const locked = (s: ServiceDetail) => s.pendingDelete > 0

/** The staged-deletion lock and the risky settings (`specWarnings`) that belong on this tab. */
function TabAlerts({ service, tab }: { service: ServiceDetail; tab: ServiceTab }) {
  const warnings = service.warnings.filter((w) => warningTab(w.path) === tab)
  return (
    <>
      {locked(service) && (
        <Alert variant="destructive">
          <Trash2 />
          <AlertTitle>Staged for deletion</AlertTitle>
          <AlertDescription>
            Settings cannot change until the deletion is deployed or discarded.
          </AlertDescription>
        </Alert>
      )}
      {warnings.length > 0 && (
        <Alert variant="warning">
          <TriangleAlert />
          <AlertTitle>Risky settings</AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-4">
              {warnings.map((w) => (
                <li key={w.message}>{w.message}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
    </>
  )
}

/**
 * Stop or start, restart, and pull (or build) and redeploy. Start, stop and restart act on the active deployment;
 * serviceActionState says which apply, the same rule as the cards' menus. A never-deployed service has none of them.
 * What Stop and the redeploy do beyond their names is behind one info button beside the heading (a tap opens it too),
 * and is each button's accessible description, from sr-only spans in the section. A tooltip on the buttons
 * themselves would not do: a tap on a button acts, and a disabled one shows no tooltip. While one of them runs,
 * started here, from the drift banner or from the service card's menu (useRunningControl), its button shows a spinner
 * and all of them wait (`heldControl`), as the menu's do, with what runs as the last part of their description. Stop
 * and Start share one button, so the focus stays on it when one turns into the other.
 */
function ServiceControls({
  service: s,
  onDeployment,
}: {
  service: ServiceDetail
  onDeployment: (id: string) => void
}) {
  const { redeploy, restart, start, stop } = useServiceActions(s.id, { onDeployment })
  const running = useRunningControl(s.id)
  const held = running !== null
  const id = useId()
  // a held button says why: what runs, the last part of its description
  const describedBy = (...ids: (string | null)[]) =>
    [...ids, held && `${id}-running`].filter(Boolean).join(' ') || undefined
  const state = serviceActionState(s)
  if (s.isNew) return null
  const active = s.activeDeployment
  const stopNote = !state.canControl
    ? null
    : state.running
      ? 'Stop keeps the service stopped, across reboots too, until you start it again.'
      : s.desiredState === 'stopped'
        ? 'Stopped: the service stays stopped, across reboots too, until you start it.'
        : "Start runs the active deployment's container again."
  const applied = s.spec?.source
  const rebuilds =
    applied?.type === 'github'
      ? applied.commit
        ? 'Build and redeploy builds the pinned commit again'
        : 'Build and redeploy builds the newest commit of the branch'
      : 'Pull and redeploy pulls the image again'
  // a redeploy someone asks for runs the service, a stopped one too
  const redeployNote = `${rebuilds} and deploys it${s.staged ? ' with the applied settings' : ''}${
    s.desiredState === 'stopped' ? ', which starts the service' : ''
  }.${s.staged ? ' The staged changes wait for Review & deploy.' : ''}`
  return (
    <section className="rounded-xl border bg-card/40" aria-labelledby={`${id}-title`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1">
            <h3 id={`${id}-title`} className="font-medium">
              Controls
            </h3>
            <InfoTip label="About Controls" text={[stopNote, redeployNote].filter(Boolean).join(' ')} />
          </div>
          <p className="text-muted-foreground text-sm">
            {active
              ? `Deployment #${active.seq}${s.deployedAt ? `, deployed ${timeAgo(s.deployedAt)}` : ''}`
              : 'No deployment is active.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {state.running ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!state.canControl}
              {...heldControl(held, () => stop.mutate({ id: s.id }))}
              aria-describedby={describedBy(`${id}-stop`)}
            >
              {running === 'stop' ? <Spinner /> : <Square />}
              Stop
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={!state.canControl}
              {...heldControl(held, () => start.mutate({ id: s.id }))}
              aria-describedby={describedBy(stopNote && `${id}-stop`)}
            >
              {running === 'start' ? <Spinner /> : <Play />}
              Start
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={!state.canControl}
            {...heldControl(held, () => restart.mutate({ id: s.id }))}
            aria-describedby={describedBy()}
          >
            {running === 'restart' ? <Spinner /> : <RotateCcw />}
            Restart
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!state.canRedeploy}
            {...heldControl(held, () => redeploy.mutate({ id: s.id }))}
            aria-describedby={describedBy(`${id}-redeploy`)}
          >
            {running === 'redeploy' ? <Spinner /> : <RefreshCw />}
            {state.redeployLabel}
          </Button>
        </div>
      </div>
      {/* the buttons' descriptions: the notes are behind the info button, and what runs shows as a spinner */}
      {running && (
        <span id={`${id}-running`} className="sr-only">
          {CONTROL_RUNNING[running]}
        </span>
      )}
      {stopNote && (
        <span id={`${id}-stop`} className="sr-only">
          {stopNote}
        </span>
      )}
      <span id={`${id}-redeploy`} className="sr-only">
        {redeployNote}
      </span>
    </section>
  )
}

export function GeneralTab({
  service,
  onDeployment,
  onDeleted,
  unstagedEdits,
  onDuplicated,
}: {
  service: ServiceDetail
  onDeployment: (id: string) => void
  onDeleted: () => void
  /** The sheet holds edits not staged yet (a duplicate leaves them out). */
  unstagedEdits: boolean
  /** A copy of the service is staged: its slug. */
  onDuplicated: (slug: string) => void
}) {
  const eff = service.effective
  return (
    <div className="space-y-5">
      <TabAlerts service={service} tab="general" />
      <ServiceControls service={service} onDeployment={onDeployment} />
      {/* the name and icon are not part of the settings: they change at once, also while a deletion is staged */}
      <GeneralSection service={service} />
      {eff && !locked(service) && (
        <SourceSection key={`src-${stableStringify(eff.source)}`} service={service} initial={eff.source} />
      )}
      <DuplicateSection service={service} unstagedEdits={unstagedEdits} onDuplicated={onDuplicated} />
      <DangerZone service={service} onDeleted={onDeleted} />
    </div>
  )
}

export function NetworkingTab({ service }: { service: ServiceDetail }) {
  const domains = useQuery(trpc.domains.list.queryOptions())
  const settings = useQuery(trpc.settings.get.queryOptions())
  const eff = service.effective
  return (
    <div className="space-y-5">
      <TabAlerts service={service} tab="networking" />
      {eff && !locked(service) && (
        <>
          {/* the port mappings and the HTTP addresses start again on their own when their settings change */}
          <PortsSections
            service={service}
            mappings={eff.ports}
            routes={eff.routes}
            domains={domains.data?.map((d) => ({ id: d.id, name: d.name, scheme: d.scheme }))}
            serverLanIp={settings.data?.serverLanIp ?? ''}
            hostMode={eff.networking.mode === 'host'}
          />
          <NetworkingSection
            key={`net-${stableStringify(eff.networking)}`}
            service={service}
            initial={eff.networking}
          />
        </>
      )}
    </div>
  )
}

export function EnvironmentTab({ service }: { service: ServiceDetail }) {
  return (
    <div className="space-y-5">
      <TabAlerts service={service} tab="environment" />
      <VariablesEditor
        target={{ kind: 'service', serviceId: service.id }}
        service={{ projectId: service.projectId, slug: service.slug }}
        buildArgs={service.sourceType === 'github'}
        disabled={locked(service) ? 'This service is staged for deletion.' : undefined}
      />
    </div>
  )
}

export function VolumesTab({ service }: { service: ServiceDetail }) {
  const eff = service.effective
  return (
    <div className="space-y-5">
      <TabAlerts service={service} tab="volumes" />
      {eff && !locked(service) && (
        <MountsSection key={`mnt-${stableStringify(eff.mounts)}`} service={service} initial={eff.mounts} />
      )}
    </div>
  )
}

export function AdvancedTab({ service }: { service: ServiceDetail }) {
  const eff = service.effective
  return (
    <div className="space-y-5">
      <TabAlerts service={service} tab="advanced" />
      {eff && !locked(service) && (
        <>
          <DeploySection key={`dep-${stableStringify(eff.deploy)}`} service={service} initial={eff.deploy} />
          <ResourcesSection
            key={`res-${stableStringify(eff.resources)}`}
            service={service}
            initial={eff.resources}
          />
          <AdvancedSection
            key={`adv-${stableStringify(eff.advanced)}`}
            service={service}
            initial={eff.advanced}
          />
        </>
      )}
    </div>
  )
}
