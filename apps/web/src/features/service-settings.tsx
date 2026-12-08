import {
  type Advanced,
  type DeploySettings,
  deepEqual,
  deployIssues,
  formatShellWords,
  type Healthcheck,
  type Mount,
  type Networking,
  NON_HTTP_PORTS,
  type PortSpec,
  parseShellWords,
  type Resources,
  resourceIssues,
  restartPolicies,
  type ServiceSpec,
  type Source,
  sameSpec,
  stableStringify,
  suggestHttpPort,
} from '@space-station/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Check, Play, Square, Trash2, TriangleAlert } from 'lucide-react'
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Code, ConfirmDialog, CopyButton } from '@/components/common'
import { NumberInput } from '@/components/number-input'
import { TonePill } from '@/components/status'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { GithubSourceFields, githubSourceValid } from '@/features/github-source'
import { MountsEditor, mountsValid } from '@/features/mounts-editor'
import {
  type DomainOption,
  type DraftPort,
  PortsEditor,
  portsValid,
  withoutIpMode,
} from '@/features/ports-editor'
import { UlimitsEditor, ulimitsValid } from '@/features/ulimits-editor'
import { dateTime } from '@/lib/format'
import { SERVICE_ICONS, ServiceIcon } from '@/lib/icons'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'

export type ServiceDetail = RouterOutputs['services']['get']
type SectionName = 'source' | 'deploy' | 'resources' | 'ports' | 'mounts' | 'networking' | 'advanced'

/** Like JSON, but tells NaN (invalid number text) apart from null (an empty field). */
const fingerprint = (v: unknown) =>
  JSON.stringify(v, (_key, x) => (typeof x === 'number' && Number.isNaN(x) ? 'NaN' : x))

/**
 * Stages one section. `edits` is what the user edits in it: a rejected stage's error stays only until it changes,
 * which also covers Reset.
 */
function useStage(edits: unknown) {
  const stage = useMutation(
    trpc.services.update.mutationOptions({
      onSuccess: () =>
        toast.success('Change staged', {
          description: 'Review and deploy it from the bar at the bottom of the project.',
        }),
    }),
  )
  const { reset } = stage
  const key = fingerprint(edits)
  // biome-ignore lint/correctness/useExhaustiveDependencies: clears the error whenever the edits change
  useEffect(() => {
    reset()
  }, [key, reset])
  return stage
}

/**
 * Settings sections report here whether they hold edits that are not staged (or saved) yet, so the sheet can ask
 * before it closes and throws them away.
 */
export const UnstagedEditsContext = createContext<((section: string, dirty: boolean) => void) | null>(null)

/** The settings a service shows (its variables have their own tab and endpoint). */
type SpecView = Omit<ServiceSpec, 'variables'>

/** Ports, mounts, shared networks and ulimits compare as sets (see sameSpec): reordering alone stages nothing. */
const sameView = (a: SpecView, b: SpecView) => sameSpec({ ...a, variables: {} }, { ...b, variables: {} })

function isStaged(s: ServiceDetail, section: SectionName): boolean {
  return !!s.spec && !!s.draft && !sameView(s.spec, { ...s.spec, [section]: s.draft[section] })
}

/**
 * Whether a section's edits differ from the staged (or applied) settings. Like isStaged, an edit that only reorders
 * ports, mounts, shared networks or ulimits is none: staging it would store no draft, and the section would stay
 * unsaved.
 */
function differs(s: ServiceDetail, edit: Partial<SpecView>): boolean {
  return !s.effective || !sameView(s.effective, { ...s.effective, ...edit })
}

