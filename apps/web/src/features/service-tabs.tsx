/**
 * What the service sheet's settings tabs hold (lib/service-tabs.ts lists the tabs): General (name and icon, source
 * with its updates, Depends on, Duplicate…, Danger zone; the controls are in the sheet's header, features/service-controls.tsx), Networking (exposed ports, port mappings, HTTP addresses, networks), Environment
 * (variables), Volumes and Advanced (deploy, resources, low-level options). The sections themselves are in
 * service-settings.tsx; each tab starts with the staged-deletion lock and the risky settings that belong on it.
 */
import { stableStringify } from '@space-station/shared'
import { useQuery } from '@tanstack/react-query'
import { Trash2, TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import type { OnDuplicated } from '@/features/service-actions'
import {
  AdvancedSection,
  DangerZone,
  DependenciesSection,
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
import { hasUpdates, ServiceUpdates } from '@/features/service-updates'
import { VariablesEditor } from '@/features/variables'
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
        // one line: the sheet's banner above has the deletion and its Review button
        <Alert variant="destructive" className="py-2">
          <Trash2 />
          <AlertTitle>Settings are locked while the deletion is staged</AlertTitle>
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
  onDuplicated: OnDuplicated
}) {
  const eff = service.effective
  return (
    <div className="space-y-5">
      <TabAlerts service={service} tab="general" />
      {/* the name and icon are not part of the settings: they change at once, also while a deletion is staged */}
      <GeneralSection service={service} />
      {eff && !locked(service) && (
        <SourceSection
          key={`src-${stableStringify(eff.source)}`}
          service={service}
          initial={eff.source}
          updates={hasUpdates(service) && <ServiceUpdates service={service} onDeployment={onDeployment} />}
        />
      )}
      {eff && !locked(service) && (
        <DependenciesSection
          key={`deps-${stableStringify(eff.dependsOn)}`}
          service={service}
          initial={eff.dependsOn}
        />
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
