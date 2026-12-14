/**
 * What the environment editor suggests (variables.suggestions): the names other services and projects give their
 * variables, for the name field, and what a `${{…}}` reference in a value can name: the server-wide variables, this
 * project's shared variables, its services and their variables, and the built-ins.
 *
 * Names only, and without ever opening a value. In the database a variable map is JSON whose keys are the names in
 * plain text and whose values are sealed (core/specs.ts), so the names are read straight from the stored JSON and the
 * master key is never used. Reading the projects and services through core/records.ts would open every value,
 * secrets included, to build a list that needs none of them; nothing here does.
 */
import { BUILTIN_VARIABLES, ENV_KEY_MAX, LOOSE_ENV_KEY_RE, RESERVED_ENV_KEY } from '@space-station/shared'
import type { App } from '#/app.ts'

/** A variable name and how much it is used on this server. */
export interface NameUse {
  name: string
  /** The services, of every project, whose applied or staged variables have it. */
  services: number
  /** The projects whose shared variables (applied or staged) have it. */
  shared: number
}

/** A service a value can reference as `${{<slug>.NAME}}`. */
export interface ReferenceService {
  slug: string
  name: string
  /** Its variables' names, as the next apply resolves references: from its staged settings when it has any. */
  variables: string[]
}

export interface VariableSuggestions {
  /** Every name in use on the server, the most used first; at most MAX_NAMES. */
  names: NameUse[]
  /** The server-wide variables (`${{global.NAME}}`), by name. */
  global: string[]
  /** This project's shared variables (`${{shared.NAME}}`), staged ones included, by name. */
  shared: string[]
  /** This project's services, by slug, but for those staged for deletion. */
  services: ReferenceService[]
  /** The SPACE_STATION_* names every service has, for `${{<slug>.NAME}}` and a service's own `${{NAME}}`. */
  builtins: string[]
}

/** At most this many names go to the browser: the most used, which are the ones worth suggesting. */
export const MAX_NAMES = 1000

/** A name the editor accepts (envKeySchema's rules): a broken row cannot put anything else in the list. */
const isName = (key: string) =>
  key.length <= ENV_KEY_MAX && key !== RESERVED_ENV_KEY && LOOSE_ENV_KEY_RE.test(key)

const parse = (json: string | null): unknown => {
  if (json === null) return null
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

/** The names of a stored variable map, `{ NAME: { value: <sealed>, … } }`: its keys. The values are never read. */
function mapNames(map: unknown): string[] | null {
  if (typeof map !== 'object' || map === null || Array.isArray(map)) return null
  return Object.keys(map).filter(isName)
}

/**
 * The variable names of a stored spec; null when there is none or it cannot be read (core/records.ts logs such a
 * row when it reads it).
 */
function specNames(json: string | null): string[] | null {
  const spec = parse(json)
  if (typeof spec !== 'object' || spec === null) return null
  return mapNames((spec as { variables?: unknown }).variables ?? {})
}

const byName = (a: string, b: string) => a.localeCompare(b)

interface ProjectRow {
  id: string
  shared_vars: string
  shared_vars_draft: string | null
}

interface ServiceRow {
  project_id: string
  slug: string
  name: string
  spec: string | null
  draft: string | null
  pending_delete: number
}

/**
 * The suggestions for the variables of a project (its services' and its shared ones), or, without one, for the
 * server-wide variables, which can name only each other; null when there is no such project.
 */
export function variableSuggestions(app: App, projectId: string | undefined): VariableSuggestions | null {
  const projects = app.db.all<ProjectRow>('SELECT id, shared_vars, shared_vars_draft FROM projects')
  const project = projectId === undefined ? undefined : projects.find((p) => p.id === projectId)
  if (projectId !== undefined && !project) return null

  const uses = new Map<string, NameUse>()
  /** Counts one service or project once for each name it has, applied or staged. */
  const count = (names: readonly string[], field: 'services' | 'shared') => {
    for (const name of new Set(names)) {
      const use = uses.get(name) ?? { name, services: 0, shared: 0 }
      use[field]++
      uses.set(name, use)
    }
  }
  const sharedOf = (p: ProjectRow) => [
    ...(mapNames(parse(p.shared_vars)) ?? []),
    ...(mapNames(parse(p.shared_vars_draft)) ?? []),
  ]
  for (const p of projects) count(sharedOf(p), 'shared')

  const services: ReferenceService[] = []
  const rows = app.db.all<ServiceRow>(
    'SELECT project_id, slug, name, spec, draft, pending_delete FROM services ORDER BY slug',
  )
  for (const s of rows) {
    const applied = specNames(s.spec)
    const staged = specNames(s.draft)
    count([...(applied ?? []), ...(staged ?? [])], 'services')
    // a reference resolves against the staged settings on the next apply (core/env.ts), which deletes a service
    // staged for deletion: such a service has nothing to reference
    const current = staged ?? applied
    if (project && s.project_id === project.id && !s.pending_delete && current)
      services.push({ slug: s.slug, name: s.name, variables: [...current].sort(byName) })
  }

  // the staged shared variables, as the next apply resolves them; the applied ones when there are none
  const shared = project
    ? (mapNames(parse(project.shared_vars_draft)) ?? mapNames(parse(project.shared_vars)) ?? [])
    : []
  return {
    names: [...uses.values()]
      .sort((a, b) => b.services + b.shared - (a.services + a.shared) || byName(a.name, b.name))
      .slice(0, MAX_NAMES),
    // the keys of the stored map are the names: like everything here, read without opening a value
    global: (mapNames(app.settings.get('globalVars')) ?? []).sort(byName),
    shared: shared.sort(byName),
    services,
    builtins: Object.keys(BUILTIN_VARIABLES),
  }
}