function SectionCard({
  title,
  description,
  staged,
  dirty,
  valid = true,
  pending,
  error,
  onSave,
  onReset,
  children,
  saveLabel = 'Stage changes',
}: {
  title: string
  description?: ReactNode
  staged?: boolean
  dirty?: boolean
  valid?: boolean
  pending?: boolean
  error?: string | null
  onSave?: () => void
  onReset?: () => void
  children: ReactNode
  saveLabel?: string
}) {
  const report = useContext(UnstagedEditsContext)
  useEffect(() => {
    report?.(title, !!dirty)
    return () => report?.(title, false)
  }, [report, title, dirty])
  return (
    <section className={cn('rounded-xl border bg-card/40', dirty && 'border-primary/40')}>
      <header className="px-5 pt-4">
        <div className="flex items-center gap-2">
          <h3 className="font-medium">{title}</h3>
          {staged && <TonePill tone="staged">Staged</TonePill>}
        </div>
        {description && <p className="mt-0.5 text-muted-foreground text-sm">{description}</p>}
      </header>
      <div className="px-5 py-4">{children}</div>
      {/* only while there is something to stage: an unchanged section must not offer to send itself again */}
      {dirty && onSave && (
        <footer className="flex flex-wrap items-center justify-end gap-2 rounded-b-xl border-t bg-muted/20 px-5 py-2.5">
          {error ? (
            <span className="mr-auto whitespace-pre-line text-destructive text-xs">{error}</span>
          ) : (
            <span className="mr-auto text-muted-foreground text-xs">
              {valid ? 'Not staged yet' : 'Fix the highlighted fields'}
            </span>
          )}
          <Button size="sm" variant="ghost" onClick={onReset}>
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

export function SettingsTab({
  service,
  domains,
  serverLanIp,
  onDeleted,
}: {
  service: ServiceDetail
  domains: DomainOption[]
  serverLanIp: string
  onDeleted: () => void
}) {
  const eff = service.effective
  const locked = service.pendingDelete > 0
  return (
    <div className="space-y-5">
      {locked && (
        <Alert variant="destructive">
          <Trash2 />
          <AlertTitle>Staged for deletion</AlertTitle>
          <AlertDescription>
            Settings cannot change until the deletion is deployed or discarded.
          </AlertDescription>
        </Alert>
      )}
      {service.warnings.length > 0 && (
        <Alert variant="warning">
          <TriangleAlert />
          <AlertTitle>Risky settings</AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-4">
              {service.warnings.map((w) => (
                <li key={w.message}>{w.message}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      <GeneralSection service={service} />
      {eff && !locked && (
        <>
          <SourceSection key={`src-${stableStringify(eff.source)}`} service={service} initial={eff.source} />
          <PortsSection
            key={`ports-${stableStringify(eff.ports)}`}
            service={service}
            initial={eff.ports}
            domains={domains}
            serverLanIp={serverLanIp}
            hostMode={eff.networking.mode === 'host'}
          />
          <NetworkingSection
            key={`net-${stableStringify(eff.networking)}`}
            service={service}
            initial={eff.networking}
          />
          <MountsSection key={`mnt-${stableStringify(eff.mounts)}`} service={service} initial={eff.mounts} />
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
      <DangerZone service={service} onDeleted={onDeleted} />
    </div>
  )
}

function GeneralSection({ service }: { service: ServiceDetail }) {
  const [name, setName] = useState(service.name)
  const [icon, setIcon] = useState(service.icon)
  const rename = useMutation(
    trpc.services.rename.mutationOptions({
      onSuccess: () => toast.success('Saved'),
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const dirty = name.trim() !== service.name || icon !== service.icon
  return (
    <SectionCard
      title="General"
      description="Name and icon change right away; the slug is fixed because container and DNS names use it."
      dirty={dirty}
      valid={name.trim().length > 0}
      pending={rename.isPending}
      saveLabel="Save"
      onSave={() => rename.mutate({ id: service.id, name: name.trim(), icon })}
      onReset={() => {
        setName(service.name)
        setIcon(service.icon)
      }}
    >
      <div className="flex flex-wrap items-end gap-3">
        <IconPicker value={icon} seed={service.slug} onChange={setIcon} />
        <Field className="w-64">
          <FieldLabel htmlFor="svc-name">Name</FieldLabel>
          <Input id="svc-name" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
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
          <dt className="text-muted-foreground text-xs">
            Private DNS (other services in this project, and shared networks)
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

export function IconPicker({
  value,
  seed,
  onChange,
}: {
  value: string
  seed: string
  onChange: (icon: string) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="rounded-lg outline-offset-2 hover:opacity-85" title="Change icon">
          <ServiceIcon icon={value} seed={seed} size="lg" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-2" align="start">
        <div className="grid grid-cols-6 gap-1">
          {Object.keys(SERVICE_ICONS).map((k) => (
            <button
              key={k}
              type="button"
              title={k}
              className={cn(
                'flex items-center justify-center rounded-md p-1 hover:bg-muted',
                k === value && 'bg-muted ring-1 ring-primary',
              )}
              onClick={() => {
                onChange(k)
                setOpen(false)
              }}
            >
              <ServiceIcon icon={k} seed={seed} size="sm" />
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function SourceSection({ service, initial }: { service: ServiceDetail; initial: Source }) {
  const [source, setSource] = useState<Source>(initial)
  /** "Pin a commit" is on but no commit is chosen yet. */
  const [pinPending, setPinPending] = useState(false)
  const stage = useStage(source)
  const dirty = !deepEqual(source, initial)
  const valid =
    source.type === 'image' ? source.image.trim().length > 0 : githubSourceValid(source) && !pinPending
  return (
    <SectionCard
      title="Source"
      description={
        source.type === 'image'
          ? 'Redeploy pulls the image again, so a moving tag like latest picks up new versions.'
          : 'Redeploy builds the newest commit of the branch, unless a commit is pinned.'
      }
      staged={isStaged(service, 'source')}
      dirty={dirty}
      valid={valid}
      pending={stage.isPending}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'source', value: source } })}
      onReset={() => setSource(initial)}
    >
      {source.type === 'image' ? (
        <Field>
          <FieldLabel htmlFor="src-image">Image</FieldLabel>
          <Input
            id="src-image"
            className="font-mono"
            value={source.image}
            placeholder="ghcr.io/owner/app:1.2"
            onChange={(e) => setSource({ type: 'image', image: e.target.value.trim() })}
          />
          <FieldDescription>
            Docker Hub names (postgres:17) or full registry paths. Pin a version tag to control upgrades.
          </FieldDescription>
        </Field>
      ) : (
        <GithubSourceFields
          value={source}
          onChange={setSource}
          onPinPendingChange={setPinPending}
          idPrefix="src-gh"
        />
      )}
    </SectionCard>
  )
}

function PortsSection({
  service,
  initial,
  domains,
  serverLanIp,
  hostMode,
}: {
  service: ServiceDetail
  initial: DraftPort[]
  domains: DomainOption[]
  serverLanIp: string
  hostMode: boolean
}) {
  const [ports, setPorts] = useState<DraftPort[]>(initial)
  const stage = useStage(ports)
  const dirty = differs(service, { ports: withoutIpMode(ports) as ServiceSpec['ports'] })
  const valid = portsValid(ports)
  return (
    <SectionCard
      title="Ports"
      description="Each port is private by default. Tunnel web ports through the proxy; expose others (databases, game servers) on the host."
      staged={isStaged(service, 'ports')}
      dirty={dirty}
      valid={valid}
      pending={stage.isPending}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() =>
        portsValid(ports) &&
        stage.mutate({ id: service.id, change: { section: 'ports', value: withoutIpMode(ports) } })
      }
      onReset={() => setPorts(initial)}
    >
      <PortsEditor
        ports={ports}
        onChange={setPorts}
        domains={domains}
        privateHost={service.privateDomain}
        hostMode={hostMode}
        serverLanIp={serverLanIp}
        detect={{ serviceId: service.id, running: service.container?.state === 'running' }}
      />
    </SectionCard>
  )
}

function NetworkingSection({ service, initial }: { service: ServiceDetail; initial: Networking }) {
  const [net, setNet] = useState<Networking>(initial)
  const networks = useQuery(trpc.networks.list.queryOptions())
  const stage = useStage(net)
  const dirty = differs(service, { networking: net })
  return (
    <SectionCard
      title="Networks"
      description={
        <>
          Services in this project always reach each other by name. Join a shared network to reach services of
          other projects as <span className="font-mono">service.project.internal</span>.
        </>
      }
      staged={isStaged(service, 'networking')}
      dirty={dirty}
      pending={stage.isPending}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'networking', value: net } })}
      onReset={() => setNet(initial)}
    >
      <div className="space-y-4">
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
            <FieldDescription>
              Shares the server's network stack: no private DNS, no port rows needed, every open port is on
              the host. Only for tools that need it (some VPNs, DHCP, Home Assistant discovery).
            </FieldDescription>
          </FieldContent>
          <Switch
            id="host-mode"
            checked={net.mode === 'host'}
            onCheckedChange={(v) => setNet({ mode: v ? 'host' : 'bridge', shared: v ? [] : net.shared })}
          />
        </Field>
      </div>
    </SectionCard>
  )
}

function MountsSection({ service, initial }: { service: ServiceDetail; initial: Mount[] }) {
  const [mounts, setMounts] = useState<Mount[]>(initial)
  const stage = useStage(mounts)
  const dirty = differs(service, { mounts })
  return (
    <SectionCard
      title="Volumes"
      description="Volumes keep data across deploys. A service with a volume restarts on deploy (two containers never write to one volume)."
      staged={isStaged(service, 'mounts')}
      dirty={dirty}
      valid={mountsValid(mounts)}
      pending={stage.isPending}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'mounts', value: mounts } })}
      onReset={() => setMounts(initial)}
    >
      <MountsEditor mounts={mounts} onChange={setMounts} projectSlug={service.projectSlug} />
    </SectionCard>
  )
}

function words(v: string[] | null): string {
  return v ? formatShellWords(v) : ''
}

function tryWords(text: string): { value: string[] | null; error: string | null } {
  if (!text.trim()) return { value: null, error: null }
  try {
    return { value: parseShellWords(text), error: null }
  } catch (err) {
    return { value: null, error: (err as Error).message }
  }
}

/**
 * The port an HTTP health check most likely belongs on: the first TCP port the proxy tunnels to (unless it is a
 * well-known non-HTTP one), else the likeliest HTTP port among the TCP rows, else the first TCP port, else 80. Never
 * simply the first row: the rows are sorted by port, so that is often SSH, DNS or a UDP port.
 */
function healthcheckHttpPort(ports: readonly PortSpec[]): number {
  const tcp = ports.filter((p) => p.protocol === 'tcp')
  return (
    tcp.find((p) => p.proxy.length > 0 && !NON_HTTP_PORTS[p.containerPort])?.containerPort ??
    suggestHttpPort(tcp.map((p) => ({ port: p.containerPort, protocol: p.protocol }))) ??
    tcp[0]?.containerPort ??
    80
  )
}

function DeploySection({ service, initial }: { service: ServiceDetail; initial: DeploySettings }) {
  const [d, setD] = useState<DeploySettings>(initial)
  const [cmd, setCmd] = useState(words(initial.command))
  const [entry, setEntry] = useState(words(initial.entrypoint))
  const [hcCmd, setHcCmd] = useState(
    initial.healthcheck.type === 'command' ? words(initial.healthcheck.command) : '',
  )
  const stage = useStage([d, cmd, entry, hcCmd])

  const c = tryWords(cmd)
  const e = tryWords(entry)
  const h = tryWords(hcCmd)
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
  const timeoutIssue = deployIssues(next).find((i) => i.field === 'healthTimeoutSeconds')
  const valid = readable && (hc.type !== 'command' || hc.command.length > 0) && !timeoutIssue
  // unreadable text is left out of next (a command that does not parse is null, like the image default): it is an
  // edit too. Settings saved before a rule are not: they show the rule's error, but nothing to stage until edited
  const dirty = !deepEqual(next, initial) || !readable
  const setHc = (type: Healthcheck['type']) =>
    setD({
      ...d,
      healthcheck:
        type === 'uptime'
          ? { type, seconds: 5 }
          : type === 'http'
            ? { type, port: healthcheckHttpPort(service.effective?.ports ?? []), path: '/' }
            : type === 'image'
              ? { type }
              : { type, command: [], intervalSeconds: 10 },
    })
  return (
    <SectionCard
      title="Deploy"
      description="How the container starts, restarts and proves it is healthy before it takes over."
      staged={isStaged(service, 'deploy')}
      dirty={dirty}
      valid={valid}
      pending={stage.isPending}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'deploy', value: next } })}
      onReset={() => {
        setD(initial)
        setCmd(words(initial.command))
        setEntry(words(initial.entrypoint))
        setHcCmd(initial.healthcheck.type === 'command' ? words(initial.healthcheck.command) : '')
      }}
    >
      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        <Field className="sm:col-span-2" data-invalid={!!c.error}>
          <FieldLabel htmlFor="dep-cmd">Start command</FieldLabel>
          <Input
            id="dep-cmd"
            className="font-mono"
            placeholder="(image default)"
            value={cmd}
            onChange={(ev) => setCmd(ev.target.value)}
          />
          <FieldDescription>
            Split like a shell, without a shell: quotes group words; $VARS are not expanded.
          </FieldDescription>
          {c.error && <FieldError>{c.error}</FieldError>}
        </Field>
        <Field data-invalid={!!e.error}>
          <FieldLabel htmlFor="dep-entry">Entrypoint</FieldLabel>
          <Input
            id="dep-entry"
            className="font-mono"
            placeholder="(image default)"
            value={entry}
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
        <Field>
          <FieldLabel htmlFor="dep-wd">Working directory</FieldLabel>
          <Input
            id="dep-wd"
            className="font-mono"
            placeholder="(image default)"
            value={d.workingDir}
            onChange={(ev) => setD({ ...d, workingDir: ev.target.value.trim() })}
          />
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
              onValueChange={(v) => setD({ ...d, maxRetries: v ?? 0 })}
            />
          </Field>
        )}
        <Field>
          <FieldLabel htmlFor="dep-stop">Stop timeout (seconds)</FieldLabel>
          <NumberInput
            id="dep-stop"
            value={d.stopTimeoutSeconds}
            onValueChange={(v) => setD({ ...d, stopTimeoutSeconds: v ?? 0 })}
          />
          <FieldDescription>Time to shut down cleanly before SIGKILL. Databases need it.</FieldDescription>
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
          <FieldContent>
            <FieldLabel htmlFor="dep-init">Init process</FieldLabel>
            <FieldDescription>
              Runs a tiny init as PID 1 that forwards signals and reaps zombies, for apps that are not built
              for PID 1.
            </FieldDescription>
          </FieldContent>
          <Switch id="dep-init" checked={d.init} onCheckedChange={(v) => setD({ ...d, init: v })} />
        </Field>

        <div className="space-y-3 rounded-lg border p-4 sm:col-span-2">
          <div className="flex flex-wrap items-center gap-3">
            <Label>Health check</Label>
            <Select value={d.healthcheck.type} onValueChange={(v) => setHc(v as Healthcheck['type'])}>
              <SelectTrigger size="sm" className="w-64">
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
                value={hc.port}
                onValueChange={(v) => setD({ ...d, healthcheck: { ...hc, port: v ?? Number.NaN } })}
              />
              <Input
                className="h-8 w-48 font-mono"
                value={hc.path}
                onChange={(ev) => setD({ ...d, healthcheck: { ...hc, path: ev.target.value || '/' } })}
              />
              answers 2xx or 3xx.
            </div>
          )}
          {hc.type === 'image' && (
            <p className="text-muted-foreground text-sm">Waits until Docker reports the container healthy.</p>
          )}
          {hc.type === 'command' && (
            <div className="grid gap-2">
              <Input
                className="font-mono"
                placeholder="pg_isready -U postgres"
                value={hcCmd}
                onChange={(ev) => setHcCmd(ev.target.value)}
                aria-invalid={!!h.error}
              />
              {h.error && <span className="text-destructive text-xs">{h.error}</span>}
              <div className="flex items-center gap-2 text-sm">
                Every
                <NumberInput
                  className="h-8 w-20"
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

function ResourcesSection({ service, initial }: { service: ServiceDetail; initial: Resources }) {
  const [r, setR] = useState<Resources>(initial)
  const stage = useStage(r)
  /** No number field holds invalid text (NaN), and every ulimit is valid. */
  const readable =
    Object.values(r).every((v) => typeof v !== 'number' || Number.isFinite(v)) && ulimitsValid(r.ulimits)
  const issues = resourceIssues(r)
  const valid = readable && issues.length === 0
  // sameSpec sees NaN (invalid text) as null: invalid text in an empty "No limit" field is an edit too. Settings
  // saved before a rule are not: they show the rule's error, but nothing to stage until edited
  const dirty = differs(service, { resources: r }) || !readable
  const num = (
    key: 'cpus' | 'memoryMb' | 'memoryReservationMb' | 'pidsLimit' | 'shmSizeMb',
    label: string,
    hint: string,
    integer = true,
  ) => {
    const issue = issues.find((i) => i.field === key)
    return (
      <Field data-invalid={!!issue}>
        <FieldLabel htmlFor={`res-${key}`}>{label}</FieldLabel>
        <NumberInput
          id={`res-${key}`}
          integer={integer}
          placeholder="No limit"
          value={r[key]}
          aria-invalid={!!issue}
          onValueChange={(v) => setR({ ...r, [key]: v })}
        />
        <FieldDescription>{hint}</FieldDescription>
        {issue && <FieldError>{issue.message}</FieldError>}
      </Field>
    )
  }
  return (
    <SectionCard
      title="Resources"
      description="CPU, memory and process limits apply live, without a restart. Removing one, and changing /dev/shm or ulimits, needs a restart."
      staged={isStaged(service, 'resources')}
      dirty={dirty}
      valid={valid}
      pending={stage.isPending}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'resources', value: r } })}
      onReset={() => setR(initial)}
    >
      <FieldGroup className="grid gap-4 sm:grid-cols-3">
        {num('cpus', 'CPU cores', 'e.g. 0.5 or 2', false)}
        {num('memoryMb', 'Memory limit (MB)', 'Killed (out of memory) above this')}
        {num('memoryReservationMb', 'Memory reservation (MB)', 'Soft limit under memory pressure')}
        {num('pidsLimit', 'Process limit', 'Stops fork bombs')}
        {num('shmSizeMb', '/dev/shm size (MB)', 'Default 64; Postgres and browsers may need more')}
        <Field orientation="horizontal" className="sm:col-span-3">
          <FieldContent>
            <FieldLabel htmlFor="res-swap">Allow swap</FieldLabel>
            <FieldDescription>
              Off: the memory limit is a hard limit. On: the container may also use swap.
            </FieldDescription>
          </FieldContent>
          <Switch id="res-swap" checked={r.allowSwap} onCheckedChange={(v) => setR({ ...r, allowSwap: v })} />
        </Field>
        <FieldSet className="gap-2 sm:col-span-3">
          <FieldLegend variant="label" className="mb-0">
            Ulimits
          </FieldLegend>
          <FieldDescription>
            Limits inside the container, as <Code>docker run --ulimit</Code> sets them, such as open files
            (nofile) or locked memory (memlock).
          </FieldDescription>
          <UlimitsEditor ulimits={r.ulimits} onChange={(ulimits) => setR({ ...r, ulimits })} />
        </FieldSet>
      </FieldGroup>
    </SectionCard>
  )
}

