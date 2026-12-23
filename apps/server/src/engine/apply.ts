import {
  chooseStrategy,
  type DeployStrategy,
  dependencyGraph,
  dependencyLoop,
  dependencyProblems,
  describeMount,
  describeNewService,
  diffSpecs,
  diffVariables,
  gpuWarnings,
  hasGpus,
  hasReferences,
  hostnameFor,
  type Mount,
  mountHasTemplates,
  mountLabel,
  type ResolvedTemplates,
  type ServiceSpec,
  type SpecChange,
  type SpecWarning,
  serviceSpecSchema,
  specHasTemplates,
  specWarnings,
  type WarningContext,
} from '@space-station/shared'
import type { App } from '#/app.ts'
import { liveDeployment } from '#/core/domains.ts'
import {
  domainNames,
  mountResolver,
  type ProjectInputs,
  projectInputs,
  type ResolvedService,
  resolvedImageRef,
  resolveEnv,
  secretTexts,
} from '#/core/env.ts'
import { externalHostnames } from '#/core/external-routes.ts'
import { globalsChangedSince } from '#/core/global-vars.ts'
import {
  type DeploymentRow,
  deploymentEnv,
  deploymentSettings,
  deploymentSpec,
  getDeployment,
  getProject,
  getService,
  listAllServices,
  listServices,
  type Project,
  readServices,
  type Service,
  saveSpec,
} from '#/core/records.ts'
import { storeVars } from '#/core/specs.ts'
import { mountedVolumes, type ResourceUse, usage } from '#/core/usage.ts'
import { audit } from '#/db/audit.ts'
import { type HostLimits, type HostResources, hostGpus, hostLimits, hostResources } from '#/docker/host.ts'
import { recordSecretNames } from './image-tracking.ts'
import { withProjectLocks } from './locks.ts'
import { hostPortConflicts, type PortCheck } from './ports.ts'

export interface StagedItem {
  kind: 'create' | 'update' | 'delete' | 'redeploy'
  serviceId: string
  slug: string
  name: string
  /** The diff; for a create, what the service is created with (all 'added'). */
  changes: SpecChange[]
  /**
   * Predicted like the engine does, from the diff and the cached state of the running container; null without one
   * (a first container). The engine decides for real after pulling (a re-pushed tag means a new container).
   */
  strategy: DeployStrategy | null
  warnings: SpecWarning[]
  errors: string[]
  withVolumes?: boolean
  /**
   * The service is stopped (Stop was clicked). Deploying its own edits starts it; a redeploy it gets because of edits
   * elsewhere leaves it stopped, with a new container that runs once it is started.
   */
  stopped?: boolean
}

export interface StagedSummary {
  items: StagedItem[]
  shared: SpecChange[]
  /** Problems not tied to one service. */
  errors: string[]
  /**
   * Problems that do not block the apply: the variables of a service the apply leaves alone that did not resolve
   * before anything was staged either (after a rollback to settings that reference a variable removed since).
   */
  warnings: string[]
  /**
   * Number of staged edits, counting a new service and a service to redeploy as one each: what the staged-changes
   * bar and pill, the command palette and the review's Deploy button show.
   */
  count: number
}

/** What an apply's audit entry lists: each staged item, then the shared variables when they changed. */
export function applyAuditDetail(summary: Pick<StagedSummary, 'items' | 'shared'>): string {
  return [
    ...summary.items.map((i) => `${i.kind} ${i.slug}`),
    ...(summary.shared.length ? ['shared variables'] : []),
  ].join(', ')
}

/** The commit of a GitHub build is only known when the deploy runs: never a reason to redeploy. */
const UNTRACKED_ENV = new Set(['SPACE_STATION_GIT_SHA'])

/** The variables whose values differ between two resolved environments, for the review and the rollback preview. */
export function changedEnvKeys(a: Record<string, string>, b: Record<string, string>): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((k) => !UNTRACKED_ENV.has(k) && a[k] !== b[k])
    .sort()
}

/** What an entry says instead of a value it must not show. */
const RESOLVED_CHANGES = 'resolved value changes'

/** A variable whose resolved value changes (shared or referenced variables, builtins); the value stays masked. */
function resolvedChange(key: string): SpecChange {
  return {
    section: 'variables',
    label: key,
    kind: 'changed',
    before: null,
    after: RESOLVED_CHANGES,
    impact: 'restart',
    secret: true,
  }
}

/**
 * What changes in a service's image name and mounts through their `${{…}}` references, against what deployment `dep`
 * resolved them to: an entry for the image, and one per mount, whose text as written is the deployment's but whose
 * resolved value differs (an edit of the text itself is the settings diff's). `written`: the settings, as written;
 * `templates`: what they resolve to now; `secret`: which texts reach a secret (secretTexts), whose entry has no value,
 * as a variable's has none. What does not resolve is no entry: the service's errors say it. Settings without
 * references have none, so the deployment's are not opened then.
 */
function templateChanges(
  app: App,
  dep: DeploymentRow,
  written: ServiceSpec,
  templates: ResolvedTemplates,
  secret: (text: string) => boolean,
): SpecChange[] {
  if (!specHasTemplates(written)) return []
  let thenWritten: ServiceSpec
  let then: ServiceSpec
  try {
    thenWritten = deploymentSettings(app, dep)
    then = deploymentSpec(app, dep)
  } catch {
    return []
  }
  const out: SpecChange[] = []
  /** What the entry of these written texts shows; asked only for a difference, as it reads the project's variables. */
  const values = (texts: string[], before: string | null, after: string | null) =>
    texts.some(secret) ? { before: null, after: RESOLVED_CHANGES, secret: true } : { before, after }
  if (
    written.source.type === 'image' &&
    thenWritten.source.type === 'image' &&
    written.source.image === thenWritten.source.image &&
    hasReferences(written.source.image) &&
    templates.image !== null &&
    !hasReferences(templates.image)
  ) {
    const next = resolvedImageRef(templates.image)
    if (next !== dep.image_ref)
      out.push({
        section: 'source',
        label: 'Image',
        kind: 'changed',
        ...values([written.source.image], dep.image_ref, next),
        impact: 'restart',
      })
  }
  const deployed = new Map(thenWritten.mounts.map((m, i) => [JSON.stringify(m), then.mounts[i]]))
  written.mounts.forEach((m, i) => {
    const now = templates.mounts[i]
    if (!mountHasTemplates(m) || !now || mountHasTemplates(now)) return
    const was = deployed.get(JSON.stringify(m))
    if (!was || JSON.stringify(was) === JSON.stringify(now)) return
    out.push({
      section: 'mounts',
      label: mountLabel(m),
      kind: 'changed',
      ...values(
        [m.type === 'volume' ? m.volume : m.source, m.target],
        describeMount(was),
        describeMount(now),
      ),
      impact: 'restart',
    })
  })
  return out
}

