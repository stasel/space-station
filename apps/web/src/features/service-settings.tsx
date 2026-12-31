/**
 * The settings sections of the service sheet. Each edits one part of the service's spec and stages it on its own
 * ("Stage changes"); the General section saves the name and icon at once. features/service-tabs.tsx puts them on the
 * sheet's tabs.
 */
import {
  type Advanced,
  capabilityWarnings,
  type DeploySettings,
  deepEqual,
  defaultHttpCheckPort,
  deployIssues,
  type GithubSource,
  type Gpus,
  GROUP_RE,
  type Healthcheck,
  hasReferences,
  likeliestHttpPort,
  MAX_PORTS,
  MAX_ROUTES,
  type Mount,
  type Networking,
  type Resources,
  resourceIssues,
  restartPolicies,
  type ServiceSpec,
  type Source,
  sameSpec,
  shortSha,
  stableStringify,
} from '@space-station/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Link, useLocation } from '@tanstack/react-router'
import { Check, CopyPlus, ExternalLink, Pencil, Trash2 } from 'lucide-react'
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Code, CopyButton, InfoTip, LabelInfo } from '@/components/common'
import { NumberInput } from '@/components/number-input'
import { sectionTitleId } from '@/components/page'
import { TonePill } from '@/components/status'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldSet,
  FieldTitle,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { CapabilityPicker } from '@/features/capability-picker'
import { DependsOnPicker } from '@/features/depends-on-picker'
import { ExposedPorts, useScannedPorts } from '@/features/exposed-ports'
import { GithubSourceFields, githubSourceValid } from '@/features/github-source'
import { GpuField } from '@/features/gpu-field'
import { type DomainOption, HttpAddresses, type HttpAddressesHandle } from '@/features/http-addresses'
import { IconPicker } from '@/features/icon-picker'
import { LimitField } from '@/features/limit-field'
import { MountsEditor, mountsValid } from '@/features/mounts-editor'
import { PortForwarding, type PortForwardingHandle } from '@/features/port-forwarding'
import { ResolvedLine, useResolvedTexts } from '@/features/reference-text'
import {
  DeleteServiceDialog,
  DuplicateServiceDialog,
  type OnDuplicated,
  useServiceActions,
} from '@/features/service-actions'
import { UlimitsEditor, ulimitsValid } from '@/features/ulimits-editor'
import { useReportUnstaged } from '@/features/unstaged-edits'
import { ReferenceInput, useServiceFieldReferences } from '@/features/variable-suggest'
import { useForgetOnEdit } from '@/hooks/use-forget-on-edit'
import { neededBy } from '@/lib/dependencies'
import { exposedPortsEmpty, exposedPortsOrigin, knownPorts, scanMatchesImage } from '@/lib/exposed-ports'
import { dateTime, listText } from '@/lib/format'
import {
  cpuLimitProblem,
  cpuScale,
  FALLBACK_HOST,
  formatCpus,
  formatMemory,
  hostMemoryMb,
  memoryAboveHost,
  memoryBelowMinimum,
  memoryScale,
  startingValue,
} from '@/lib/limits'
import {
  type DraftMapping,
  type DraftRoute,
  draftPorts,
  hostModeProblems,
  mappingsValid,
  newMapping,
  routesValid,
  stagedMappings,
  stagedRoutes,
} from '@/lib/port-drafts'
import { RESOURCES_SECTION_ID } from '@/lib/resources'
import {
  commandText,
  devicesText,
  editedCommand,
  lines,
  readCommand,
  readDevices,
  readRecord,
  readTmpfs,
  recordText,
  tmpfsText,
} from '@/lib/settings-text'
import { toastError } from '@/lib/toast-error'
import { errorMessage, queryClient, type RouterOutputs, trpc, UNBATCHED } from '@/lib/trpc'
import { cn } from '@/lib/utils'

export type ServiceDetail = RouterOutputs['services']['get']
type SectionName =
  | 'source'
  | 'deploy'
  | 'resources'
  | 'ports'
  | 'routes'
  | 'mounts'
  | 'networking'
  | 'advanced'
  | 'dependsOn'

/**
 * For a save's onSuccess to return: the save then stays pending until the sheet has the settings it stored, when the
 * section starts again from them. SectionCard takes no edits meanwhile, as they would be lost then. It resolves when
 * the refetch fails too.
 */
const refetchService = (id: string) =>
  queryClient.invalidateQueries({ queryKey: trpc.services.get.queryKey({ id }) })

/**
 * Stages one section. `edits` is what the user edits in it: a rejected stage's error stays only until it changes,
 * which also covers Reset. An edit on its way does not hold the sheet open (SectionCard), so once the section is gone,
 * its refusal is said in a toast.
 */
function useStage(edits: unknown) {
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const stage = useMutation(
    trpc.services.update.mutationOptions({
      onSuccess: (_result, { id }) => {
        // the staged bar at the bottom of the project shows where to review and deploy it
        toast.success('Change staged')
        return refetchService(id)
      },
      onError: (e) => {
        if (!mounted.current) toastError(e)
      },
    }),
  )
  useForgetOnEdit(stage.reset, edits, stage.isPending)
  return stage
}

/** The settings a service shows (its variables have their own tab and endpoint). */
type SpecView = Omit<ServiceSpec, 'variables'>

/**
 * Port mappings, HTTP addresses, mounts, shared networks, ulimits and the added and dropped capabilities compare as
 * sets (see sameSpec): reordering alone stages nothing.
 */
const sameView = (a: SpecView, b: SpecView) => sameSpec({ ...a, variables: {} }, { ...b, variables: {} })

function isStaged(s: ServiceDetail, section: SectionName): boolean {
  return !!s.spec && !!s.draft && !sameView(s.spec, { ...s.spec, [section]: s.draft[section] })
}

/**
 * Whether a section's edits differ from the staged (or applied) settings. Like isStaged, an edit that only reorders
 * port mappings, HTTP addresses, mounts, shared networks, ulimits or capabilities is none: staging it would store no
 * draft, and the section would stay unsaved.
 */
function differs(s: ServiceDetail, edit: Partial<SpecView>): boolean {
  return !s.effective || !sameView(s.effective, { ...s.effective, ...edit })
}

