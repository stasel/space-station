import {
  describeSource,
  diffSpecs,
  hasReferences,
  hostnameFor,
  publicUrl,
  type ServiceSpec,
  type SpecChange,
  specWarnings,
} from '@space-station/shared'
import type { App } from '#/app.ts'
import { deploymentMask, domainNames, resolveTexts, secretTexts } from '#/core/env.ts'
import { privateDomain } from '#/core/naming.ts'
import {
  type DeploymentRow,
  getDeployment,
  getProject,
  getService,
  IN_PROGRESS_SQL,
  listServices,
  type Project,
  type Service,
} from '#/core/records.ts'
import { viewSpec } from '#/core/specs.ts'
import { serviceUpdate } from '#/engine/updates.ts'
import { notFound } from './init.ts'

export function requireProject(app: App, id: string): Project {
  return getProject(app, id) ?? notFound('Project')
}

export function requireService(app: App, id: string): Service {
  return getService(app, id) ?? notFound('Service')
}

export function domainSchemes(app: App): Map<string, { name: string; scheme: 'https' | 'http' }> {
  return new Map(
    app.db
      .all<{ id: string; name: string; cert_mode: string }>('SELECT id, name, cert_mode FROM domains')
      .map((d) => [d.id, { name: d.name, scheme: d.cert_mode === 'http' ? 'http' : 'https' }]),
  )
}

/**
 * A deployment as the browser gets it. `secret`: which texts of its service reach a secret variable (secretTexts); an
 * image name that does comes without what it resolved to (`imageRef` null, `repoDigest` its digest alone), so the pages
 * show `source`, as written. `mask`: its service's (deploymentMask), for its error.
 */
export function deploymentSummary(
  d: DeploymentRow,
  secret: (text: string) => boolean,
  mask: ReturnType<typeof deploymentMask>,
): DeploymentSummary
export function deploymentSummary(
  d: DeploymentRow | null,
  secret: (text: string) => boolean,
  mask: ReturnType<typeof deploymentMask>,
): DeploymentSummary | null
export function deploymentSummary(
  d: DeploymentRow | null,
  secret: (text: string) => boolean,
  mask: ReturnType<typeof deploymentMask>,
): DeploymentSummary | null {
  if (!d) return null
  let source = ''
  let sourceType: 'image' | 'github' = 'image'
  let hidden = false
  try {
    const raw = JSON.parse(d.spec) as { source?: Parameters<typeof describeSource>[0] }
    if (raw.source) {
      source = describeSource(raw.source)
      sourceType = raw.source.type
      hidden = raw.source.type === 'image' && secret(raw.source.image)
    }
  } catch {
    // unreadable spec: leave the summary empty
  }
  return {
    id: d.id,
    serviceId: d.service_id,
    seq: d.seq,
    status: d.status,
    trigger: d.trigger,
    strategy: d.strategy,
    source,
    sourceType,
    imageRef: hidden ? null : d.image_ref,
    imageId: d.image_id,
    repoDigest: hidden ? (d.repo_digest?.replace(/^[^@]*/, '') ?? null) : d.repo_digest,
    gitSha: d.git_sha,
    gitMessage: d.git_message,
    gitAuthor: d.git_author,
    containerName: d.container_name,
    hasContainer: d.container_id !== null,
    rollbackOf: d.rollback_of,
    error: d.error && mask(d)(d.error),
    createdAt: d.created_at,
    startedAt: d.started_at,
    finishedAt: d.finished_at,
  }
}

export interface DeploymentSummary {
  id: string
  serviceId: string
  seq: number
  status: DeploymentRow['status']
  trigger: DeploymentRow['trigger']
  strategy: DeploymentRow['strategy']
  source: string
  sourceType: 'image' | 'github'
  /** The image it deployed, its references resolved; null when they reach a secret, and before a build has one. */
  imageRef: string | null
  imageId: string | null
  /** `nginx@sha256:…`, the image as pulled; only `@sha256:…` when its name reaches a secret. */
  repoDigest: string | null
  gitSha: string | null
  gitMessage: string | null
  gitAuthor: string | null
  containerName: string | null
  hasContainer: boolean
  rollbackOf: string | null
  error: string | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
}

/**
 * The deployment whose container output the Logs tab shows: the active one, and without one the one in progress, else
 * the newest that started (it failed or was cancelled), or the newest when none did: one cancelled in the queue has no
 * output to show. Null before the first. The tab opens a new stream when this changes (serviceDetail) and its stream
 * asks again as it opens (deployments.runtimeLog), so a redeploy of a running service interrupts nothing, and a first
 * deployment that fails keeps its output on screen.
 */
export function loggedDeployment(app: App, svc: Service): DeploymentRow | null {
  if (svc.activeDeploymentId) return getDeployment(app, svc.activeDeploymentId)
  return (
    // a service's deployments run in order: the oldest in progress is the one that runs, or runs next
    app.db.get<DeploymentRow>(
      `SELECT * FROM deployments WHERE service_id = :s AND status IN (${IN_PROGRESS_SQL}) ORDER BY seq LIMIT 1`,
      { s: svc.id },
    ) ??
    app.db.get<DeploymentRow>(
      'SELECT * FROM deployments WHERE service_id = :s ORDER BY started_at IS NULL, seq DESC LIMIT 1',
      { s: svc.id },
    ) ??
    null
  )
}