/** The resolved image names and mounts of two resolutions are the same. */
const sameTemplates = (a: ResolvedTemplates, b: ResolvedTemplates): boolean =>
  a.image === b.image && JSON.stringify(a.mounts) === JSON.stringify(b.mounts)

/**
 * The settings, as written, that the service's running container was deployed with, which a deploy is compared with to
 * tell a live update: after a failed deploy they are not the applied ones. The applied ones without a running
 * deployment, or when its snapshot cannot be read (the engine fails that deploy, and says why).
 */
function runningSettings(app: App, s: Service): ServiceSpec | null {
  const active = s.activeDeploymentId ? getDeployment(app, s.activeDeploymentId) : null
  try {
    return active ? deploymentSettings(app, active) : s.spec
  } catch {
    return s.spec
  }
}

/**
 * The strategy of a deploy of `next`, predicted the way the engine picks it, from the cached state of the running
 * container (no Docker call): without an active deployment the deploy creates the first container (null, nothing to
 * show); a live update needs the previous container, and starting first a running one whose own settings (those of
 * the active deployment: after a failed deploy, not the applied spec's) hold no devices.
 */
function predictStrategy(
  app: App,
  s: Service,
  needsNewContainer: boolean,
  next: ServiceSpec,
): DeployStrategy | null {
  if (!s.activeDeploymentId) return null
  const container = app.engine.status(s).container
  if (!container) return 'recreate'
  let prev: ServiceSpec | null = s.spec
  try {
    prev = liveDeployment(app, s)?.spec ?? s.spec
  } catch {
    // an unreadable snapshot: the engine fails that deploy, and says why
  }
  const strategy = chooseStrategy(needsNewContainer, next, prev)
  return strategy === 'start-first' && container.state !== 'running' ? 'recreate' : strategy
}

/**
 * The services a deploy of the project redeploys although they have no staged edit of their own, with what changes:
 * the variables whose resolved value changes (their env, resolved with everything staged, differs from the one their
 * latest deployment got), and the image name or mounts whose references resolve to something else than it deployed,
 * because of staged edits elsewhere (shared variables, a referenced service), a server-wide variable saved since, or a
 * rollback of a service they reference. No Docker calls: the projects list counts them too.
 * - The latest deployment, not the running one: a deploy of the applied spec that failed or is still running is not
 *   re-run by every unrelated apply. Its commit is the one SPACE_STATION_GIT_SHA resolves to (references to it
 *   included), so a GitHub build of a newer commit, or one whose commit is not known yet, is no difference either.
 * - A rollback deploys an older snapshot's resolved values on purpose: until the service is deployed again, it is
 *   redeployed only when the staged edits change what it resolves to, or a server-wide variable it reaches changed
 *   after it ran, and then every value that differs from what the rollback deployed is listed (the redeploy replaces
 *   the restored values too).
 * `inputs`: the project's resolve inputs, when the caller has them.
 */
export function derivedRedeploys(
  app: App,
  project: Project,
  services: readonly Service[],
  inputs: ProjectInputs = projectInputs(app, project, services),
): Map<string, SpecChange[]> {
  const out = new Map<string, SpecChange[]>()
  for (const s of services) {
    if (s.pendingDelete || s.draft || !s.spec || !s.activeDeploymentId) continue
    const latest = app.db.get<DeploymentRow>(
      'SELECT * FROM deployments WHERE service_id = :s ORDER BY seq DESC LIMIT 1',
      { s: s.id },
    )
    if (!latest) continue
    const { source } = s.spec
    let changes: SpecChange[]
    try {
      const deployed = deploymentEnv(app, latest)
      // the commit that env was resolved with (its git_sha can still be unset): none while it was not known yet
      const gitSha = source.type === 'github' ? (deployed.SPACE_STATION_GIT_SHA ?? '') : undefined
      const resolve = (staged: boolean) =>
        resolveEnv(app, project, services, s.slug, { staged, gitSha, inputs })
      const staged = resolve(true)
      const applied = latest.trigger === 'rollback' ? resolve(false) : null
      // server-wide variables are not staged, so the staged and applied resolutions share them: a rollback is
      // redeployed after one it reaches changed since it ran, as a staged edit there would
      changes =
        applied &&
        changedEnvKeys(applied.env, staged.env).length === 0 &&
        sameTemplates(applied.templates, staged.templates) &&
        !globalsChangedSince(app, staged.dependsOn.global, latest.created_at)
          ? []
          : [
              ...changedEnvKeys(deployed, staged.env).map(resolvedChange),
              ...templateChanges(
                app,
                latest,
                s.spec,
                staged.templates,
                secretTexts(app, project, s.slug, services, inputs),
              ),
            ]
    } catch {
      // stagedSummary reports what does not resolve; a deployment that cannot be read (one broken row must not break
      // the projects list) has nothing to compare with
      continue
    }
    if (changes.length) out.set(s.id, changes)
  }
  return out
}

/** What resourceChecks measures limits against; null what Docker does not say. */
interface HostChecks {
  size: HostResources | null
  kernel: HostLimits | null
}

/**
 * The server's size and the limits its kernel has, asked only when one of the specs has a limit they are about, and
 * once for all of them, not once per service: while Docker does not answer, each asking waits out the deadline (a
 * failure is not kept), under the project's lock in an apply.
 */
async function hostChecks(app: App, specs: readonly ServiceSpec[]): Promise<HostChecks> {
  const limited = specs.some(
    ({ resources: r }) =>
      r.cpus !== null || r.memoryMb !== null || r.memoryReservationMb !== null || r.pidsLimit !== null,
  )
  if (!limited) return { size: null, kernel: null }
  const [size, kernel] = await Promise.all([hostResources(app), hostLimits(app)])
  return { size, kernel }
}