function SectionCard({
  id,
  title,
  description,
  info,
  staged,
  dirty,
  valid = true,
  invalidText = 'Fix the highlighted fields',
  pending,
  saved,
  error,
  onSave,
  onReset,
  children,
  saveLabel = 'Stage changes',
  actions,
  extra,
}: {
  /**
   * For links to the section from another one, or from another page (`#id`). Its heading can then take the focus
   * (tabIndex -1, no ring), as a link to it moves the focus there.
   */
  id?: string
  title: string
  /** A line under the title, only for what the section cannot do without (UI text rules, docs/development.md). */
  description?: ReactNode
  /** An explanation behind an info button beside the title. Code goes in backticks (InfoTip). */
  info?: string
  staged?: boolean
  dirty?: boolean
  valid?: boolean
  /** What the footer says while the edits cannot be staged. */
  invalidText?: string
  /** The edits are on their way, or stored and being fetched: the settings take no others until that is done. */
  pending?: boolean
  /** The server has stored these edits. They only still count as `dirty` when fetching the settings failed. */
  saved?: boolean
  error?: string | null
  onSave?: () => void
  onReset?: () => void
  children: ReactNode
  saveLabel?: string
  /** Buttons at the right of the title. */
  actions?: ReactNode
  /** A part of its own under the settings, which their edits leave alone (the Source section's updates). */
  extra?: ReactNode
}) {
  const unsaved = !!dirty && !saved
  // the sheet marks the tab of a section with edits not staged yet, and asks before it throws them away: not for those
  // the server is getting now
  useReportUnstaged(title, unsaved && !pending)
  return (
    <section id={id} className={cn('rounded-xl border bg-card/40', unsaved && 'border-primary/40')}>
      <header className="px-5 pt-4">
        <div className="flex items-center gap-2">
          <h3
            id={id && sectionTitleId(id)}
            tabIndex={id ? -1 : undefined}
            className="font-medium outline-none"
          >
            {title}
          </h3>
          {/* beside the heading, not in it: its name would join the heading's */}
          {info && <InfoTip label={`About ${title}`} text={info} />}
          {staged && <TonePill tone="staged">Staged</TonePill>}
          {actions && <div className="ml-auto flex items-center gap-2">{actions}</div>}
        </div>
        {description && <p className="mt-0.5 text-muted-foreground text-sm">{description}</p>}
      </header>
      <div className="px-5 py-4" inert={pending}>
        {children}
      </div>
      {extra && <div className="border-t px-5 py-4">{extra}</div>}
      {/* only while there is something to stage: an unchanged section must not offer to send itself again */}
      {unsaved && onSave && (
        <footer className="flex flex-wrap items-center justify-end gap-2 rounded-b-xl border-t bg-muted/20 px-5 py-2.5">
          {error ? (
            <span className="mr-auto whitespace-pre-line text-destructive text-xs">{error}</span>
          ) : (
            <span className="mr-auto text-muted-foreground text-xs">
              {valid ? 'Not staged yet' : invalidText}
            </span>
          )}
          <Button size="sm" variant="ghost" disabled={pending} onClick={onReset}>
            Reset
          </Button>
          <Button size="sm" disabled={!valid || pending} onClick={onSave}>
            {pending && <Spinner />}
            {saveLabel}
          </Button>
        </footer>
      )}
    </section>
  )
}

export function GeneralSection({ service }: { service: ServiceDetail }) {
  const stored = { name: service.name, icon: service.icon, iconColor: service.iconColor }
  const [d, setD] = useDraft(stored)
  const { icon, iconColor } = d
  const name = d.name.trim()
  const rename = useMutation(
    trpc.services.rename.mutationOptions({
      onSuccess: (_result, { id }) => {
        toast.success('Saved')
        return refetchService(id)
      },
      onError: (e) => toastError(e),
    }),
  )
  useForgetOnEdit(rename.reset, d)
  // name, icon and colour save together, as one rename (cosmetic: not staged)
  const dirty = name !== service.name || icon !== service.icon || iconColor !== service.iconColor
  return (
    <SectionCard
      title="General"
      dirty={dirty}
      valid={name.length > 0}
      invalidText="Enter a name first"
      pending={rename.isPending}
      saved={rename.isSuccess}
      saveLabel="Save"
      onSave={() => rename.mutate({ id: service.id, name, icon, iconColor })}
      onReset={() => setD(stored)}
    >
      <div className="flex flex-wrap items-end gap-3">
        <IconPicker
          icon={icon}
          color={iconColor}
          seed={service.slug}
          onIconChange={(icon) => setD({ ...d, icon })}
          onColorChange={(iconColor) => setD({ ...d, iconColor })}
        />
        <Field className="w-64">
          <FieldLabel htmlFor="svc-name">Name</FieldLabel>
          <Input
            id="svc-name"
            value={d.name}
            maxLength={64}
            onChange={(e) => setD({ ...d, name: e.target.value })}
          />
        </Field>
      </div>
      <dl className="mt-4 grid gap-2 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-muted-foreground text-xs">Slug</dt>
          <dd className="font-mono">{service.slug}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground text-xs">Created</dt>
          <dd>{dateTime(service.createdAt)}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="flex items-center gap-1 text-muted-foreground text-xs">
            Private DNS
            <InfoTip
              label="About Private DNS"
              text="Other services in this project, and on its shared networks, reach this one by these names."
            />
          </dt>
          <dd className="flex flex-wrap items-center gap-1.5 font-mono text-[13px]">
            <Code>{service.slug}</Code>
            <Code>{service.privateDomain}</Code>
            <CopyButton value={service.privateDomain} />
          </dd>
        </div>
      </dl>
    </SectionCard>
  )
}

/**
 * Depends on: the services of the project this one needs (`dependsOn`, engine/dependencies.ts on the server).
 * Starting it starts them first, stopping one of them stops it first, and an apply deploys them first. Staged like the
 * other settings, though nothing of the container changes. Under the picker: the services that need this one. The
 * project's services and who depends on whom come from the project page's query (the canvas's arrows).
 */
export function DependenciesSection({ service, initial }: { service: ServiceDetail; initial: string[] }) {
  const [deps, setDeps] = useState<string[]>(initial)
  const project = useQuery(trpc.projects.get.queryOptions({ slug: service.projectSlug }))
  const stage = useStage(deps)
  const dirty = differs(service, { dependsOn: deps })
  const services = project.data?.services ?? []
  const links = project.data?.references ?? []
  const self = { id: service.id, slug: service.slug, name: service.name }
  const needing = neededBy(self, services, links)
  return (
    <SectionCard
      title="Depends on"
      info="Starting this service starts the services it depends on first, each once the one before passes its health check. Stopping one of them stops this service first, and deploys wait for them. Restart acts on this service only."
      staged={isStaged(service, 'dependsOn')}
      dirty={dirty}
      pending={stage.isPending}
      saved={stage.isSuccess}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'dependsOn', value: deps } })}
      onReset={() => setDeps(initial)}
    >
      <DependsOnPicker
        self={self}
        services={services}
        links={links}
        value={deps}
        onChange={setDeps}
        disabled={!project.data}
      />
      {needing.length > 0 && (
        <p className="mt-3 text-muted-foreground text-sm">Needed by {listText(needing)}</p>
      )}
    </SectionCard>
  )
}

/**
 * The image, or the GitHub repository, branch and build settings. A GitHub source shows as a summary until "Change
 * source": its editor looks up the repository, branches and commits on GitHub, which opening the General tab must
 * not do. An image is a plain field with nothing to look up, so it is edited in place. `updates` goes under them
 * (features/service-updates.tsx): what the deployed source has that is newer.
 */
export function SourceSection({
  service,
  initial,
  updates,
}: {
  service: ServiceDetail
  initial: Source
  updates?: ReactNode
}) {
  const [source, setSource] = useState<Source>(initial)
  // staging remounts the section (its key is the source): it opens as a summary of the staged source again
  const [editing, setEditing] = useState(initial.type === 'image')
  /** "Pin a commit" is on but no commit is chosen yet. */
  const [pinPending, setPinPending] = useState(false)
  const stage = useStage(source)
  const dirty = !deepEqual(source, initial)
  // the image name may have references: completed as typed, and what they resolve to said under it
  const imageText = source.type === 'image' ? source.image : ''
  const refs = useServiceFieldReferences(service, [imageText])
  const [imageView] = useResolvedTexts(refs.target, [imageText])
  const valid =
    source.type === 'image' ? source.image.trim().length > 0 : githubSourceValid(source) && !pinPending
  return (
    <SectionCard
      title="Source"
      extra={updates}
      staged={isStaged(service, 'source')}
      dirty={dirty}
      valid={valid}
      invalidText={source.type === 'image' ? 'Enter an image first' : undefined}
      pending={stage.isPending}
      saved={stage.isSuccess}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'source', value: source } })}
      onReset={() => setSource(initial)}
      actions={
        // one button that turns into Cancel and back, so the keyboard's focus stays on it
        initial.type === 'github' && (
          <Button
            size="sm"
            variant={editing ? 'ghost' : 'outline'}
            disabled={stage.isPending}
            onClick={() => {
              if (editing) setSource(initial)
              setEditing(!editing)
            }}
          >
            {!editing && <Pencil />}
            {editing ? 'Cancel' : 'Change source'}
          </Button>
        )
      }
    >
      {source.type === 'image' ? (
        // the label beside the field, in line with the field's text; what it resolves to goes under the field
        <div className="flex items-start gap-3">
          <FieldLabel htmlFor="src-image" className="h-8 shrink-0 items-center">
            Image
          </FieldLabel>
          <div className="min-w-0 flex-1 space-y-2">
            <ReferenceInput
              id="src-image"
              references={refs.sources}
              value={source.image}
              onValueChange={(image) => setSource({ type: 'image', image: image.trim() })}
              inputProps={{
                className: 'font-mono',
                placeholder: 'postgres:17 or ghcr.io/owner/app:1.2',
                'aria-describedby': hasReferences(imageText) ? 'src-image-resolved' : undefined,
              }}
            />
            {imageView && <ResolvedLine id="src-image-resolved" text={imageText} view={imageView} />}
          </div>
        </div>
      ) : editing ? (
        <GithubSourceFields
          value={source}
          onChange={setSource}
          onPinPendingChange={setPinPending}
          idPrefix="src-gh"
        />
      ) : (
        <GithubSourceSummary source={source} />
      )}
    </SectionCard>
  )
}

