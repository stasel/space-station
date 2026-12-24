import {
  type DeploymentStatus,
  type DeployStrategy,
  hasReferences,
  type IconColor,
  IN_PROGRESS_DEPLOYMENT,
  mountSchema,
  parseIconColor,
  type ServiceSpec,
  type Variables,
} from '@space-station/shared'
import { ZodError, z } from 'zod'
import type { App } from '#/app.ts'
import { newId } from '#/ids.ts'
import { loadSpec, loadVars, storeSpec, storeVars } from './specs.ts'

// ── Projects ──────────────────────────────────────────────────────────────────

export interface ProjectRow {
  id: string
  slug: string
  name: string
  description: string
  shared_vars: string
  shared_vars_draft: string | null
  /** The project network's address settings, JSON (engine/networks.ts); '{}' = Docker picks. */
  network: string
  created_at: number
  updated_at: number
}

export interface Project {
  id: string
  slug: string
  name: string
  description: string
  shared: Variables
  sharedDraft: Variables | null
  createdAt: number
  updatedAt: number
}

export function toProject(app: App, r: ProjectRow): Project {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    shared: loadVars(app.box, r.shared_vars) ?? {},
    sharedDraft: loadVars(app.box, r.shared_vars_draft),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function getProject(app: App, id: string): Project | null {
  const r = app.db.get<ProjectRow>('SELECT * FROM projects WHERE id = :id', { id })
  return r ? toProject(app, r) : null
}

export function getProjectBySlug(app: App, slug: string): Project | null {
  const r = app.db.get<ProjectRow>('SELECT * FROM projects WHERE slug = :slug', { slug })
  return r ? toProject(app, r) : null
}

export function saveSharedDraft(app: App, projectId: string, draft: Variables | null): void {
  app.db.run('UPDATE projects SET shared_vars_draft = :d, updated_at = :t WHERE id = :id', {
    d: draft ? storeVars(app.box, draft) : null,
    t: Date.now(),
    id: projectId,
  })
}

// ── Services ──────────────────────────────────────────────────────────────────

export interface ServiceRow {
  id: string
  project_id: string
  slug: string
  name: string
  icon: string
  icon_color: string
  desired_state: 'running' | 'stopped'
  spec: string | null
  draft: string | null
  pending_delete: number
  active_deployment_id: string | null
  next_seq: number
  position: number
  canvas_x: number | null
  canvas_y: number | null
  created_at: number
  updated_at: number
}

export interface Service {
  id: string
  projectId: string
  slug: string
  name: string
  icon: string
  /** One of ICON_COLORS, or '' for Auto (picked from the slug, in the browser). */
  iconColor: IconColor | ''
  desiredState: 'running' | 'stopped'
  /** Last applied spec; null until the service is first applied. */
  spec: ServiceSpec | null
  /** Staged changes; null when there are none. */
  draft: ServiceSpec | null
  /**
   * Set when the stored staged changes cannot be read. draft is then null, so nothing else breaks on them;
   * discarding the service's changes, or staging a new edit, replaces them.
   */
  draftError?: string
  /** 0 = no, 1 = delete (keep volumes), 2 = delete with its volumes. */
  pendingDelete: 0 | 1 | 2
  activeDeploymentId: string | null
  nextSeq: number
  position: number
  /** Its card's place on the project canvas; null until it is moved or the canvas is arranged. */
  canvas: { x: number; y: number } | null
  createdAt: number
  updatedAt: number
}

/** Rows already logged as unreadable (by id, part and version), so a broken row is logged once, not on every read. */
const reported = new Set<string>()

function unreadable(app: App, r: ServiceRow, part: 'settings' | 'staged settings', err: unknown): string {
  const message =
    err instanceof ZodError
      ? err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
      : err instanceof Error
        ? err.message
        : String(err)
  const id = `${r.id}:${part}:${r.updated_at}`
  if (!reported.has(id)) {
    reported.add(id)
    app.log.error({ serviceId: r.id, error: message }, `the ${part} of service ${r.slug} cannot be read`)
  }
  return message
}

export function toService(app: App, r: ServiceRow): Service {
  let draft: ServiceSpec | null = null
  let draftError: string | undefined
  try {
    draft = loadSpec(app.box, r.draft)
  } catch (err) {
    draftError = unreadable(app, r, 'staged settings', err)
  }
  const spec = loadSpec(app.box, r.spec)
  return {
    id: r.id,
    projectId: r.project_id,
    slug: r.slug,
    name: r.name,
    icon: r.icon,
    // a colour a later build dropped reads as Auto, so the service still loads
    iconColor: parseIconColor(r.icon_color),
    desiredState: r.desired_state,
    spec,
    draft,
    ...(draftError === undefined ? {} : { draftError }),
    pendingDelete: (r.pending_delete as 0 | 1 | 2) ?? 0,
    activeDeploymentId: r.active_deployment_id,
    nextSeq: r.next_seq,
    position: r.position,
    canvas: r.canvas_x === null || r.canvas_y === null ? null : { x: r.canvas_x, y: r.canvas_y },
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function getService(app: App, id: string): Service | null {
  const r = app.db.get<ServiceRow>('SELECT * FROM services WHERE id = :id', { id })
  return r ? toService(app, r) : null
}

/** `project/service` of a service; `gone` (its id, unless given) once it is deleted. */
export function serviceLabel(app: App, id: string, gone = id): string {
  const row = app.db.get<{ p: string; s: string }>(
    'SELECT p.slug AS p, s.slug AS s FROM services s JOIN projects p ON p.id = s.project_id WHERE s.id = :id',
    { id },
  )
  return row ? `${row.p}/${row.s}` : gone
}

export interface ListOptions {
  /**
   * Throw on a service whose applied settings cannot be read instead of leaving it out: for checks that must see
   * every service before something is removed (whether a volume or network is still used).
   */
  strict?: boolean
}

/** A service row as read: the service, or why its applied settings cannot be read (`error`, logged once). */
export type ServiceRead =
  | { id: string; slug: string; name: string; service: Service; error: null }
  | { id: string; slug: string; name: string; service: null; error: string }

function readRows(app: App, rows: ServiceRow[]): ServiceRead[] {
  return rows.map((r) => {
    const row = { id: r.id, slug: r.slug, name: r.name }
    try {
      return { ...row, service: toService(app, r), error: null }
    } catch (err) {
      return { ...row, service: null, error: unreadable(app, r, 'settings', err) }
    }
  })
}

/** A service whose applied settings cannot be read is logged and left out, so it cannot break every list. */
function toServices(app: App, rows: ServiceRow[], opts: ListOptions): Service[] {
  const out: Service[] = []
  for (const r of readRows(app, rows)) {
    if (r.service) out.push(r.service)
    else if (opts.strict)
      throw new Error(
        `The settings of service ${r.slug} cannot be read, so Space station cannot tell what it uses: ${r.error}`,
      )
  }
  return out
}

const projectRows = (app: App, projectId: string): ServiceRow[] =>
  app.db.all<ServiceRow>('SELECT * FROM services WHERE project_id = :p ORDER BY position, created_at', {
    p: projectId,
  })

export function listServices(app: App, projectId: string, opts: ListOptions = {}): Service[] {
  return toServices(app, projectRows(app, projectId), opts)
}

/**
 * Every service of the project in the order of its page, those whose applied settings cannot be read included, with
 * why: for what must show each one (the delete dialog, which such a service refuses).
 */
export function readServices(app: App, projectId: string): ServiceRead[] {
  return readRows(app, projectRows(app, projectId))
}

export function listAllServices(app: App, opts: ListOptions = {}): Service[] {
  return toServices(app, app.db.all<ServiceRow>('SELECT * FROM services ORDER BY created_at'), opts)
}

/** The spec the user is looking at: staged if there are staged changes, else the applied one. */
export function effectiveSpec(s: Service): ServiceSpec {
  const spec = s.draft ?? s.spec
  if (!spec) throw new Error(`Service ${s.slug} has no spec`)
  return spec
}

/**
 * Adds a staged service: its row with its settings as the draft, in one write, so none is ever there without settings.
 * The caller checks the slug (core/slugs.ts) and picks the position. Returns its id.
 */
export function insertService(
  app: App,
  s: Pick<Service, 'projectId' | 'slug' | 'name' | 'icon' | 'iconColor' | 'position' | 'canvas'> & {
    draft: ServiceSpec
  },
): string {
  const id = newId()
  app.db.run(
    `INSERT INTO services
       (id, project_id, slug, name, icon, icon_color, position, canvas_x, canvas_y, draft, created_at, updated_at)
     VALUES (:id, :p, :slug, :name, :icon, :color, :pos, :x, :y, :draft, :t, :t)`,
    {
      id,
      p: s.projectId,
      slug: s.slug,
      name: s.name,
      icon: s.icon,
      color: s.iconColor,
      pos: s.position,
      x: s.canvas?.x ?? null,
      y: s.canvas?.y ?? null,
      draft: storeSpec(app.box, s.draft),
      t: Date.now(),
    },
  )
  return id
}

export function saveDraft(app: App, serviceId: string, draft: ServiceSpec | null): void {
  app.db.run('UPDATE services SET draft = :d, updated_at = :t WHERE id = :id', {
    d: draft ? storeSpec(app.box, draft) : null,
    t: Date.now(),
    id: serviceId,
  })
}

export function saveSpec(app: App, serviceId: string, spec: ServiceSpec): void {
  app.db.run('UPDATE services SET spec = :s, draft = NULL, updated_at = :t WHERE id = :id', {
    s: storeSpec(app.box, spec),
    t: Date.now(),
    id: serviceId,
  })
}

// ── Deployments ───────────────────────────────────────────────────────────────

/** `update`: the Update button or an automatic update (engine/updates.ts), which pulls or builds as a redeploy does. */
export type DeployTrigger = 'apply' | 'redeploy' | 'rollback' | 'commit' | 'update'

/** IN_PROGRESS_DEPLOYMENT for a query: `status IN (${IN_PROGRESS_SQL})`. */
export const IN_PROGRESS_SQL = [...IN_PROGRESS_DEPLOYMENT].map((s) => `'${s}'`).join(', ')

/** The error of a deployment that was in progress when Space station stopped, which the next start fails. */
export const INTERRUPTED_ERROR = 'Interrupted by a Space station restart'
/** The error of a deployment that a shutdown cancelled while it ran (Engine.cancelAll). */
export const SHUTDOWN_ERROR = 'Space station is shutting down'

export interface DeploymentRow {
  id: string
  service_id: string
  seq: number
  status: DeploymentStatus
  trigger: DeployTrigger
  strategy: DeployStrategy | null
  spec: string
  env: string | null
  image_ref: string | null
  /** The mounts as resolved when queued (JSON), when some had references; see deploymentSpec. */
  mounts: string | null
  image_id: string | null
  repo_digest: string | null
  git_sha: string | null
  git_message: string | null
  git_author: string | null
  container_id: string | null
  container_name: string | null
  rollback_of: string | null
  error: string | null
  created_at: number
  started_at: number | null
  finished_at: number | null
}

export function getDeployment(app: App, id: string): DeploymentRow | null {
  return app.db.get<DeploymentRow>('SELECT * FROM deployments WHERE id = :id', { id }) ?? null
}

/**
 * A deployment's settings as they were written: its image name and mounts with their `${{…}}` references, as a
 * rollback restores them and the deployment pages compare them. What it runs is deploymentSpec.
 */
export function deploymentSettings(app: App, d: DeploymentRow): ServiceSpec {
  const spec = loadSpec(app.box, d.spec)
  if (!spec) throw new Error('Deployment has no spec')
  return spec
}

/**
 * The spec a deployment runs: its settings with the image name and mounts its references resolved to when it was
 * queued (packages/shared/src/templates.ts), `image_ref` and `mounts`. Without references, or for a deployment queued
 * before they were allowed there (mounts NULL), its settings as written.
 */
export function deploymentSpec(app: App, d: DeploymentRow): ServiceSpec {
  const spec = deploymentSettings(app, d)
  const source =
    spec.source.type === 'image' && d.image_ref && hasReferences(spec.source.image)
      ? { ...spec.source, image: d.image_ref }
      : spec.source
  let mounts = spec.mounts
  if (d.mounts) {
    const parsed = z.array(mountSchema).safeParse(JSON.parse(d.mounts))
    if (parsed.success) mounts = parsed.data
  }
  return source === spec.source && mounts === spec.mounts ? spec : { ...spec, source, mounts }
}

export function deploymentEnv(app: App, d: DeploymentRow): Record<string, string> {
  return d.env ? (JSON.parse(app.box.open(d.env)) as Record<string, string>) : {}
}

export function updateDeployment(app: App, id: string, fields: Partial<Omit<DeploymentRow, 'id'>>): void {
  const keys = Object.keys(fields)
  if (keys.length === 0) return
  app.db.run(`UPDATE deployments SET ${keys.map((k) => `${k} = :${k}`).join(', ')} WHERE id = :id`, {
    ...(fields as Record<string, string | number | null>),
    id,
  })
}
