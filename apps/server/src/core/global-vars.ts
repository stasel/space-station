/**
 * Server-wide variables (Settings → Variables): values every service of every project can reference as
 * `${{global.KEY}}`, for what is the same across the server, such as TZ, PUID and PGID. They are stored sealed in the
 * settings like a project's shared variables (core/specs.ts), and they are not staged: an apply is per project, and
 * these span projects. A deploy resolves them as they are then, so after a change every service that references one
 * shows as a pending redeploy in its project (engine/apply.ts derivedRedeploys compares the deployed values; for a
 * rolled-back service it asks `globalsChangedSince`). One that is referenced can't be removed (variables router).
 */
import {
  findReferences,
  resolveServiceEnv,
  type ServiceSpec,
  specTemplateTexts,
  type TemplateText,
  type Variables,
} from '@space-station/shared'
import type { App } from '#/app.ts'
import { openVariables, sealVariables } from './specs.ts'

export function loadGlobalVars(app: App): Variables {
  // none where the settings have no map (a store that answers null for a key)
  return openVariables(app.box, app.settings.get('globalVars') ?? {})
}

export function saveGlobalVars(app: App, vars: Variables): void {
  app.settings.set('globalVars', sealVariables(app.box, vars))
}

/** Notes that these names changed now (added, edited or removed). */
export function markGlobalsChanged(app: App, names: readonly string[]): void {
  if (!names.length) return
  const at = { ...(app.settings.get('globalVarsChangedAt') ?? {}) }
  const t = Date.now()
  for (const n of names) at[n] = t
  app.settings.set('globalVarsChangedAt', at)
}

/** Whether any of these server-wide names changed after `since` (ms). */
export function globalsChangedSince(app: App, names: Iterable<string>, since: number): boolean {
  const at = app.settings.get('globalVarsChangedAt') ?? {}
  for (const n of names) if (Object.hasOwn(at, n) && (at[n] ?? 0) > since) return true
  return false
}

/** The plain values, for the resolver (packages/shared/src/variables.ts). */
export function globalValues(vars: Variables): Record<string, string> {
  // no prototype: a variable name is never mistaken for an Object.prototype member
  const out: Record<string, string> = Object.create(null)
  for (const [k, v] of Object.entries(vars)) out[k] = v.value
  return out
}

/** A scope only globalSecrets uses: '@' is never part of a service slug, nor of a reference. */
const GLOBAL_SECRETS_SCOPE = '@global-secrets'

/**
 * Every secret server-wide value, as written and as resolved (one can embed another, `${{global.KEY}}`), for log
 * redaction: a deployment's output never shows one, whichever service printed it.
 */
export function globalSecrets(app: App): string[] {
  const vars = loadGlobalVars(app)
  const keys = Object.entries(vars).flatMap(([k, v]) => (v.secret ? [k] : []))
  if (!keys.length) return []
  const scope: Record<string, string> = Object.create(null)
  for (const k of keys) scope[k] = `\${{global.${k}}}`
  const { env } = resolveServiceEnv(GLOBAL_SECRETS_SCOPE, {
    shared: {},
    global: globalValues(vars),
    services: new Map([[GLOBAL_SECRETS_SCOPE, { vars: scope, builtins: {} }]]),
  })
  const out: string[] = []
  for (const k of keys) {
    const written = vars[k]?.value
    if (written) out.push(written)
    if (env[k] && env[k] !== written) out.push(env[k])
  }
  return out
}

/**
 * Where a server-wide variable is used: a service's variable, its image name or a mount, or a project's shared
 * variable, that references it.
 */
export interface GlobalUse {
  projectId: string
  projectSlug: string
  /** The service, or null for the project's shared variables. */
  serviceId: string | null
  serviceSlug: string | null
  /** The variables that reference it, and `Image` or `Volume at /data` for the image name or a mount. */
  keys: string[]
}

interface UseRow {
  project_id: string
  project_slug: string
  service_id: string | null
  service_slug: string | null
  vars: string | null
  /** The image name and mounts with references, of a service's settings. */
  templates?: TemplateText[]
}