/**
 * The source as the card and the sheet's header show it. An image name with references is resolved with everything
 * staged, as the image field of its settings resolves it, so `nginx:${{shared.TAG}}` reads `nginx:1.27`; the name as
 * written comes too (`template`), for a hover. A name that reaches a secret or does not resolve stays as written: no
 * secret's value reaches the browser here, and the settings field says what fails.
 */
function shownSource(
  app: App,
  svc: Service,
  project: Project,
  spec: ServiceSpec | null,
  services: readonly Service[] | undefined,
): { source: string; template: string | null } {
  if (!spec) return { source: '', template: null }
  const written = describeSource(spec.source)
  if (spec.source.type !== 'image' || !hasReferences(spec.source.image))
    return { source: written, template: null }
  const [r] = resolveTexts(
    app,
    { kind: 'service', project, services: services ?? listServices(app, project.id), slug: svc.slug },
    [spec.source.image],
  )
  return r?.value && r.errors.length === 0
    ? { source: r.value, template: written }
    : { source: written, template: null }
}

/**
 * `redeployStaged`: a deploy of the project redeploys it for its resolved variables alone (no edit of its own).
 * `services`: the project's services, when the caller has them (a list of cards), to resolve the image name with.
 */
export function serviceCard(
  app: App,
  svc: Service,
  project: Project,
  opts: { redeployStaged?: boolean; services?: readonly Service[] } = {},
) {
  const domains = domainSchemes(app)
  const applied = svc.spec
  const effective = svc.draft ?? svc.spec
  const shown = shownSource(app, svc, project, effective, opts.services)
  const { status, active, container, drift } = app.engine.status(svc)
  const latest = app.db.get<DeploymentRow>(
    'SELECT * FROM deployments WHERE service_id = :s ORDER BY seq DESC LIMIT 1',
    { s: svc.id },
  )
  // with the proxy's port when it is not 80/443, so the links work when Caddy publishes other ports
  const proxyPorts = { httpPort: app.cfg.caddyHttpPort, httpsPort: app.cfg.caddyHttpsPort }
  const urls = (applied?.routes ?? []).flatMap((r) => {
    const d = domains.get(r.domainId)
    return d ? [publicUrl(d.scheme, hostnameFor(r.subdomain, d.name), proxyPorts)] : []
  })
  return {
    id: svc.id,
    projectId: project.id,
    projectSlug: project.slug,
    slug: svc.slug,
    name: svc.name,
    icon: svc.icon,
    iconColor: svc.iconColor,
    status,
    desiredState: svc.desiredState,
    sourceType: (effective?.source.type ?? 'image') as 'image' | 'github',
    /** What its source reads as: an image name with its references resolved (see shownSource). */
    source: shown.source,
    /** The image name as written, when `source` is it resolved; null otherwise. */
    sourceTemplate: shown.template,
    gitSha: active?.git_sha ?? null,
    deployedAt: active?.finished_at ?? null,
    /** Start, stop and restart act on the active deployment's container. */
    hasActiveDeployment: active !== null,
    urls,
    /**
     * The host ports it publishes, once each: two mappings may share one on different addresses (the LAN IP and
     * 127.0.0.1), and the card shows the port, not the address.
     */
    hostPorts: [
      ...new Map(
        (applied?.ports ?? []).map((m) => [
          `${m.hostPort}/${m.protocol}`,
          { port: m.hostPort, protocol: m.protocol },
        ]),
      ).values(),
    ],
    volumes: (effective?.mounts ?? []).filter((m) => m.type === 'volume').length,
    staged: svc.draft !== null,
    redeployStaged: !!opts.redeployStaged,
    isNew: svc.spec === null,
    pendingDelete: svc.pendingDelete,
    latestDeployment: latest ? { id: latest.id, seq: latest.seq, status: latest.status } : null,
    container,
    /** How the running container differs from its deployment (the reconciler's drift check); null when it does not. */
    drift,
    /** What the update checks found (engine/updates.ts); null for a service never applied. */
    update: serviceUpdate(app, svc, active, opts.services && { project, services: opts.services }),
    privateDomain: privateDomain(project.slug, svc.slug),
    /** Its card's place on the project canvas; null until moved or arranged (the page places it then). */
    canvas: svc.canvas,
    /** Its place in the project's order: the canvas places unplaced cards, and the focus moves, in this order. */
    position: svc.position,
  }
}

export function serviceDetail(app: App, svc: Service, project: Project) {
  const card = serviceCard(app, svc, project)
  const domains = domainNames(app)
  const effective = svc.draft ?? svc.spec
  const changes: SpecChange[] = svc.draft
    ? diffSpecs(svc.spec, svc.draft, { domainName: (id) => domains.get(id) })
    : []
  const active = svc.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null
  const logged = loggedDeployment(app, svc)
  return {
    ...card,
    createdAt: svc.createdAt,
    activeDeployment: deploymentSummary(
      active,
      secretTexts(app, project, svc.slug),
      deploymentMask(app, svc.id),
    ),
    loggedDeployment: logged && { id: logged.id, seq: logged.seq },
    spec: svc.spec ? viewSpec(svc.spec) : null,
    draft: svc.draft ? viewSpec(svc.draft) : null,
    effective: effective ? viewSpec(effective) : null,
    changes,
    warnings: effective ? specWarnings(effective) : [],
  }
}