/**
 * What the server (`host`, hostChecks) allows in a service's resources; the schema cannot know how big it is or what
 * its kernel has. Docker refuses a CPU limit above the server's CPU count, at create and at a live update: an error.
 * It takes a memory limit or reservation above the server's memory, which then holds nothing back, and leaves out a
 * limit the kernel does not have: warnings. Nothing while Docker does not say (null): a check that cannot run is no
 * reason to refuse a change.
 */
function resourceChecks(
  spec: ServiceSpec,
  { size, kernel }: HostChecks,
): { errors: string[]; warnings: string[] } {
  const { cpus, memoryMb, memoryReservationMb, allowSwap, pidsLimit } = spec.resources
  const out = { errors: [] as string[], warnings: [] as string[] }
  if (size && cpus !== null && cpus > size.cpus)
    out.errors.push(`CPU limit ${cpus} is above the ${size.cpus} CPUs of this server`)
  const missing = (what: string, kind: string) =>
    out.warnings.push(`${what}: this server's kernel does not support ${kind} limits`)
  // Docker's MB are MiB, as the spec's
  const hostMb = size ? Math.floor(size.memoryBytes / 2 ** 20) : Number.POSITIVE_INFINITY
  if (memoryMb !== null) {
    if (kernel?.memory === false) missing(`Memory limit ${memoryMb} MB has no effect`, 'memory')
    else if (memoryMb > hostMb)
      out.warnings.push(
        `Memory limit ${memoryMb} MB is above the ${hostMb} MB of memory of this server: the container can use all of it`,
      )
    else if (kernel?.swap === false && !allowSwap)
      missing('The container can use swap on top of its memory limit', 'swap')
  }
  if (memoryReservationMb !== null) {
    if (kernel?.memory === false)
      missing(`Memory reservation ${memoryReservationMb} MB has no effect`, 'memory')
    else if (memoryReservationMb > hostMb)
      out.warnings.push(
        `Memory reservation ${memoryReservationMb} MB is above the ${hostMb} MB of memory of this server`,
      )
  }
  if (pidsLimit !== null && kernel?.pids === false)
    missing(`Process limit ${pidsLimit} has no effect`, 'process')
  return out
}

export interface PlannedSpec {
  service: Service
  /** What it runs once deployed. */
  spec: ServiceSpec
}

export interface CrossServiceCheck {
  /** Per planned service id. */
  problems: Map<string, string[]>
  /** What could not be checked, per planned service id (Docker did not answer); in problems when strict. */
  warnings: Map<string, string[]>
  handoffs: PortCheck['handoffs']
}

/**
 * What keeps the planned specs of a project's services from running next to every other service, in every project:
 * host ports, hostnames (Caddy keeps only the first route of a hostname; the panel's own is taken) and shared
 * networks. Every other service keeps what its applied spec and its running deployment use until its own project is
 * applied (a staged delete or edit there included), and its staged edit claims what it moves to. `removed`: services
 * of this project deleted before the planned ones deploy (an apply's staged deletes). `strict`: what could not be
 * checked is a problem (an apply), not a warning.
 */
export async function crossServiceProblems(
  app: App,
  project: Project,
  planned: readonly PlannedSpec[],
  opts: { removed?: ReadonlySet<string>; strict?: boolean; domains?: ReadonlyMap<string, string> } = {},
): Promise<CrossServiceCheck> {
  const domains = opts.domains ?? domainNames(app)
  const removed = opts.removed ?? new Set<string>()
  const plannedIds = new Set(planned.map((p) => p.service.id))
  const others = listAllServices(app).filter((s) => !plannedIds.has(s.id) && !removed.has(s.id))
  const problems = new Map<string, string[]>()
  const add = (id: string, msg: string) => problems.set(id, [...(problems.get(id) ?? []), msg])

  const ports = await hostPortConflicts(
    app,
    planned.map(({ service: s, spec }) => ({ id: s.id, label: s.slug, spec, previous: s.spec })),
    others.flatMap((s) => [
      ...(s.spec ? [{ id: s.id, label: s.slug, spec: s.spec }] : []),
      ...(s.draft && !s.pendingDelete ? [{ id: s.id, label: `${s.slug} (staged)`, spec: s.draft }] : []),
    ]),
    { removed, strict: opts.strict },
  )
  for (const [id, msgs] of ports.problems) for (const m of msgs) add(id, m)

  // Each hostname goes to one service and one port (Caddy keeps only the first route of a hostname). Owners are
  // keyed by service id, so a clash is found whatever the creation order, and also when two projects use a slug.
  const projectSlugs = new Map(
    app.db.all<{ id: string; slug: string }>('SELECT id, slug FROM projects').map((p) => [p.id, p.slug]),
  )
  const owners = new Map<string, { id: string; port: number; label: string }>()
  const routesOf = (spec: ServiceSpec | null) =>
    (spec?.routes ?? []).map((r) => {
      const domain = domains.get(r.domainId)
      return { port: r.containerPort, host: domain ? hostnameFor(r.subdomain, domain) : null }
    })
  // Like host ports: Caddy routes what the active deployments serve, so every other service keeps the hostnames of
  // its running deployment and of its applied spec until its own project is applied (a staged delete or edit there
  // included), and its staged edit claims the hostnames it adds. This project's staged deletes free theirs.
  const claim = (s: Service, spec: ServiceSpec | null, label: string) => {
    for (const { port, host } of routesOf(spec))
      if (host && !owners.has(host)) owners.set(host, { id: s.id, port, label })
  }
  for (const s of others) {
    const label = `${projectSlugs.get(s.projectId) ?? '?'}/${s.slug}`
    claim(s, s.spec, label)
    // after a failed deploy of a spec without it
    let live: ServiceSpec | null = null
    try {
      live = liveDeployment(app, s)?.spec ?? null
    } catch (err) {
      // one broken row must not block the other services, those of other projects included: what its applied and its
      // staged settings say still counts. Logged by an apply, not by every look at the review.
      if (opts.strict)
        app.log.warn({ err, service: label }, 'checked without the hostnames a service serves now')
    }
    claim(s, live, `${label}, whose running deployment still serves it`)
    if (!s.pendingDelete) claim(s, s.draft, `${label} (staged)`)
  }
  const panelRoute = app.settings.get('panelRoute')
  const panelDomain = panelRoute ? domains.get(panelRoute.domainId) : undefined
  const panelHost = panelRoute && panelDomain ? hostnameFor(panelRoute.subdomain, panelDomain) : null
  const lanHosts = externalHostnames(app, domains)
  for (const { service: s, spec } of planned) {
    const said = new Set<string>()
    const problem = (msg: string) => {
      if (!said.has(msg)) add(s.id, msg)
      said.add(msg)
    }
    for (const { port, host } of routesOf(spec)) {
      if (!host) {
        problem('An HTTP address uses a domain that was removed')
        continue
      }
      if (host === panelHost) problem(`${host} is Space station's own hostname`)
      const lan = lanHosts.get(host)
      if (lan) problem(`${host} is a LAN host that goes to ${lan} (Domains → LAN hosts)`)
      const owner = owners.get(host)
      if (!owner) owners.set(host, { id: s.id, port, label: `${project.slug}/${s.slug}` })
      else if (owner.id !== s.id) problem(`${host} is already used by ${owner.label}`)
      else if (owner.port !== port) problem(`${host} is proxied to two ports (${owner.port} and ${port})`)
    }
  }

  const networks = new Set(app.db.all<{ slug: string }>('SELECT slug FROM networks').map((n) => n.slug))
  for (const { service: s, spec } of planned)
    for (const n of spec.networking.shared)
      if (!networks.has(n)) add(s.id, `Shared network ${n} does not exist`)
  return { problems, warnings: ports.warnings, handoffs: ports.handoffs }
}