/** A GitHub source as it is stored, without asking GitHub anything. */
function GithubSourceSummary({ source }: { source: GithubSource }) {
  const item = (label: string, value: ReactNode, empty: string) => (
    <div>
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className={cn('break-all font-mono text-[13px]', !value && 'font-sans text-muted-foreground')}>
        {value || empty}
      </dd>
    </div>
  )
  return (
    <dl className="grid gap-3 text-sm sm:grid-cols-2">
      {item(
        'Repository',
        <a
          href={`https://github.com/${source.repo}`}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 hover:underline"
        >
          {source.repo}
          <ExternalLink className="size-3 text-muted-foreground" />
        </a>,
        '',
      )}
      {item('Branch', source.branch, '')}
      {item('Commit', source.commit && `${shortSha(source.commit)} (pinned)`, 'The newest of the branch')}
      {item('Root directory', source.rootDir, 'The repository root')}
      {item('Dockerfile', source.dockerfile, 'Dockerfile')}
      {item('Build target', source.target, 'The last stage')}
    </dl>
  )
}

/**
 * A section's edits that start again from `initial` whenever it changes (staged, discarded or deployed, here or in
 * another tab), as a section keyed by its settings would. For sections that share a parent: the exposed ports add
 * lines to both the port mappings and the HTTP addresses.
 */
function useDraft<T>(initial: T): [T, (next: T) => void] {
  const key = stableStringify(initial)
  const [draft, setDraft] = useState({ key, value: initial })
  const set = (value: T) => setDraft({ key, value })
  if (draft.key !== key) {
    setDraft({ key, value: initial })
    return [initial, set]
  }
  return [draft.value, set]
}

/** The exposed ports list while the image's are not known (loading, failed). */
const NO_PORTS = { ports: [], ranges: [] }

/**
 * The ports the image of the service exposes (`ports.exposed`), and those the latest scan of its running container
 * found (`useScannedPorts`). The image is the one the staged settings name when there are any, as the tabs edit them;
 * read from the server's copy, never pulled; refetched on every change of the service or its deployments
 * (lib/live.ts). The scan read the container that runs the deployed image: once the staged settings name another
 * image (`otherImage`), its ports are not that image's and are left out.
 */
function useServicePorts(serviceId: string) {
  // Docker may be slow to answer: the sheet's other queries don't wait for it
  const image = useQuery(trpc.ports.exposed.queryOptions({ serviceId }, UNBATCHED))
  const scanned = useScannedPorts(serviceId)
  const otherImage = !scanMatchesImage(image.data)
  return { image, otherImage, scanned: otherImage ? [] : scanned }
}

/**
 * The Networking tab's ports: the exposed ports for reference (the image's, without a scan, and what a scan of the
 * running container adds), then the port mappings and the HTTP addresses, each staged on its own (sections `ports`
 * and `routes`).
 */
export function PortsSections({
  service,
  mappings: savedMappings,
  routes: savedRoutes,
  domains,
  serverLanIp,
  hostMode,
}: {
  service: ServiceDetail
  mappings: DraftMapping[]
  routes: DraftRoute[]
  /** The server's domains, undefined while they load. */
  domains: DomainOption[] | undefined
  serverLanIp: string
  hostMode: boolean
}) {
  const [mappings, setMappings] = useDraft(savedMappings)
  const [routes, setRoutes] = useDraft(savedRoutes)
  // the exposed ports add their HTTP addresses through the list, which asks for a domain first when there is none
  const addresses = useRef<HttpAddressesHandle>(null)
  const forwarding = useRef<PortForwardingHandle>(null)
  // host network mode counts as an edit too: the same lines then stage as others (stagedMappings)
  const stagePorts = useStage([mappings, hostMode])
  const stageRoutes = useStage(routes)
  const portsOk = mappingsValid(mappings, hostMode)
  // an address on a domain removed since is refused by the server: not offered to stage
  const routesOk = routesValid(routes, domains?.map((d) => d.id) ?? null)
  const { image, otherImage, scanned } = useServicePorts(service.id)
  const running = service.container?.state === 'running'
  const source = service.effective?.source
  // where a new HTTP address points: a port the user mapped or gave an address already, else one the image exposes or
  // the container listens on (not at 127.0.0.1 only: the proxy can't reach that)
  const httpPort = likeliestHttpPort(
    draftPorts(mappings, routes),
    knownPorts(image.data, scanned, { proxied: true }),
  )
  return (
    <>
      {/* where the image's ports were read is provenance, wanted only when the list looks wrong: behind the info.
          A list read from a staged image differs from the running container, which stays said while it holds. */}
      <SectionCard
        title="Exposed ports"
        description={
          otherImage && isStaged(service, 'source') && image.data?.image
            ? 'Ports of the staged image, not the running one.'
            : undefined
        }
        info={[
          'The ports of the container, for reference: forward one to a host port, or give it an HTTP address.',
          exposedPortsOrigin(image.data),
        ]
          .filter(Boolean)
          .join(' ')}
        // its buttons add lines to the two sections under it, which take no edits while they are staged
        pending={stagePorts.isPending || stageRoutes.isPending}
      >
        <ExposedPorts
          exposed={image.data ?? NO_PORTS}
          scan={{ serviceId: service.id, running, hostNetwork: hostMode, otherImage }}
          mappings={mappings}
          routes={routes}
          canForward={mappings.length < MAX_PORTS}
          canRoute={routes.length < MAX_ROUTES}
          onForward={(p) => forwarding.current?.add(newMapping(p.port, p.protocol))}
          onAddAddress={(p) => addresses.current?.addFor(p.port)}
          empty={exposedPortsEmpty({
            view: image.data,
            error: image.error ? errorMessage(image.error) : null,
            // as the header shows it: with its references resolved
            image: source?.type === 'image' ? service.source : null,
          })}
        />
      </SectionCard>
      <SectionCard
        id={PORT_MAPPINGS_ID}
        title="Port mappings"
        // host network mode is a state that changes what the lines mean: said while it holds, once on the tab
        description={hostMode ? 'Host network mode: list the ports the app opens.' : undefined}
        info={
          hostMode
            ? 'The app opens its ports on the server itself. Listing them lets Space station check that no other service takes them.'
            : 'Forwards a port of the container to a host port, for clients outside Docker such as a database tool on your LAN. Other containers reach the service on its networks without one.'
        }
        staged={isStaged(service, 'ports')}
        dirty={differs(service, { ports: stagedMappings(mappings, hostMode) })}
        valid={portsOk}
        pending={stagePorts.isPending}
        saved={stagePorts.isSuccess}
        error={stagePorts.error ? errorMessage(stagePorts.error) : null}
        onSave={() =>
          portsOk &&
          stagePorts.mutate({
            id: service.id,
            change: { section: 'ports', value: stagedMappings(mappings, hostMode) },
          })
        }
        onReset={() => setMappings(savedMappings)}
      >
        <PortForwarding
          ref={forwarding}
          mappings={mappings}
          onChange={setMappings}
          hostMode={hostMode}
          serverLanIp={serverLanIp}
        />
      </SectionCard>
      <SectionCard
        title="HTTP addresses"
        staged={isStaged(service, 'routes')}
        dirty={differs(service, { routes: stagedRoutes(routes) })}
        valid={routesOk}
        pending={stageRoutes.isPending}
        saved={stageRoutes.isSuccess}
        error={stageRoutes.error ? errorMessage(stageRoutes.error) : null}
        onSave={() =>
          routesOk &&
          stageRoutes.mutate({ id: service.id, change: { section: 'routes', value: stagedRoutes(routes) } })
        }
        onReset={() => setRoutes(savedRoutes)}
      >
        <HttpAddresses
          ref={addresses}
          routes={routes}
          onChange={setRoutes}
          domains={domains}
          suggestedPort={httpPort}
        />
      </SectionCard>
    </>
  )
}