/**
 * The names `${{global.NAME}}` references in a stored variable map (values are opened: references are in them), and in
 * the image name and mounts of a service's settings (`templates`), each with what references it.
 */
function referencedGlobals(
  app: App,
  json: string | null,
  templates: TemplateText[] = [],
): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const t of templates)
    for (const ref of findReferences(t.text))
      if (ref.startsWith('global.')) {
        const name = ref.slice('global.'.length)
        out.set(name, [...new Set([...(out.get(name) ?? []), t.label])])
      }
  if (json === null) return out
  let stored: Variables
  try {
    stored = JSON.parse(json) as Variables
  } catch {
    return out
  }
  for (const [key, v] of Object.entries(openVariables(app.box, stored)))
    for (const ref of findReferences(v.value))
      if (ref.startsWith('global.')) {
        const name = ref.slice('global.'.length)
        out.set(name, [...(out.get(name) ?? []), key])
      }
  return out
}

/**
 * For each server-wide name, the services and projects whose variables (applied or staged) reference it, by project
 * and service slug.
 */
export function globalUses(app: App): Map<string, GlobalUse[]> {
  const rows = [
    ...app.db.all<UseRow>(
      `SELECT p.id AS project_id, p.slug AS project_slug, NULL AS service_id, NULL AS service_slug,
              p.shared_vars AS vars FROM projects p
       UNION ALL
       SELECT p.id, p.slug, NULL, NULL, p.shared_vars_draft FROM projects p WHERE p.shared_vars_draft IS NOT NULL`,
    ),
    ...app.db
      .all<{
        project_id: string
        project_slug: string
        id: string
        slug: string
        spec: string | null
        draft: string | null
      }>(
        `SELECT s.project_id, p.slug AS project_slug, s.id, s.slug, s.spec, s.draft
         FROM services s JOIN projects p ON p.id = s.project_id`,
      )
      .flatMap((s) =>
        [s.spec, s.draft].map((json) => ({
          project_id: s.project_id,
          project_slug: s.project_slug,
          service_id: s.id,
          service_slug: s.slug,
          vars: variablesJson(json),
          templates: templatesOf(json),
        })),
      ),
  ]
  const uses = new Map<string, Map<string, GlobalUse>>()
  for (const r of rows)
    for (const [name, keys] of referencedGlobals(app, r.vars, r.templates)) {
      const byOwner = uses.get(name) ?? new Map<string, GlobalUse>()
      const owner = `${r.project_id}/${r.service_id ?? ''}`
      const use = byOwner.get(owner) ?? {
        projectId: r.project_id,
        projectSlug: r.project_slug,
        serviceId: r.service_id,
        serviceSlug: r.service_slug,
        keys: [],
      }
      use.keys = [...new Set([...use.keys, ...keys])].sort()
      byOwner.set(owner, use)
      uses.set(name, byOwner)
    }
  const order = (u: GlobalUse) => `${u.projectSlug}/${u.serviceSlug ?? ''}`
  return new Map(
    [...uses].map(([name, m]) => [name, [...m.values()].sort((a, b) => order(a).localeCompare(order(b)))]),
  )
}

/** A stored spec's image name and mounts that have references (stored as written, not sealed). */
function templatesOf(spec: string | null): TemplateText[] {
  if (spec === null) return []
  try {
    const parsed = JSON.parse(spec) as Partial<Pick<ServiceSpec, 'source' | 'mounts'>>
    if (!parsed.source) return []
    return specTemplateTexts({ source: parsed.source, mounts: parsed.mounts ?? [] })
  } catch {
    return []
  }
}

/** A stored spec's variable map, as JSON. */
function variablesJson(spec: string | null): string | null {
  if (spec === null) return null
  try {
    const parsed = JSON.parse(spec) as { variables?: unknown }
    return parsed.variables ? JSON.stringify(parsed.variables) : null
  } catch {
    return null
  }
}