/**
 * Everything staged in a project, with the diff, predicted impact and validation problems of each item. `forApply`:
 * what could not be checked (Docker did not answer) is a problem rather than a warning.
 */
export async function stagedSummary(
  app: App,
  project: Project,
  opts: { forApply?: boolean } = {},
): Promise<StagedSummary> {
  return (await summarize(app, project, opts)).summary
}

/** stagedSummary, and the host ports that move between the services it deploys (applyStaged orders by them). */
async function summarize(
  app: App,
  project: Project,
  opts: { forApply?: boolean },
): Promise<{ summary: StagedSummary; handoffs: PortCheck['handoffs'] }> {
  const services = listServices(app, project.id)
  const domains = domainNames(app)
  const domainName = (id: string) => domains.get(id)
  const inputs = projectInputs(app, project, services, domains)
  const items: StagedItem[] = []
  const errors: string[] = []
  const warnings: string[] = []
  /** Entries derived from the resolved env rather than edited by the user: not counted as staged edits. */
  const derived = new Set<SpecChange>()
  // a host port without an IP binds to the server LAN IP, or to every interface while none is set
  const lan = { serverLanIp: app.settings.get('serverLanIp') }
  /** Warnings that come from the current settings, not from the spec: shown even when the spec doesn't change. */
  const settingsWarnings = (spec: ServiceSpec): SpecWarning[] => {
    const plain = new Set(specWarnings(spec).map((w) => w.message))
    return specWarnings(spec, lan).filter((w) => !plain.has(w.message))
  }

  const after = (s: Service): ServiceSpec | null => (s.pendingDelete ? null : (s.draft ?? s.spec))
  // by the names and paths Docker sees: one with references as it resolves, applied or with everything staged
  const resolveMounts = mountResolver(app)
  /**
   * The mounts of a service as Docker sees them, each with what a warning calls its volume or host folder: the name
   * or path, or the text as written when its references reach a secret, as everywhere in the review.
   */
  const namedMounts = (s: Service, spec: ServiceSpec, staged: boolean): Map<Mount, string> => {
    const secret = secretTexts(app, project, s.slug, services, inputs)
    const source = (m: Mount) => (m.type === 'volume' ? m.volume : m.source)
    return new Map(
      spec.mounts.flatMap((written): [Mount, string][] => {
        const seen = resolveMounts(s, { ...spec, mounts: [written] }, staged)?.mounts[0]
        return seen ? [[seen, source(secret(source(written)) ? written : seen)]] : []
      }),
    )
  }
  /** The risky settings, a host folder with references among them as it resolves (the Docker socket, a system folder). */
  const risks = (s: Service, spec: ServiceSpec, staged: boolean, ctx: WarningContext = {}): SpecWarning[] => {
    const mounts = namedMounts(s, spec, staged)
    return specWarnings({ ...spec, mounts: [...mounts.keys()] }, { ...ctx, mountNames: mounts })
  }
  /** Deployed, then stopped by the user. */
  const stopped = (s: Service): boolean => !!s.activeDeploymentId && s.desiredState === 'stopped'

  for (const s of services) {
    if (s.pendingDelete) {
      items.push({
        kind: 'delete',
        serviceId: s.id,
        slug: s.slug,
        name: s.name,
        changes: [
          {
            section: 'service',
            label:
              s.pendingDelete === 2 ? 'Delete service and its volumes' : 'Delete service (volumes are kept)',
            kind: 'removed',
            before: s.name,
            after: null,
            impact: 'restart',
          },
        ],
        strategy: null,
        warnings: [],
        errors: [],
        withVolumes: s.pendingDelete === 2,
      })
      continue
    }
    if (s.draft) {
      // a new service lists what it is created with: its ports, mounts, variables (counted), resources…
      const changes = s.spec
        ? diffSpecs(s.spec, s.draft, { domainName })
        : describeNewService(s.draft, { domainName })
      // warnings the applied spec already had are not repeated; those that depend on the settings always are
      const before = new Set(s.spec ? risks(s, s.spec, false).map((w) => w.message) : [])
      items.push({
        kind: s.spec ? 'update' : 'create',
        serviceId: s.id,
        slug: s.slug,
        name: s.name,
        changes,
        // against what runs: the listed changes are against the applied settings, whose deploy may have failed
        strategy: s.spec
          ? predictStrategy(
              app,
              s,
              diffSpecs(runningSettings(app, s), s.draft).some((c) => c.impact === 'restart'),
              s.draft,
            )
          : null,
        warnings: risks(s, s.draft, true, lan).filter((w) => !before.has(w.message)),
        errors: [],
        ...(stopped(s) ? { stopped: true } : {}),
      })
    }
  }

  const shared = project.sharedDraft ? diffVariables(project.shared, project.sharedDraft) : []

  // Variable resolution with everything staged applied: catches missing/circular references, and finds services
  // whose resolved env changes because of shared variables or another service's variables.
  const redeploys = derivedRedeploys(app, project, services, inputs)
  /**
   * The services of the project each one references or depends on, with everything staged: its deploy waits for
   * theirs.
   */
  const references = new Map<string, Set<string>>()
  for (const s of services) {
    const spec = after(s)
    if (!spec) continue
    let item = items.find((i) => i.serviceId === s.id)
    const derivedChanges = item ? undefined : redeploys.get(s.id)
    if (derivedChanges) {
      item = {
        kind: 'redeploy',
        serviceId: s.id,
        slug: s.slug,
        name: s.name,
        changes: derivedChanges,
        // a stopped service stays stopped: its old container is not running to start next to
        strategy: stopped(s) ? 'recreate' : predictStrategy(app, s, true, spec),
        warnings: settingsWarnings(spec),
        errors: [],
        ...(stopped(s) ? { stopped: true } : {}),
      }
      items.push(item)
    }
    /** What does not resolve: with everything staged, or (`staged` false) with what is applied. */
    const resolution = (staged: boolean): { r?: ResolvedService; problems: string[] } => {
      try {
        const r = resolveEnv(app, project, services, s.slug, { staged, inputs })
        return { r, problems: r.errors.map((e) => `${e.key}: ${e.message}`) }
      } catch (err) {
        return { problems: [`Cannot resolve the variables: ${(err as Error).message}`] }
      }
    }
    const { r, problems } = resolution(true)
    if (problems.length) {
      if (item) item.errors.push(...problems)
      else if (s.activeDeploymentId) {
        // The apply leaves this service alone: what the staged edits break blocks it, what was broken before (a
        // rollback to settings that reference a variable removed since) does not.
        const before = new Set(resolution(false).problems)
        for (const m of problems) (before.has(m) ? warnings : errors).push(`${s.slug} → ${m}`)
      }
    }
    if (!r) continue
    references.set(
      s.id,
      new Set(
        [...r.dependsOn.services]
          .map((slug) => services.find((x) => x.slug === slug)?.id)
          .filter((x): x is string => !!x && x !== s.id),
      ),
    )
    if (!s.activeDeploymentId || item?.kind !== 'update') continue
    // The engine starts a new container whenever the env differs from the running container's, even when the
    // service's own edits could be applied live: compare with the active deployment to predict that.
    const active = getDeployment(app, s.activeDeploymentId)
    if (!active) continue
    let deployedEnv: Record<string, string>
    try {
      deployedEnv = deploymentEnv(app, active)
    } catch {
      // nothing to compare with: the engine fails that deploy, and says why
      continue
    }
    const changed = changedEnvKeys(deployedEnv, r.env)
    const listed = new Set(item.changes.filter((c) => c.section === 'variables').map((c) => c.label))
    for (const k of changed)
      if (!listed.has(k)) {
        const c = resolvedChange(k)
        derived.add(c)
        item.changes.push(c)
      }
    // and an image name or a mount the edits leave as written, whose references resolve to something else
    const resolvedElsewhere = templateChanges(
      app,
      active,
      spec,
      r.templates,
      secretTexts(app, project, s.slug, services, inputs),
    )
    for (const c of resolvedElsewhere) {
      derived.add(c)
      item.changes.push(c)
    }
    if (changed.length || resolvedElsewhere.length) item.strategy = predictStrategy(app, s, true, spec)
  }

  // Dependencies (`dependsOn`), with everything staged: a service's deploy waits for those it depends on, as for a
  // reference. A list that names itself, a service the project does not have, or closes a loop blocks the service
  // whose edits it is (one that does not change was checked when it was staged); one that names a service staged for
  // deletion blocks the delete.
  const dependsOnGraph = dependencyGraph(
    services.flatMap((s) => {
      const spec = after(s)
      return spec ? [{ slug: s.slug, dependsOn: spec.dependsOn }] : []
    }),
  )
  const projectSlugs = new Set(services.map((s) => s.slug))
  for (const s of services) {
    const spec = after(s)
    if (!spec) continue
    const item = items.find((i) => i.serviceId === s.id && i.kind !== 'delete')
    if (item) item.errors.push(...dependencyProblems(s.slug, spec.dependsOn, projectSlugs, dependsOnGraph))
    const needed = references.get(s.id) ?? new Set<string>()
    for (const slug of spec.dependsOn) {
      const dep = services.find((x) => x.slug === slug)
      if (dep && dep.id !== s.id) needed.add(dep.id)
    }
    references.set(s.id, needed)
  }
  for (const item of items) {
    if (item.kind !== 'delete') continue
    const needing = services.filter((s) => after(s)?.dependsOn.includes(item.slug)).map((s) => s.slug)
    if (needing.length)
      item.errors.push(
        `${needing.join(', ')} ${needing.length === 1 ? 'depends' : 'depend'} on ${item.slug}: remove it from their Depends on first`,
      )
  }

  // Volumes are server-wide: a staged service that mounts a volume another service mounts, of this project or
  // another one, shares its files. That can be on purpose, so it is a warning, but it is never silent. Within the
  // project it is said when either side starts mounting it; services of other projects, whose changes are not part of
  // this apply, are named when this service starts mounting it.
  let elsewhere: Map<string, ResourceUse[]> | null = null
  const appliedVolumes = (o: Service) => new Set(mountedVolumes(resolveMounts(o, o.spec, false)))
  const stagedVolumes = (o: Service) => new Set(mountedVolumes(resolveMounts(o, after(o), true)))
  for (const item of items) {
    if (item.kind !== 'create' && item.kind !== 'update') continue
    const s = services.find((x) => x.id === item.serviceId)
    const spec = s && after(s)
    if (!spec) continue
    const had = appliedVolumes(s)
    const names = new Map<string, string>()
    for (const [m, name] of namedMounts(s, spec, true)) if (m.type === 'volume') names.set(m.volume, name)
    for (const [v, name] of names) {
      const users = services
        .filter((o) => o.id !== s.id && stagedVolumes(o).has(v) && !(had.has(v) && appliedVolumes(o).has(v)))
        .map((o) => o.slug)
      if (!had.has(v)) {
        // a service whose settings cannot be read is left out: this is a warning, never a reason to stop
        elsewhere ??= usage(app).volumes
        for (const u of elsewhere.get(v) ?? [])
          if (u.projectId !== project.id && !u.leaving) users.push(u.label)
      }
      if (users.length)
        item.warnings.push({
          level: 'warning',
          path: 'mounts',
          message: `Volume ${name} is also mounted by ${users.join(', ')}: they read and write the same files`,
        })
    }
  }

  // Host ports, hostnames and shared networks are checked against every project, not just this one.
  let handoffs: PortCheck['handoffs'] = new Map()
  const changing = items.filter((i) => i.kind === 'create' || i.kind === 'update')
  if (changing.length) {
    const itemOf = (id: string) => items.find((i) => i.serviceId === id)
    const changingIds = new Set(changing.map((i) => i.serviceId))
    const planned = services
      .filter((s) => changingIds.has(s.id))
      .map((s) => ({ service: s, spec: after(s) as ServiceSpec }))
    // This project's staged deletes run before its deploys start, so their ports and hostnames are free by then.
    const deleted = new Set(items.filter((i) => i.kind === 'delete').map((i) => i.serviceId))
    // for the resource checks below, while the next checks run
    const host = hostChecks(
      app,
      planned.map((p) => p.spec),
    )
    const gpus = planned.some((p) => hasGpus(p.spec.advanced.gpus)) ? hostGpus(app) : null
    const check = await crossServiceProblems(app, project, planned, {
      removed: deleted,
      strict: opts.forApply,
      domains,
    })
    for (const [id, msgs] of check.problems) itemOf(id)?.errors.push(...msgs)
    for (const [id, msgs] of check.warnings)
      itemOf(id)?.warnings.push(
        ...msgs.map((message) => ({ level: 'warning' as const, path: 'ports', message })),
      )
    handoffs = check.handoffs

    // more CPUs (an error) or memory (a warning) than this server has, limits its kernel lacks, or GPUs it does not
    // seem to have (warnings)
    const server = await host
    const offered = await gpus
    for (const { service: s, spec } of planned) {
      const item = itemOf(s.id)
      if (!item) continue
      const checked = resourceChecks(spec, server)
      item.errors.push(...checked.errors)
      item.warnings.push(
        ...checked.warnings.map((message) => ({ level: 'warning' as const, path: 'resources', message })),
        ...gpuWarnings(spec.advanced.gpus, offered).map((message) => ({
          level: 'warning' as const,
          path: 'advanced.gpus',
          message,
        })),
      )
    }

    // A host port that moves between two services of this apply is free once the service that gives it up has
    // replaced its container: the one that takes it deploys after it. That cannot be ordered when the giver waits
    // for the taker too (a swap, or a variable reference): it is moved in a separate apply.
    const deploying = new Set(items.filter((i) => i.kind !== 'delete').map((i) => i.serviceId))
    const portsFrom = (id: string) => [...(handoffs.get(id)?.keys() ?? [])]
    const waitsFor = (id: string) => [
      ...portsFrom(id),
      ...[...(references.get(id) ?? [])].filter((d) => deploying.has(d)),
    ]
    const reaches = (from: string, to: string, next: (id: string) => string[]) => {
      const seen = new Set([from])
      const queue = [from]
      for (let id = queue.shift(); id !== undefined; id = queue.shift())
        for (const n of next(id)) {
          if (n === to) return true
          if (!seen.has(n)) {
            seen.add(n)
            queue.push(n)
          }
        }
      return false
    }
    for (const [taker, from] of handoffs)
      for (const [giver, moved] of from) {
        if (!reaches(giver, taker, waitsFor)) continue
        const slug = itemOf(giver)?.slug ?? giver
        const why = reaches(giver, taker, portsFrom)
          ? `${slug} takes a host port of this service`
          : `${slug} waits for this service's deploy (a variable reference or Depends on)`
        itemOf(taker)?.errors.push(
          `Host port ${moved.join(', ')} moves here from ${slug} while ${why}: move it in a separate apply`,
        )
      }
  }

  // a new service is one change, however much it lists
  const edits = (i: StagedItem) =>
    i.kind === 'redeploy' || i.kind === 'create'
      ? 1
      : Math.max(1, i.changes.filter((c) => !derived.has(c)).length)
  const count = items.reduce((n, i) => n + edits(i), 0) + shared.length
  return { summary: { items, shared, errors, warnings, count }, handoffs }
}