/** The Port mappings section of the Networking tab, which the Networks section links to. */
const PORT_MAPPINGS_ID = 'service-port-mappings'

/**
 * Scrolls to the Port mappings section and puts the focus on the host port of mapping `index`, selected so typing
 * replaces it (the field host network mode needs changed); its first field or its Add button when that line is not
 * there (edited away meanwhile).
 */
function goToPortMappings(index: number) {
  const section = document.getElementById(PORT_MAPPINGS_ID)
  section?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  const line = section?.querySelectorAll<HTMLElement>('[data-mapping]')[index]
  const field =
    line?.querySelector<HTMLInputElement>('input[data-host-port]') ??
    section?.querySelector<HTMLElement>('input, button')
  field?.focus({ preventScroll: true })
  if (field instanceof HTMLInputElement) field.select()
}

export function NetworkingSection({ service, initial }: { service: ServiceDetail; initial: Networking }) {
  const [net, setNet] = useState<Networking>(initial)
  // the shared networks to go back to when host network mode, which has none, is switched on and off again
  const bridgeShared = useRef(initial.shared)
  // Docker may be slow to answer: the sheet's other queries don't wait for it (the addresses below neither)
  const networks = useQuery(trpc.networks.list.queryOptions(undefined, UNBATCHED))
  const stage = useStage(net)
  const dirty = differs(service, { networking: net })
  // the server checks host network mode against the staged port mappings: said here before Stage changes is pressed
  const portProblems = net.mode === 'host' ? hostModeProblems(service.effective?.ports ?? []) : []
  return (
    <SectionCard
      title="Networks"
      info="Services in this project always reach each other by name. Join a shared network to reach services of other projects as `service.project.internal`."
      staged={isStaged(service, 'networking')}
      dirty={dirty}
      valid={portProblems.length === 0}
      invalidText="Change the port mappings first"
      pending={stage.isPending}
      saved={stage.isSuccess}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'networking', value: net } })}
      onReset={() => {
        setNet(initial)
        bridgeShared.current = initial.shared
      }}
    >
      <div className="space-y-4">
        <ServiceAddresses serviceId={service.id} />
        <div>
          <Label className="mb-2 block">Shared networks</Label>
          {networks.data?.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No shared networks yet.{' '}
              <Link to="/networks" className="text-primary hover:underline">
                Create one
              </Link>
              .
            </p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {networks.data?.map((n) => (
                <label
                  key={n.id}
                  className="flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 hover:bg-muted/30"
                >
                  <Checkbox
                    className="mt-0.5"
                    disabled={net.mode === 'host'}
                    checked={net.shared.includes(n.slug)}
                    onCheckedChange={(v) =>
                      setNet({
                        ...net,
                        shared: v ? [...net.shared, n.slug].sort() : net.shared.filter((s) => s !== n.slug),
                      })
                    }
                  />
                  <span className="min-w-0">
                    <span className="block font-mono text-sm">{n.slug}</span>
                    {n.description && (
                      <span className="block truncate text-muted-foreground text-xs">{n.description}</span>
                    )}
                  </span>
                </label>
              ))}
            </div>
          )}
        </div>
        <Field orientation="horizontal">
          <FieldContent>
            <FieldLabel htmlFor="host-mode">Host network mode</FieldLabel>
            {/* a risk, so it stays visible rather than behind an info button */}
            <FieldDescription id="host-mode-hint">
              Shares the server's network stack: no private DNS, every open port is on the host and port
              mappings publish nothing (list the ports the app opens, so that no other service takes them).
              Only for tools that need it (some VPNs, DHCP, Home Assistant discovery).
            </FieldDescription>
          </FieldContent>
          <Switch
            id="host-mode"
            checked={net.mode === 'host'}
            aria-describedby={portProblems.length ? 'host-mode-hint host-mode-ports' : 'host-mode-hint'}
            onCheckedChange={(v) => {
              if (v) bridgeShared.current = net.shared
              setNet(v ? { mode: 'host', shared: [] } : { mode: 'bridge', shared: bridgeShared.current })
            }}
          />
        </Field>
        {/* always there, so a screen reader reads the block when switching host network mode on brings it */}
        <div aria-live="polite">
          {portProblems.length > 0 && (
            <div id="host-mode-ports" className="space-y-1 text-destructive text-sm">
              <p>
                In host network mode the app opens its ports on the server itself, so these port mappings must
                change first:
              </p>
              <ul className="list-disc pl-5">
                {portProblems.map((p) => (
                  <li key={p.text}>{p.text}</li>
                ))}
              </ul>
              <p>
                Change them in{' '}
                <a
                  href={`#${PORT_MAPPINGS_ID}`}
                  className="text-primary underline-offset-4 hover:underline"
                  onClick={(e) => {
                    e.preventDefault()
                    goToPortMappings(portProblems[0]?.index ?? 0)
                  }}
                >
                  Port mappings
                </a>{' '}
                and stage that first.
              </p>
            </div>
          )}
        </div>
      </div>
    </SectionCard>
  )
}

/**
 * The addresses of the service's container on its networks (services.addresses): its project's network first, then
 * its shared ones, each with its address there and on the network's private names twin, where its names lead. Nothing
 * without a container or in host network mode; the reason when Docker cannot be asked.
 */