const lines = (v: string) =>
  v
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

function kv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const l of lines(text)) {
    const i = l.indexOf('=')
    if (i > 0) out[l.slice(0, i).trim()] = l.slice(i + 1).trim()
    else out[l] = ''
  }
  return out
}

const kvText = (r: Record<string, string>) =>
  Object.entries(r)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')

/** tmpfs lines are "path" or "path:size in MB". Lines in any other form are returned as invalid, never guessed. */
function parseTmpfs(text: string): { value: Advanced['tmpfs']; invalid: string[] } {
  const value: Advanced['tmpfs'] = []
  const invalid: string[] = []
  for (const l of lines(text)) {
    const m = /^([^:]+?)\s*(?::\s*(\d+))?$/.exec(l)
    const sizeMb = m?.[2] === undefined ? null : Number(m[2])
    if (!m?.[1] || (sizeMb !== null && !(Number.isSafeInteger(sizeMb) && sizeMb > 0))) invalid.push(l)
    else value.push({ target: m[1], sizeMb })
  }
  return { value, invalid }
}

function AdvancedSection({ service, initial }: { service: ServiceDetail; initial: Advanced }) {
  const [privileged, setPrivileged] = useState(initial.privileged)
  const [capAdd, setCapAdd] = useState(initial.capAdd.join(', '))
  const [capDrop, setCapDrop] = useState(initial.capDrop.join(', '))
  const [devices, setDevices] = useState(
    initial.devices.map((d) => `${d.hostPath}:${d.containerPath}:${d.permissions}`).join('\n'),
  )
  const [hosts, setHosts] = useState(initial.extraHosts.join('\n'))
  const [tmpfs, setTmpfs] = useState(
    initial.tmpfs.map((t) => (t.sizeMb ? `${t.target}:${t.sizeMb}` : t.target)).join('\n'),
  )
  const [sysctls, setSysctls] = useState(kvText(initial.sysctls))
  const [labels, setLabels] = useState(kvText(initial.labels))
  const stage = useStage([privileged, capAdd, capDrop, devices, hosts, tmpfs, sysctls, labels])

  const caps = (s: string) =>
    s
      .split(/[\s,]+/)
      .map((c) => c.trim().toUpperCase())
      .filter(Boolean)
  const tmpfsLines = parseTmpfs(tmpfs)
  const next: Advanced = {
    privileged,
    capAdd: caps(capAdd),
    capDrop: caps(capDrop),
    devices: lines(devices).map((l) => {
      const [hostPath = '', containerPath, permissions] = l.split(':')
      return { hostPath, containerPath: containerPath || hostPath, permissions: permissions || 'rwm' }
    }),
    extraHosts: lines(hosts),
    tmpfs: tmpfsLines.value,
    sysctls: kv(sysctls),
    labels: kv(labels),
  }
  const valid = tmpfsLines.invalid.length === 0
  // invalid lines are left out of next: they still count as an edit
  const dirty = !deepEqual(next, initial) || !valid
  const reset = () => {
    setPrivileged(initial.privileged)
    setCapAdd(initial.capAdd.join(', '))
    setCapDrop(initial.capDrop.join(', '))
    setDevices(initial.devices.map((d) => `${d.hostPath}:${d.containerPath}:${d.permissions}`).join('\n'))
    setHosts(initial.extraHosts.join('\n'))
    setTmpfs(initial.tmpfs.map((t) => (t.sizeMb ? `${t.target}:${t.sizeMb}` : t.target)).join('\n'))
    setSysctls(kvText(initial.sysctls))
    setLabels(kvText(initial.labels))
  }
  const area = (
    id: string,
    label: string,
    value: string,
    set: (v: string) => void,
    placeholder: string,
    hint?: string,
    error?: string,
  ) => (
    <Field data-invalid={!!error}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Textarea
        id={id}
        rows={2}
        className="font-mono text-[13px]"
        placeholder={placeholder}
        value={value}
        aria-invalid={!!error}
        onChange={(e) => set(e.target.value)}
      />
      {hint && <FieldDescription>{hint}</FieldDescription>}
      {error && <FieldError className="whitespace-pre-line">{error}</FieldError>}
    </Field>
  )
  return (
    <SectionCard
      title="Advanced"
      description="Low-level container options. Most services need none of these."
      staged={isStaged(service, 'advanced')}
      dirty={dirty}
      valid={valid}
      pending={stage.isPending}
      error={stage.error ? errorMessage(stage.error) : null}
      onSave={() => stage.mutate({ id: service.id, change: { section: 'advanced', value: next } })}
      onReset={reset}
    >
      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        <Field orientation="horizontal" className="sm:col-span-2">
          <FieldContent>
            <FieldLabel htmlFor="adv-priv">Privileged</FieldLabel>
            <FieldDescription>
              Full access to the host's devices and kernel. Avoid unless the image's docs require it.
            </FieldDescription>
          </FieldContent>
          <Switch id="adv-priv" checked={privileged} onCheckedChange={setPrivileged} />
        </Field>
        <Field>
          <FieldLabel htmlFor="adv-capadd">Add capabilities</FieldLabel>
          <Input
            id="adv-capadd"
            className="font-mono"
            placeholder="NET_ADMIN, SYS_TIME"
            value={capAdd}
            onChange={(e) => setCapAdd(e.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="adv-capdrop">Drop capabilities</FieldLabel>
          <Input
            id="adv-capdrop"
            className="font-mono"
            placeholder="ALL"
            value={capDrop}
            onChange={(e) => setCapDrop(e.target.value)}
          />
        </Field>
        {area(
          'adv-dev',
          'Devices',
          devices,
          setDevices,
          '/dev/dri:/dev/dri:rwm',
          'One per line: host path[:container path[:permissions]]',
        )}
        {area(
          'adv-hosts',
          'Extra hosts',
          hosts,
          setHosts,
          'host.docker.internal:host-gateway',
          'One per line: name:ip',
        )}
        {area(
          'adv-tmpfs',
          'tmpfs mounts',
          tmpfs,
          setTmpfs,
          '/tmp:64',
          'One per line: path[:size in MB]',
          valid ? undefined : `Use path or path:size in whole MB, not:\n${tmpfsLines.invalid.join('\n')}`,
        )}
        {area('adv-sysctl', 'Sysctls', sysctls, setSysctls, 'net.ipv4.ip_forward=1')}
        {area(
          'adv-labels',
          'Labels',
          labels,
          setLabels,
          'com.example.team=home',
          'Docker labels; space-station.* is reserved',
        )}
      </FieldGroup>
    </SectionCard>
  )
}

function DangerZone({ service, onDeleted }: { service: ServiceDetail; onDeleted: () => void }) {
  const [open, setOpen] = useState(false)
  const [withVolumes, setWithVolumes] = useState(false)
  const stageDelete = useMutation(
    trpc.services.stageDelete.mutationOptions({
      onSuccess: () => {
        setOpen(false)
        toast.success(service.isNew ? 'Service removed' : 'Deletion staged', {
          description: service.isNew ? undefined : 'Deploy the staged changes to remove it.',
        })
        onDeleted()
      },
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const unstage = useMutation(
    trpc.services.unstageDelete.mutationOptions({ onError: (e) => toast.error(errorMessage(e)) }),
  )
  const start = useMutation(
    trpc.services.start.mutationOptions({ onError: (e) => toast.error(errorMessage(e)) }),
  )
  const stop = useMutation(
    trpc.services.stop.mutationOptions({ onError: (e) => toast.error(errorMessage(e)) }),
  )
  const running = service.desiredState === 'running' && !!service.activeDeployment
  // Deleting the service removes the volumes its applied settings mount, not a staged edit's: a volume only staged
  // never held data, and one a staged edit unmounts still does
  const appliedVolumes = [
    ...new Set((service.spec?.mounts ?? []).flatMap((m) => (m.type === 'volume' ? [m.volume] : []))),
  ]
  // the dialog offers to delete the volumes only for these; a choice made earlier is never sent unseen
  const offerVolumes = !service.isNew && appliedVolumes.length > 0
  return (
    <section className="rounded-xl border border-destructive/30">
      <header className="px-5 pt-4">
        <h3 className="font-medium text-destructive">Danger zone</h3>
      </header>
      <div className="divide-y px-5 py-2">
        {service.activeDeployment && (
          <div className="flex items-center gap-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="font-medium text-sm">{running ? 'Stop the service' : 'Start the service'}</div>
              <div className="text-muted-foreground text-xs">
                {running
                  ? 'Stops the container now. It stays stopped across reboots until started.'
                  : 'Starts the active deployment again.'}
              </div>
            </div>
            {running ? (
              <Button
                variant="outline"
                size="sm"
                disabled={stop.isPending}
                onClick={() => stop.mutate({ id: service.id })}
              >
                {stop.isPending ? <Spinner /> : <Square />}
                Stop
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled={start.isPending}
                onClick={() => start.mutate({ id: service.id })}
              >
                {start.isPending ? <Spinner /> : <Play />}
                Start
              </Button>
            )}
          </div>
        )}
        <div className="flex items-center gap-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="font-medium text-sm">Delete service</div>
            <div className="text-muted-foreground text-xs">
              {service.pendingDelete
                ? 'Deletion is staged.'
                : 'Staged like any change. Removes its containers and subdomains; volumes are kept unless you choose otherwise.'}
            </div>
          </div>
          {service.pendingDelete ? (
            <Button
              variant="outline"
              size="sm"
              disabled={unstage.isPending}
              onClick={() => unstage.mutate({ id: service.id })}
            >
              <Check />
              Keep service
            </Button>
          ) : (
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                // every opening starts with the volumes kept
                setWithVolumes(false)
                setOpen(true)
              }}
            >
              <Trash2 />
              Delete…
            </Button>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`Delete ${service.name}?`}
        description={
          service.isNew ? (
            <p>The service was never deployed; it is removed right away.</p>
          ) : (
            <p>The deletion is staged. Nothing stops until you deploy the staged changes.</p>
          )
        }
        typeToConfirm={service.slug}
        confirmLabel={service.isNew ? 'Remove' : 'Stage deletion'}
        pending={stageDelete.isPending}
        onConfirm={(typed) =>
          stageDelete.mutate({ id: service.id, withVolumes: offerVolumes && withVolumes, confirm: typed })
        }
      >
        {offerVolumes && (
          <label className="flex items-start gap-2.5 rounded-lg border border-destructive/30 p-3 text-sm">
            <Checkbox
              className="mt-0.5"
              checked={withVolumes}
              onCheckedChange={(v) => setWithVolumes(v === true)}
            />
            <span>
              Also delete its volumes
              <span className="block font-mono text-xs">
                {appliedVolumes.map((v) => `${service.projectSlug}_${v}`).join(', ')}
              </span>
              <span className="block text-muted-foreground text-xs">
                The data in them is gone for good. A volume another service also mounts is kept.
              </span>
            </span>
          </label>
        )}
      </ConfirmDialog>
    </section>
  )
}