/** A volume of a service that a staged delete removed: `volume` is `<volume> (<why>)` (Engine.deleteService). */
export interface DeletedServiceVolume {
  service: string
  volume: string
}

/** What applying a project's staged changes started, and what its deletes could not do or left behind. */
export interface ApplyResult {
  deploymentIds: string[]
  /** `<service>: <why>`: a delete that failed; the service is still there. */
  deleteErrors: string[]
  /**
   * `<service>: <problem>`: a service whose delete was taken back while the apply ran, and which has a hostname or host
   * port that the apply gave to another one.
   */
  keptClashes: string[]
  /** Volumes a delete with volumes kept, e.g. because another service uses them. The service is gone. */
  keptVolumes: DeletedServiceVolume[]
  /** Volumes a delete with volumes could not remove (Docker or the file system refused). The service is gone. */
  volumeErrors: DeletedServiceVolume[]
}

/**
 * What is applied and staged in a project, as stored, to tell whether any of it changed meanwhile. The stored texts,
 * not updated_at, which a discard leaves as it is.
 */
function stagedState(app: App, projectId: string): string {
  return JSON.stringify([
    app.db.get('SELECT shared_vars_draft FROM projects WHERE id = :p', { p: projectId }),
    app.db.all('SELECT id, spec, draft, pending_delete FROM services WHERE project_id = :p ORDER BY id', {
      p: projectId,
    }),
  ])
}