function ServiceAddresses({ serviceId }: { serviceId: string }) {
  const addresses = useQuery(trpc.services.addresses.queryOptions({ id: serviceId }, UNBATCHED))
  const data = addresses.data
  if (!data) return null
  if (data.unavailable) return <p className="text-muted-foreground text-sm">{data.unavailable}</p>
  if (data.networks.length === 0) return null
  const ip = (value: string | null, what: string, network: string) =>
    value ? (
      <span className="inline-flex items-center gap-1">
        {value}
        <CopyButton value={value} label={`Copy ${what} on ${network}`} />
      </span>
    ) : (
      '–'
    )
  return (
    // positioned, so that it cuts off the names of the copy buttons too, which would let a phone slide the tab sideways
    <div className="relative overflow-hidden rounded-lg border">
      <table aria-label="Addresses" className="w-full text-sm">
        <thead className="text-muted-foreground text-xs">
          <tr className="border-b">
            <th className="px-3 py-1.5 text-left font-medium">Network</th>
            <th className="px-3 py-1.5 text-left font-medium">Address</th>
            <th className="px-3 py-1.5 text-left font-medium">Private names</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {data.networks.map((n) => (
            <tr key={n.network}>
              <td className="px-3 py-1.5 font-mono text-xs">{n.network}</td>
              <td className="px-3 py-1.5 font-mono text-xs">{ip(n.ip, 'the address', n.network)}</td>
              <td className="px-3 py-1.5 font-mono text-xs">
                {ip(n.namesIp, 'the private names address', n.network)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function MountsSection({ service, initial }: { service: ServiceDetail; initial: Mount[] }) {
  const [mounts, setMounts] = useState<Mount[]>(initial)
  const stage = useStage(mounts)
  const dirty = differs(service, { mounts })
  const references = useServiceFieldReferences(
    service,
    mounts.flatMap((m) => [m.type === 'volume' ? m.volume : m.source, m.target]),
  )
  return (
    <SectionCard
      title="Volumes"
      // the downtime a mount brings, said only while the service has one
      description={
        mounts.length > 0
          ? 'Deploys restart this service, so its old and new containers never write to a volume at once.'
          : undefined
      }
      staged={isStaged(service, 'mounts')}
      dirty={dirty}
      valid={mountsValid(mounts)}
      pending={stage.isPending}
      saved={stage.isSuccess}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'mounts', value: mounts } })}
      onReset={() => setMounts(initial)}
    >
      <MountsEditor
        mounts={mounts}
        onChange={setMounts}
        projectSlug={service.projectSlug}
        serviceId={service.id}
        references={references}
      />
    </SectionCard>
  )
}

/**
 * A command as shell words: one line that grows with its text, for a script of several lines in quotes. An <input>
 * would drop the line breaks.
 */
function CommandField(props: Omit<ComponentProps<typeof Textarea>, 'rows' | 'className'>) {
  return <Textarea rows={1} className="min-h-8 py-[5px] font-mono" {...props} />
}

export function DeploySection({ service, initial }: { service: ServiceDetail; initial: DeploySettings }) {
  const [d, setD] = useState<DeploySettings>(initial)
  // an HTTP check of a service with neither port mappings nor HTTP addresses goes to a port its image exposes or its
  // container was found listening on, rather than to 80 (at 127.0.0.1 too: the probe shares the container's network)
  const { image, scanned } = useServicePorts(service.id)
  // null until typed in: the stored command as it is (editedCommand)
  const [cmd, setCmd] = useState<string | null>(null)
  const [entry, setEntry] = useState<string | null>(null)
  const storedHcCmd = initial.healthcheck.type === 'command' ? commandText(initial.healthcheck.command) : ''
  const [hcCmd, setHcCmd] = useState(storedHcCmd)
  const stage = useStage([d, cmd, entry, hcCmd])

  const c = editedCommand(cmd, initial.command)
  const e = editedCommand(entry, initial.entrypoint)
  const h = readCommand(hcCmd)
  const hc: Healthcheck =
    d.healthcheck.type === 'command' ? { ...d.healthcheck, command: h.value ?? [] } : d.healthcheck
  const next: DeploySettings = {
    ...d,
    // Max restarts is only shown, and only used, for on-failure: a value left in it is not sent for another policy
    maxRetries: d.restartPolicy === 'on-failure' ? d.maxRetries : initial.maxRetries,
    command: c.value,
    entrypoint: e.value,
    healthcheck: hc,
  }
  const nums = [
    next.maxRetries,
    d.stopTimeoutSeconds,
    d.healthTimeoutSeconds,
    d.watchSeconds,
    hc.type === 'uptime' ? hc.seconds : 0,
    hc.type === 'http' ? hc.port : 1,
    hc.type === 'command' ? hc.intervalSeconds : 1,
  ]
  /** No field holds text that cannot be read: a command that does not parse, or NaN in a number field. */
  const readable =
    !c.error && !e.error && (hc.type !== 'command' || !h.error) && nums.every((n) => Number.isFinite(n))
  const issues = deployIssues(next)
  const timeoutIssue = issues.find((i) => i.field === 'healthTimeoutSeconds')
  const workingDirIssue = issues.find((i) => i.field === 'workingDir')
  // no mistake to highlight: the footer says to enter one
  const commandMissing = hc.type === 'command' && !h.error && hc.command.length === 0
  const mistakes = !readable || issues.length > 0
  const valid = !mistakes && !commandMissing
  // unreadable text is left out of next (a command that does not parse is null, like the image default): it is an
  // edit too. Stored settings that break a rule are not: they show the rule's error, but nothing to stage until
  // edited
  const dirty = !deepEqual(next, initial) || !readable
  const setHc = (type: Healthcheck['type']) =>
    setD({
      ...d,
      healthcheck:
        type === 'uptime'
          ? { type, seconds: 5 }
          : type === 'http'
            ? {
                type,
                port: defaultHttpCheckPort(
                  service.effective ?? { ports: [], routes: [] },
                  knownPorts(image.data, scanned),
                ),
                path: '/',
              }
            : type === 'image'
              ? { type }
              : { type, command: [], intervalSeconds: 10 },
    })
  return (
    <SectionCard
      title="Deploy"
      staged={isStaged(service, 'deploy')}
      dirty={dirty}
      valid={valid}
      invalidText={mistakes ? undefined : 'Enter the health check command first'}
      pending={stage.isPending}
      saved={stage.isSuccess}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'deploy', value: next } })}
      onReset={() => {
        setD(initial)
        setCmd(null)
        setEntry(null)
        setHcCmd(storedHcCmd)
      }}
    >
      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        <Field className="sm:col-span-2" data-invalid={!!c.error}>
          <LabelInfo
            htmlFor="dep-cmd"
            label="Start command"
            info="Split like a shell, without a shell: quotes group words; `$VARS` are not expanded."
            descriptionId="dep-cmd-info"
          />
          <CommandField
            id="dep-cmd"
            placeholder="(image default)"
            aria-describedby="dep-cmd-info"
            value={c.text}
            onChange={(ev) => setCmd(ev.target.value)}
          />
          {c.error && <FieldError>{c.error}</FieldError>}
        </Field>
        <Field data-invalid={!!e.error}>
          <FieldLabel htmlFor="dep-entry">Entrypoint</FieldLabel>
          <CommandField
            id="dep-entry"
            // stored as [] by an import: Docker runs without the image's
            placeholder={e.value?.length === 0 ? '(none)' : '(image default)'}
            value={e.text}
            onChange={(ev) => setEntry(ev.target.value)}
          />
          {e.error && <FieldError>{e.error}</FieldError>}
        </Field>
        <Field>
          <FieldLabel htmlFor="dep-user">User</FieldLabel>
          <Input
            id="dep-user"
            className="font-mono"
            placeholder="(image default)"
            value={d.user}
            onChange={(ev) => setD({ ...d, user: ev.target.value.trim() })}
          />
        </Field>
        <Field data-invalid={!!workingDirIssue}>
          <FieldLabel htmlFor="dep-wd">Working directory</FieldLabel>
          <Input
            id="dep-wd"
            className="font-mono"
            placeholder="(image default)"
            aria-invalid={!!workingDirIssue}
            value={d.workingDir}
            onChange={(ev) => setD({ ...d, workingDir: ev.target.value.trim() })}
          />
          {workingDirIssue && <FieldError>{workingDirIssue.message}</FieldError>}
        </Field>
        <Field>
          <FieldLabel>Restart policy</FieldLabel>
          <Select
            value={d.restartPolicy}
            onValueChange={(v) => setD({ ...d, restartPolicy: v as DeploySettings['restartPolicy'] })}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {restartPolicies.map((p) => (
                <SelectItem key={p} value={p}>
                  {p}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {d.restartPolicy === 'on-failure' && (
          <Field>
            <FieldLabel htmlFor="dep-retries">Max restarts (0 = unlimited)</FieldLabel>
            <NumberInput
              id="dep-retries"
              value={d.maxRetries}
              onValueChange={(v) => setD({ ...d, maxRetries: v ?? Number.NaN })}
            />
          </Field>
        )}
        <Field>
          <LabelInfo
            htmlFor="dep-stop"
            label="Stop timeout (seconds)"
            info="Time to shut down cleanly before `SIGKILL`. Databases need it."
            descriptionId="dep-stop-info"
          />
          <NumberInput
            id="dep-stop"
            aria-describedby="dep-stop-info"
            value={d.stopTimeoutSeconds}
            onValueChange={(v) => setD({ ...d, stopTimeoutSeconds: v ?? Number.NaN })}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="dep-signal">Stop signal</FieldLabel>
          <Input
            id="dep-signal"
            className="font-mono"
            placeholder="SIGTERM"
            value={d.stopSignal}
            onChange={(ev) => setD({ ...d, stopSignal: ev.target.value.trim().toUpperCase() })}
          />
        </Field>
        <Field orientation="horizontal" className="sm:col-span-2">
          <LabelInfo
            htmlFor="dep-init"
            className="flex-1"
            label="Init process"
            info="Runs a tiny init as PID 1 that forwards signals and reaps zombies, for apps that are not built for PID 1."
            descriptionId="dep-init-info"
          />
          <Switch
            id="dep-init"
            aria-describedby="dep-init-info"
            checked={d.init}
            onCheckedChange={(v) => setD({ ...d, init: v })}
          />
        </Field>

        <div className="space-y-3 rounded-lg border p-4 sm:col-span-2">
          <div className="flex flex-wrap items-center gap-3">
            <Label htmlFor="dep-hc">Health check</Label>
            <Select value={d.healthcheck.type} onValueChange={(v) => setHc(v as Healthcheck['type'])}>
              <SelectTrigger id="dep-hc" size="sm" className="w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="uptime">Running for a few seconds</SelectItem>
                <SelectItem value="http">HTTP request</SelectItem>
                <SelectItem value="image">The image's HEALTHCHECK</SelectItem>
                <SelectItem value="command">A command in the container</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {hc.type === 'uptime' && (
            <div className="flex items-center gap-2 text-sm">
              Healthy after
              <NumberInput
                className="h-8 w-20"
                aria-label="Healthy after (seconds)"
                value={hc.seconds}
                aria-invalid={!!timeoutIssue}
                onValueChange={(v) =>
                  setD({ ...d, healthcheck: { type: 'uptime', seconds: v ?? Number.NaN } })
                }
              />
              seconds without a restart.
            </div>
          )}
          {hc.type === 'http' && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              GET
              <span className="font-mono text-muted-foreground">http://container:</span>
              <NumberInput
                className="h-8 w-20 font-mono"
                aria-label="Health check port"
                value={hc.port}
                onValueChange={(v) => setD({ ...d, healthcheck: { ...hc, port: v ?? Number.NaN } })}
              />
              <Input
                className="h-8 w-48 font-mono"
                aria-label="Health check path"
                value={hc.path}
                onChange={(ev) => setD({ ...d, healthcheck: { ...hc, path: ev.target.value || '/' } })}
              />
              answers 2xx or 3xx.
            </div>
          )}
          {hc.type === 'command' && (
            <div className="grid gap-2">
              <CommandField
                placeholder="pg_isready -U postgres"
                aria-label="Health check command"
                value={hcCmd}
                onChange={(ev) => setHcCmd(ev.target.value)}
                aria-invalid={!!h.error}
              />
              {h.error && <span className="text-destructive text-xs">{h.error}</span>}
              <div className="flex items-center gap-2 text-sm">
                Every
                <NumberInput
                  className="h-8 w-20"
                  aria-label="Health check interval (seconds)"
                  value={hc.intervalSeconds}
                  onValueChange={(v) =>
                    setD({ ...d, healthcheck: { ...hc, intervalSeconds: v ?? Number.NaN } })
                  }
                />
                seconds; exit code 0 means healthy.
              </div>
            </div>
          )}
          <div className="grid gap-4 pt-1 sm:grid-cols-2">
            <Field data-invalid={!!timeoutIssue}>
              <FieldLabel htmlFor="dep-htimeout">Give up after (seconds)</FieldLabel>
              <NumberInput
                id="dep-htimeout"
                value={d.healthTimeoutSeconds}
                aria-invalid={!!timeoutIssue}
                onValueChange={(v) => setD({ ...d, healthTimeoutSeconds: v ?? Number.NaN })}
              />
              {timeoutIssue && <FieldError>{timeoutIssue.message}</FieldError>}
            </Field>
            <Field>
              <FieldLabel htmlFor="dep-watch">Then watch for crashes (seconds)</FieldLabel>
              <NumberInput
                id="dep-watch"
                value={d.watchSeconds}
                onValueChange={(v) => setD({ ...d, watchSeconds: v ?? Number.NaN })}
              />
            </Field>
          </div>
        </div>
      </FieldGroup>
    </SectionCard>
  )
}

/**
 * The navigations (the router's history keys) the Resources section was shown for: once each, so a remount (a staged
 * change remounts the section), Back or Forward leave the sheet where the user has it. See space-station-address.tsx.
 */
const resourcesShownFor = new Set<string>()

/**
 * Shows the Resources section when the URL's hash names it (`#resources`, the Resources page's hints link there):
 * scrolls it into view and puts the focus on its heading, as following a link to an anchor does. In the next frame:
 * the sheet puts each tab at the place it was left as the tab opens, which would undo the scroll. A section gone by
 * then (the sheet closed) is shown by its next mount.
 */
function useShowResourcesOnArrival() {
  const location = useLocation()
  const navigation = location.state.__TSR_key ?? location.href
  useEffect(() => {
    if (location.hash !== RESOURCES_SECTION_ID || resourcesShownFor.has(navigation)) return
    requestAnimationFrame(() => {
      const section = document.getElementById(RESOURCES_SECTION_ID)
      if (!section || resourcesShownFor.has(navigation)) return
      resourcesShownFor.add(navigation)
      section.scrollIntoView({ block: 'start' })
      document.getElementById(sectionTitleId(RESOURCES_SECTION_ID))?.focus({ preventScroll: true })
    })
  }, [location.hash, navigation])
}

export function ResourcesSection({ service, initial }: { service: ServiceDetail; initial: Resources }) {
  useShowResourcesOnArrival()
  const [r, setR] = useState<Resources>(initial)
  const stage = useStage(r)
  // The server's CPUs and memory: where the sliders end, and what is more than it has. A request of its own: `docker
  // info` can wait out its deadline while Docker does not answer, and a batch would hold the sheet's other queries
  // as long. Fresh as long as the server keeps it (docker/host.ts); Docker connecting refreshes it sooner (lib/live.ts)
  const host = useQuery({ ...trpc.system.host.queryOptions(undefined, UNBATCHED), staleTime: 30_000 })
  // A refetch that fails keeps the last answer (the server's size seldom changes): the scales, the checks and the
  // note all go by this one value, null while the fallback sizes are in use
  const known = host.data ?? null
  const hostCpus = known?.cpus ?? null
  const hostMb = known ? hostMemoryMb(known.memoryBytes) : null
  const unknownHost = known === null && !host.isPending
  const cpus = cpuScale(hostCpus ?? FALLBACK_HOST.cpus)
  const memory = memoryScale(hostMb ?? FALLBACK_HOST.memoryMb)
  /** No number field holds invalid text (NaN), and every ulimit is valid. */
  const readable =
    Object.values(r).every((v) => typeof v !== 'number' || Number.isFinite(v)) && ulimitsValid(r.ulimits)
  const issues = resourceIssues(r)
  // Docker refuses more CPUs than the server has (the review does too): not stageable. More memory, which Docker
  // takes, is only a warning
  const cpuProblem = cpuLimitProblem(r.cpus, hostCpus)
  // Docker refuses less than 6 MB of either, and so does the spec: never staged, and said under the field before
  // Stage, though not while a value is typed (LimitField's settledError): 512 and 2048 start with a digit under 6. A
  // reservation above the limit only grows as it is typed: said at once
  const limitBelow = memoryBelowMinimum(r.memoryMb)
  const reservationBelow = memoryBelowMinimum(r.memoryReservationMb)
  const limitMb = r.memoryMb !== null && Number.isFinite(r.memoryMb) ? r.memoryMb : null
  const valid = readable && issues.length === 0 && !cpuProblem && !limitBelow && !reservationBelow
  // sameSpec sees NaN (invalid text) as null: invalid text in an empty "No limit" field is an edit too. Stored
  // settings that break a rule are not: they show the rule's error, but nothing to stage until edited
  const dirty = differs(service, { resources: r }) || !readable
  /** A number field; `placeholder` says what an empty one means, `info` goes behind an info button. */
  const num = (key: 'pidsLimit' | 'shmSizeMb', label: string, placeholder: string, info?: string) => (
    <Field>
      {info ? (
        <LabelInfo htmlFor={`res-${key}`} label={label} info={info} descriptionId={`res-${key}-info`} />
      ) : (
        <FieldLabel htmlFor={`res-${key}`}>{label}</FieldLabel>
      )}
      <NumberInput
        id={`res-${key}`}
        placeholder={placeholder}
        aria-describedby={info ? `res-${key}-info` : undefined}
        value={r[key]}
        onValueChange={(v) => setR({ ...r, [key]: v })}
      />
    </Field>
  )
  return (
    <SectionCard
      id={RESOURCES_SECTION_ID}
      title="Resources"
      info="CPU, memory and process limits apply live, without a restart. Removing one, and changing /dev/shm or ulimits, needs a restart."
      staged={isStaged(service, 'resources')}
      dirty={dirty}
      valid={valid}
      pending={stage.isPending}
      saved={stage.isSuccess}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'resources', value: r } })}
      onReset={() => setR(initial)}
    >
      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        {unknownHost && (
          <p className="text-muted-foreground text-sm sm:col-span-2">
            {host.isError ? "The server's size could not be read" : 'Docker is not reachable'}, so the sliders
            go up to {formatCpus(FALLBACK_HOST.cpus)} and {formatMemory(FALLBACK_HOST.memoryMb)}, and nothing
            is checked against the server's size: type a larger value if it has more.
          </p>
        )}
        <LimitField
          id="res-cpus"
          className="sm:col-span-2"
          label="CPU limit"
          inputLabel="CPU limit (CPUs)"
          unit="CPUs"
          scale={cpus}
          format={formatCpus}
          integer={false}
          value={r.cpus}
          onChange={(v) => setR({ ...r, cpus: v })}
          startAt={startingValue(cpus, 1)}
          error={cpuProblem}
        />
        <LimitField
          id="res-memoryMb"
          className="sm:col-span-2"
          label="Memory limit"
          inputLabel="Memory limit (MB)"
          unit="MB"
          scale={memory}
          format={formatMemory}
          value={r.memoryMb}
          onChange={(v) => setR({ ...r, memoryMb: v })}
          startAt={startingValue(memory, 512)}
          info="Above this, the container is killed (out of memory)."
          settledError={limitBelow}
          warning={memoryAboveHost(r.memoryMb, hostMb, 'limit')}
        />
        <LimitField
          id="res-memoryReservationMb"
          className="sm:col-span-2"
          label="Memory reservation"
          inputLabel="Memory reservation (MB)"
          unit="MB"
          scale={memory}
          format={formatMemory}
          value={r.memoryReservationMb}
          onChange={(v) => setR({ ...r, memoryReservationMb: v })}
          // not above the limit, which a larger reservation breaks
          startAt={startingValue(memory, Math.min(256, limitMb ?? 256))}
          info="A soft limit: when the server runs low on memory, the container is held to it."
          error={issues.find((i) => i.field === 'memoryReservationMb')?.message}
          settledError={reservationBelow}
          warning={memoryAboveHost(r.memoryReservationMb, hostMb, 'reservation')}
        />
        {num('pidsLimit', 'Process limit', 'No limit')}
        {/* Docker's own size when empty */}
        {num(
          'shmSizeMb',
          '/dev/shm size (MB)',
          '64',
          'Postgres and browsers may need more than the 64 MB default.',
        )}
        <Field orientation="horizontal" className="sm:col-span-2">
          <FieldLabel htmlFor="res-swap" className="flex-1">
            Allow swap
          </FieldLabel>
          <Switch id="res-swap" checked={r.allowSwap} onCheckedChange={(v) => setR({ ...r, allowSwap: v })} />
        </Field>
        {/* named by the title rather than a legend, which must be the group's first child: the info button sits
            beside the title, not in it, so the group's name stays "Ulimits" */}
        <FieldSet className="gap-2 sm:col-span-2" aria-labelledby="res-ulimits-title">
          <div className="flex items-center gap-1">
            <FieldTitle id="res-ulimits-title">Ulimits</FieldTitle>
            <InfoTip
              label="About Ulimits"
              text="Limits inside the container, as `docker run --ulimit` sets them, such as open files (`nofile`) or locked memory (`memlock`). Without any, Docker's defaults apply (1024 open files on Docker 29)."
            />
          </div>
          <UlimitsEditor ulimits={r.ulimits} onChange={(ulimits) => setR({ ...r, ulimits })} />
        </FieldSet>
      </FieldGroup>
    </SectionCard>
  )
}