/**
 * Promotes every staged change of a project and deploys the affected services in dependency order, then runs the
 * staged deletes. Refused with an ApplyError when something was staged or discarded while the checks waited for
 * Docker. A staged delete that is taken back before its turn is not run. A delete that fails is reported in
 * deleteErrors, a service kept that way which now clashes with another in keptClashes; a deleted service's volumes that
 * were kept or could not be removed are in keptVolumes and volumeErrors. The deployments are queued regardless.
 */
export async function applyStaged(app: App, projectId: string, actor: string): Promise<ApplyResult> {
  return withProjectLocks(projectId, async () => {
    const project = getProject(app, projectId)
    if (!project) throw new Error('Project not found')
    // what the summary is made from: it reads everything before it first waits
    const checked = stagedState(app, project.id)
    const { summary, handoffs } = await summarize(app, project, { forApply: true })
    const problems = [
      ...summary.errors,
      ...summary.items.flatMap((i) => i.errors.map((e) => `${i.slug}: ${e}`)),
    ]
    if (problems.length) throw new ApplyError(problems)
    if (summary.items.length === 0 && summary.shared.length === 0)
      return { deploymentIds: [], deleteErrors: [], keptClashes: [], keptVolumes: [], volumeErrors: [] }
    // Without Docker every deploy and delete would fail: refuse while the changes are still staged
    // (DockerUnavailableError becomes PRECONDITION_FAILED, "Docker is unavailable: …").
    app.docker.requireReachable()

    // Nothing is awaited from the promotion to the last enqueue: the queued deployment rows are the record that the
    // promoted specs still have to be deployed, so a failed delete or a panel restart cannot drop them silently.
    // An edit does not take the project lock, so one may have landed while the checks waited for Docker: it was
    // neither reviewed nor checked, and the summary does not deploy it.
    if (stagedState(app, project.id) !== checked)
      throw new ApplyError([
        'The staged changes changed while they were checked: review them and deploy again',
      ])
    const services = listServices(app, project.id)
    // the variables this takes away may be what makes an old image's name a secret
    recordSecretNames(app)
    app.db.tx(() => {
      for (const s of services) if (s.draft && !s.pendingDelete) saveSpec(app, s.id, s.draft)
      if (project.sharedDraft)
        app.db.run(
          'UPDATE projects SET shared_vars = :v, shared_vars_draft = NULL, updated_at = :t WHERE id = :id',
          {
            v: storeVars(app.box, project.sharedDraft),
            t: Date.now(),
            id: project.id,
          },
        )
    })
    audit(app.db, {
      actor,
      action: 'changes.apply',
      target: project.slug,
      detail: applyAuditDetail(summary),
    })

    const deletes = summary.items.filter((i) => i.kind === 'delete')
    // the deploys start once the deletes have run, so host ports and hostnames a deleted service frees are free
    const deletesRan = Promise.withResolvers<void>()
    const gate = deletes.length ? [deletesRan.promise] : []

    // dependency levels: a service starts deploying after the services it references or depends on have finished, and
    // after those whose host ports it takes (computed before the promotion, with what they hold now) have freed them
    const fresh = listServices(app, project.id)
    // with the shared variables just promoted: a reference can come from one of them
    const applied = getProject(app, project.id) ?? project
    const toDeploy = summary.items.filter((i) => i.kind !== 'delete').map((i) => i.serviceId)
    /** Redeployed only because of edits elsewhere: one that is stopped when its turn comes stays stopped. */
    const derived = new Set(summary.items.filter((i) => i.kind === 'redeploy').map((i) => i.serviceId))
    const deps = new Map<string, Set<string>>()
    for (const id of toDeploy) {
      const s = fresh.find((x) => x.id === id)
      if (!s) continue
      let referenced: Iterable<string> = []
      try {
        referenced = resolveEnv(app, applied, fresh, s.slug, { staged: false }).dependsOn.services
      } catch {
        // no order to keep; enqueue records the resolution problem on the deployment itself
      }
      const ids = [...referenced, ...(s.spec?.dependsOn ?? [])]
        .map((slug) => fresh.find((x) => x.slug === slug)?.id)
        .filter((x): x is string => !!x)
      ids.push(...(handoffs.get(id)?.keys() ?? []))
      deps.set(id, new Set(ids.filter((d) => d !== id && toDeploy.includes(d))))
    }
    const deploymentIds: string[] = []
    const doneBy = new Map<string, Promise<void>>()
    const remaining = new Set(toDeploy)
    try {
      while (remaining.size) {
        const waiting = (on: Iterable<string> | undefined) => [...(on ?? [])].some((d) => remaining.has(d))
        const ready = [...remaining].filter((id) => !waiting(deps.get(id)))
        // A reference cycle cannot be ordered (one with a host port in it is refused above): deploy the rest together,
        // except a service that takes a host port another one still has to give up: it follows once that one is queued.
        const free = [...remaining].filter((id) => !waiting(handoffs.get(id)?.keys()))
        const batch = ready.length ? ready : free.length ? free : [...remaining]
        for (const id of batch) {
          const waitFor = [
            ...gate,
            ...[...(deps.get(id) ?? [])].map((d) => doneBy.get(d)).filter((p): p is Promise<void> => !!p),
          ]
          const depId = app.engine.enqueue(id, {
            trigger: 'apply',
            actor,
            after: waitFor.length ? Promise.all(waitFor) : undefined,
            ...(derived.has(id) ? { keepStopped: true } : {}),
          })
          deploymentIds.push(depId)
          doneBy.set(id, app.engine.whenDone(depId))
          remaining.delete(id)
        }
      }
    } catch (err) {
      // the deploys queued so far must not wait forever for deletes that will not run
      deletesRan.resolve()
      throw err
    }
    app.bus.change({ kind: 'project', projectId: project.id })

    // one failed delete neither stops the others nor the deploys queued above
    const deleteErrors: string[] = []
    const keptClashes: string[] = []
    const keptVolumes: DeletedServiceVolume[] = []
    const volumeErrors: DeletedServiceVolume[] = []
    /**
     * The checks above took the staged deletes as done. A service whose delete was taken back meanwhile may still have
     * a hostname or host port that another service was given on that basis, which nothing else would say.
     */
    const reportClashes = async (item: StagedItem) => {
      const kept = getService(app, item.serviceId)
      if (!kept?.spec) return
      const check = await crossServiceProblems(app, project, [{ service: kept, spec: kept.spec }])
      for (const p of check.problems.get(kept.id) ?? []) keptClashes.push(`${item.slug}: ${p}`)
    }
    try {
      for (const item of deletes) {
        try {
          const r = await app.engine.deleteService(item.serviceId, !!item.withVolumes, actor, {
            staged: true,
          })
          for (const volume of r.keptVolumes) keptVolumes.push({ service: item.slug, volume })
          for (const volume of r.failedVolumes) volumeErrors.push({ service: item.slug, volume })
        } catch (err) {
          deleteErrors.push(`${item.slug}: ${err instanceof Error ? err.message : String(err)}`)
          continue
        }
        await reportClashes(item).catch((err: unknown) =>
          app.log.warn({ err, service: item.slug }, 'cannot check a service that was kept during an apply'),
        )
      }
    } finally {
      deletesRan.resolve()
    }
    if (deleteErrors.length) app.log.warn({ project: project.slug, deleteErrors }, 'staged deletes failed')
    if (keptClashes.length)
      app.log.warn({ project: project.slug, keptClashes }, 'services that were kept during an apply clash')
    if (volumeErrors.length)
      app.log.warn({ project: project.slug, volumeErrors }, 'volumes of deleted services were not removed')
    return { deploymentIds, deleteErrors, keptClashes, keptVolumes, volumeErrors }
  })
}