export function AdvancedSection({ service, initial }: { service: ServiceDetail; initial: Advanced }) {
  const [privileged, setPrivileged] = useState(initial.privileged)
  // as stored: a picker adds and removes names, never rewrites one (CAP_NET_ADMIN stays CAP_NET_ADMIN)
  const [capAdd, setCapAdd] = useState<string[]>(initial.capAdd)
  const [capDrop, setCapDrop] = useState<string[]>(initial.capDrop)
  const [devices, setDevices] = useState(devicesText(initial.devices))
  const [gpus, setGpus] = useState<Gpus>(initial.gpus)
  const [groups, setGroups] = useState(initial.groupAdd.join('\n'))
  const [hosts, setHosts] = useState(initial.extraHosts.join('\n'))
  const [tmpfs, setTmpfs] = useState(tmpfsText(initial.tmpfs))
  const [sysctls, setSysctls] = useState(recordText(initial.sysctls))
  const [labels, setLabels] = useState(recordText(initial.labels))
  const stage = useStage([privileged, capAdd, capDrop, devices, gpus, groups, hosts, tmpfs, sysctls, labels])

  const tmpfsLines = readTmpfs(tmpfs)
  const groupLines = lines(groups)
  const badGroups = groupLines.filter((g) => !GROUP_RE.test(g))
  const next: Advanced = {
    privileged,
    capAdd,
    capDrop,
    devices: readDevices(devices, initial.devices),
    gpus,
    groupAdd: groupLines.filter((g) => GROUP_RE.test(g)),
    extraHosts: lines(hosts),
    tmpfs: tmpfsLines.value,
    sysctls: readRecord(sysctls, initial.sysctls),
    labels: readRecord(labels, initial.labels),
  }
  const capWarnings = capabilityWarnings({ privileged, capAdd, capDrop })
  // "Choose GPUs…" with none chosen yet is no mistake to highlight: the field and the footer say to choose one
  const gpusChosen = gpus.type !== 'ids' || gpus.ids.length > 0
  const textValid = tmpfsLines.invalid.length === 0 && badGroups.length === 0
  const valid = textValid && gpusChosen
  // invalid lines are left out of next: they still count as an edit. A capability unticked and ticked again goes to
  // the end of its list, which is none (differs).
  const dirty = differs(service, { advanced: next }) || !valid
  const reset = () => {
    setPrivileged(initial.privileged)
    setCapAdd(initial.capAdd)
    setCapDrop(initial.capDrop)
    setDevices(devicesText(initial.devices))
    setGpus(initial.gpus)
    setGroups(initial.groupAdd.join('\n'))
    setHosts(initial.extraHosts.join('\n'))
    setTmpfs(tmpfsText(initial.tmpfs))
    setSysctls(recordText(initial.sysctls))
    setLabels(recordText(initial.labels))
  }
  const area = (
    id: string,
    label: string,
    value: string,
    set: (v: string) => void,
    // the placeholder shows the format; `info` is for what it cannot show, behind an info button
    placeholder: string,
    info?: string,
    error?: string,
  ) => (
    <Field data-invalid={!!error}>
      {info ? (
        <LabelInfo htmlFor={id} label={label} info={info} descriptionId={`${id}-info`} />
      ) : (
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
      )}
      <Textarea
        id={id}
        rows={2}
        className="font-mono text-[13px]"
        placeholder={placeholder}
        value={value}
        aria-invalid={!!error}
        aria-describedby={info ? `${id}-info` : undefined}
        onChange={(e) => set(e.target.value)}
      />
      {error && <FieldError className="whitespace-pre-line">{error}</FieldError>}
    </Field>
  )
  return (
    <SectionCard
      title="Advanced"
      staged={isStaged(service, 'advanced')}
      dirty={dirty}
      valid={valid}
      pending={stage.isPending}
      saved={stage.isSuccess}
      error={stage.error ? errorMessage(stage.error) : null}
      invalidText={textValid ? 'Choose at least one GPU first' : undefined}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'advanced', value: next } })}
      onReset={reset}
    >
      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        <Field orientation="horizontal" className="sm:col-span-2">
          <FieldContent>
            <FieldLabel htmlFor="adv-priv">Privileged</FieldLabel>
            {/* a risk, so it stays in view */}
            <FieldDescription id="adv-priv-risk">
              Full access to the host's devices and kernel.
            </FieldDescription>
          </FieldContent>
          <Switch
            id="adv-priv"
            aria-describedby="adv-priv-risk"
            checked={privileged}
            onCheckedChange={setPrivileged}
          />
        </Field>
        <CapabilityPicker
          list="add"
          value={capAdd}
          other={capDrop}
          privileged={privileged}
          onChange={setCapAdd}
          warnings={capWarnings.filter((w) => w.list === 'add').map((w) => w.message)}
        />
        <CapabilityPicker
          list="drop"
          value={capDrop}
          other={capAdd}
          privileged={privileged}
          onChange={setCapDrop}
          warnings={capWarnings.filter((w) => w.list === 'drop').map((w) => w.message)}
        />
        {/* what Docker makes of the two lists together, said where both are in view */}
        {capWarnings.some((w) => w.list === 'both') && (
          <FieldDescription className="text-warning sm:col-span-2">
            {capWarnings
              .filter((w) => w.list === 'both')
              .map((w) => (
                <span key={w.message} className="block">
                  {w.message}
                </span>
              ))}
          </FieldDescription>
        )}
        {area(
          'adv-dev',
          'Devices',
          devices,
          setDevices,
          '/dev/dri:/dev/dri:rwm',
          'One per line: host path, then optionally the container path and the permissions.',
        )}
        <GpuField
          value={{ gpus, devices, groups }}
          onChange={(v) => {
            setGpus(v.gpus)
            setDevices(v.devices)
            setGroups(v.groups)
          }}
        />
        {area(
          'adv-groups',
          'Supplementary groups',
          groups,
          setGroups,
          'dialout',
          "One per line: a group name from the image, or a number. E.g. `dialout` for a USB serial device when the service runs as a non-root user, or the host's render group id for `/dev/dri`.",
          badGroups.length ? `Use a group name or number, not:\n${badGroups.join('\n')}` : undefined,
        )}
        {area('adv-hosts', 'Extra hosts', hosts, setHosts, 'host.docker.internal:host-gateway')}
        {area(
          'adv-tmpfs',
          'tmpfs mounts',
          tmpfs,
          setTmpfs,
          '/tmp:64',
          'One per line: a path, or path:size in MB.',
          tmpfsLines.invalid.length
            ? `Use path or path:size in whole MB, not:\n${tmpfsLines.invalid.join('\n')}`
            : undefined,
        )}
        {area('adv-sysctl', 'Sysctls', sysctls, setSysctls, 'net.ipv4.ip_forward=1')}
        {area(
          'adv-labels',
          'Labels',
          labels,
          setLabels,
          'com.example.team=home',
          'Docker labels, one per line. `space-station.*` is reserved.',
        )}
      </FieldGroup>
    </SectionCard>
  )
}

/**
 * Duplicate…, above the Danger zone: a service of any kind, a new one or one staged for deletion too, can be copied,
 * as from its card's menu. The copy gets new empty volumes; edits not staged yet are left out, as the dialog says.
 */
export function DuplicateSection({
  service,
  unstagedEdits,
  onDuplicated,
}: {
  service: ServiceDetail
  /** The sheet holds edits not staged yet. */
  unstagedEdits: boolean
  /** A copy is staged: its slug. */
  onDuplicated: OnDuplicated
}) {
  const [open, setOpen] = useState(false)
  return (
    <section className="rounded-xl border bg-card/40">
      <div className="flex items-center gap-4 px-5 py-4">
        <div className="min-w-0 flex-1">
          <h3 className="font-medium text-sm">Duplicate service</h3>
          <p className="text-muted-foreground text-xs">Same settings and variables, new empty volumes.</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
          <CopyPlus />
          Duplicate…
        </Button>
      </div>
      <DuplicateServiceDialog
        service={service}
        open={open}
        onOpenChange={setOpen}
        onDuplicated={onDuplicated}
        unstagedEdits={unstagedEdits}
      />
    </section>
  )
}

/**
 * Deleting the service, staged like any change (a never-deployed one goes at once), or taking a staged deletion back.
 * Stop and start are not here: they are everyday controls, in the sheet's header (features/service-controls.tsx).
 */
export function DangerZone({ service, onDeleted }: { service: ServiceDetail; onDeleted: () => void }) {
  const [open, setOpen] = useState(false)
  const { keep } = useServiceActions(service.id)
  return (
    <section className="rounded-xl border border-destructive/30">
      <header className="px-5 pt-4">
        <h3 className="font-medium text-destructive">Danger zone</h3>
      </header>
      <div className="flex items-center gap-4 px-5 py-4">
        <div className="min-w-0 flex-1">
          <div className="font-medium text-sm">Delete service</div>
          {/* a staged deletion is said by the sheet's banner and the lock above, and Keep service names the way back */}
          {!service.pendingDelete && (
            <div className="text-muted-foreground text-xs">Volumes are kept unless you choose otherwise.</div>
          )}
        </div>
        {service.pendingDelete ? (
          <Button
            variant="outline"
            size="sm"
            disabled={keep.isPending}
            onClick={() => keep.mutate({ id: service.id })}
          >
            <Check />
            Keep service
          </Button>
        ) : (
          <Button variant="destructive" size="sm" onClick={() => setOpen(true)}>
            <Trash2 />
            Delete…
          </Button>
        )}
      </div>
      <DeleteServiceDialog service={service} open={open} onOpenChange={setOpen} onDeleted={onDeleted} />
    </section>
  )
}