export class ApplyError extends Error {
  readonly problems: string[]
  constructor(problems: string[]) {
    super(`Cannot apply:\n${problems.join('\n')}`)
    this.problems = problems
  }
}

/**
 * The Depends on list a rollback of `svc` to a snapshot with `dependsOn` restores: without the names an apply would
 * refuse now, which are a service the project no longer has and one that would close a loop with what the other
 * services depend on. `leftOut` says which and why. Refusing the rollback instead would rule out every deployment from
 * before a dependency was deleted, as that takes the service out of every list first.
 */
export function restoredDependsOn(
  app: App,
  svc: Service,
  dependsOn: readonly string[],
): { dependsOn: string[]; leftOut: string[] } {
  // those whose settings cannot be read included: they are still there
  const services = readServices(app, svc.projectId)
  const slugs = new Set(services.map((s) => s.slug))
  const graph = dependencyGraph(
    services.map((s) => ({ slug: s.slug, dependsOn: s.service?.spec?.dependsOn ?? [] })),
  )
  const kept: string[] = []
  const leftOut: string[] = []
  for (const dep of dependsOn) {
    const loop = slugs.has(dep) ? dependencyLoop(graph, svc.slug, dep) : null
    if (!slugs.has(dep))
      leftOut.push(`Depends on ${dep} is left out: it is not a service of this project any more`)
    else if (loop) leftOut.push(`Depends on ${dep} is left out: ${loop.join(' → ')} would be a loop`)
    else kept.push(dep)
  }
  return { dependsOn: kept, leftOut }
}

/**
 * What an apply would refuse in a rollback of `svc` to `spec` (an earlier deployment's snapshot), the only change it
 * makes: the rules a spec must pass now, and the host ports, hostnames, shared networks and CPUs it needs (memory
 * above the server's, limits its kernel lacks and GPUs it does not list are warnings, and so is what the rollback
 * leaves out of Depends on). Every other service keeps its applied spec, its running deployment and its staged edit,
 * and this project's staged deletes do not run. `strict`: what could not be checked (Docker did not answer) is a
 * problem, as for an apply.
 */
export async function rollbackProblems(
  app: App,
  project: Project,
  svc: Service,
  spec: ServiceSpec,
  opts: { strict?: boolean } = {},
): Promise<{ problems: string[]; warnings: string[] }> {
  const parsed = serviceSpecSchema.safeParse(spec)
  const problems = parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
  const host = hostChecks(app, [spec])
  const gpus = hasGpus(spec.advanced.gpus) ? hostGpus(app) : null
  const check = await crossServiceProblems(app, project, [{ service: svc, spec }], { strict: opts.strict })
  const resources = resourceChecks(spec, await host)
  problems.push(...(check.problems.get(svc.id) ?? []), ...resources.errors)
  return {
    problems,
    warnings: [
      ...(check.warnings.get(svc.id) ?? []),
      ...resources.warnings,
      ...gpuWarnings(spec.advanced.gpus, await gpus),
      ...restoredDependsOn(app, svc, spec.dependsOn).leftOut,
    ],
  }
}

/**
 * Deploys an earlier deployment's exact snapshot and makes its settings current again, except the services in its
 * Depends on that it cannot depend on any more (restoredDependsOn). Checked like an apply, under the project's lock
 * (withProjectLocks: an apply running meanwhile could claim what the snapshot uses): refused with an ApplyError.
 * Returns the rollback deployment's id.
 */
export async function rollbackTo(app: App, from: DeploymentRow, actor: string): Promise<string> {
  const projectId = getService(app, from.service_id)?.projectId
  if (!projectId) throw new Error('Service not found')
  /** Staged meanwhile (an edit does not take the project lock): dropping the draft would lose an edit. */
  const unstaged = (s: Service | null): Service => {
    if (!s) throw new Error('Service not found')
    if (s.pendingDelete) throw new ApplyError(['This service is staged for deletion'])
    if (s.draft) throw new ApplyError(['Discard or apply the staged changes of this service first'])
    return s
  }
  return withProjectLocks(projectId, async () => {
    const svc = unstaged(getService(app, from.service_id))
    const project = getProject(app, projectId)
    if (!project) throw new Error('Service not found')
    const settings = deploymentSettings(app, from)
    const { problems } = await rollbackProblems(app, project, svc, settings, { strict: true })
    if (problems.length) throw new ApplyError(problems)
    // and while the checks waited for Docker; from here to the enqueue nothing is awaited
    unstaged(getService(app, svc.id))
    const { dependsOn, leftOut } = restoredDependsOn(app, svc, settings.dependsOn)
    // as in an apply: the service's own variables are replaced too
    recordSecretNames(app)
    if (leftOut.length) saveSpec(app, svc.id, { ...settings, dependsOn })
    else
      app.db.run('UPDATE services SET spec = :s, draft = NULL, updated_at = :t WHERE id = :id', {
        s: from.spec,
        t: Date.now(),
        id: svc.id,
      })
    return app.engine.enqueue(svc.id, { trigger: 'rollback', from, actor })
  })
}

/**
 * Drops every staged change of a project (staged creates are deleted). A service whose delete runs already (an apply)
 * is left as it is: taking its deletion back would not stop it.
 */
export function discardStaged(app: App, project: Project, actor: string): void {
  app.db.tx(() => {
    const services = app.db.all<{ id: string }>('SELECT id FROM services WHERE project_id = :p', {
      p: project.id,
    })
    for (const { id } of services) {
      if (app.engine.deleting(id)) continue
      app.db.run('DELETE FROM services WHERE id = :id AND spec IS NULL', { id })
      app.db.run('UPDATE services SET draft = NULL, pending_delete = 0 WHERE id = :id', { id })
    }
    app.db.run('UPDATE projects SET shared_vars_draft = NULL WHERE id = :p', { p: project.id })
  })
  audit(app.db, { actor, action: 'changes.discard', target: project.slug })
  app.bus.change({ kind: 'project', projectId: project.id })
}
