/**
 * Variable references, resolved at deploy time:
 *   ${{shared.KEY}}      a project shared variable
 *   ${{global.KEY}}      a server-wide variable (Settings → Variables), the same in every project
 *   ${{service.KEY}}     another service's variable (or its SPACE_STATION_* built-ins)
 *   ${{KEY}}             a variable of the same service (or of the shared set, inside shared values)
 */

export const REFERENCE_RE = /\$\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g

export function findReferences(value: string): string[] {
  return [...value.matchAll(REFERENCE_RE)].map((m) => m[1] as string)
}

export const BUILTIN_VARIABLES = {
  SPACE_STATION_PROJECT: 'Project slug',
  SPACE_STATION_SERVICE: 'Service slug',
  SPACE_STATION_PRIVATE_DOMAIN: 'Private DNS name, e.g. api.myproject.internal',
  SPACE_STATION_PUBLIC_DOMAIN: "The first HTTP address's hostname (reference only, not injected)",
  SPACE_STATION_GIT_SHA: 'Commit SHA of GitHub builds',
} as const

/**
 * Built-ins injected into every container. SPACE_STATION_PUBLIC_DOMAIN is only available as a reference, so adding a
 * hostname never forces a restart.
 */
export const INJECTED_BUILTINS = [
  'SPACE_STATION_PROJECT',
  'SPACE_STATION_SERVICE',
  'SPACE_STATION_PRIVATE_DOMAIN',
  'SPACE_STATION_GIT_SHA',
] as const

export interface ResolveScope {
  /** The service's own variables (plain values). */
  vars: Record<string, string>
  /** SPACE_STATION_* values for the service. */
  builtins: Record<string, string>
}

export interface ResolveInput {
  shared: Record<string, string>
  /** The server-wide variables. They can reference only each other. */
  global?: Record<string, string>
  /** Every service of the project by slug. */
  services: ReadonlyMap<string, ResolveScope>
}

export interface ResolveError {
  key: string
  message: string
}

export interface ResolvedEnv {
  env: Record<string, string>
  errors: ResolveError[]
  /**
   * What this service depends on: the shared keys and the services its own values name (to restage dependents), and
   * every server-wide name its values reach, through shared values and other server-wide ones too (engine/apply.ts
   * derivedRedeploys asks whether one changed since a rollback).
   */
  dependsOn: { shared: Set<string>; global: Set<string>; services: Set<string> }
}

/** A record's own string value: names like constructor or toString must not find Object.prototype members. */
function ownString(record: Record<string, string>, key: string): string | undefined {
  if (!Object.hasOwn(record, key)) return undefined
  const value: unknown = record[key]
  return typeof value === 'string' ? value : undefined
}

/** The shared variables' scope. '@' never appears in a slug, so a service called "shared" keeps its own scope. */
const SHARED_SCOPE = '@shared'

/** The server-wide variables' scope, kept apart from a service called "global" the same way. */
const GLOBAL_SCOPE = '@global'

/** An owner.key id as the user writes it: shared.KEY or global.KEY for those scopes. */
function displayId(id: string): string {
  return id.startsWith(`${SHARED_SCOPE}.`) || id.startsWith(`${GLOBAL_SCOPE}.`) ? id.slice(1) : id
}

export function resolveServiceEnv(serviceSlug: string, input: ResolveInput): ResolvedEnv {
  const errors: ResolveError[] = []
  const memo = new Map<string, string>()
  const dependsOn = { shared: new Set<string>(), global: new Set<string>(), services: new Set<string>() }
  const global = input.global ?? {}
  const self = input.services.get(serviceSlug)
  if (!self) throw new Error(`Unknown service ${serviceSlug}`)

  const lookup = (owner: string, key: string): string | undefined => {
    if (owner === SHARED_SCOPE) return ownString(input.shared, key)
    if (owner === GLOBAL_SCOPE) return ownString(global, key)
    const s = input.services.get(owner)
    if (!s) return undefined
    return ownString(s.vars, key) ?? ownString(s.builtins, key)
  }

  /** unknownService: the head of a dotted key that named no service, so the key was looked up as a plain one. */
  const resolve = (
    owner: string,
    key: string,
    stack: string[],
    forKey: string,
    unknownService?: string,
  ): string => {
    const id = `${owner}.${key}`
    if (owner === GLOBAL_SCOPE) dependsOn.global.add(key)
    const cached = memo.get(id)
    if (cached !== undefined) return cached
    if (stack.includes(id)) {
      errors.push({
        key: forKey,
        message: `Circular reference: ${[...stack, id].map(displayId).join(' → ')}`,
      })
      return ''
    }
    const raw = lookup(owner, key)
    if (raw === undefined && unknownService !== undefined) {
      errors.push({
        key: forKey,
        message: `\${{${key}}}: there is no service named ${unknownService} (it may be deleted or staged for deletion)`,
      })
      return ''
    }
    if (raw === undefined) {
      const where =
        owner === SHARED_SCOPE
          ? 'shared variables'
          : owner === GLOBAL_SCOPE
            ? 'server-wide variables'
            : owner === serviceSlug
              ? 'this service'
              : `service ${owner}`
      errors.push({
        key: forKey,
        message: `\${{${owner === serviceSlug ? key : displayId(id)}}} is not defined in ${where}`,
      })
      return ''
    }
    const value = raw.replace(REFERENCE_RE, (_m, expr: string) => {
      const dot = expr.indexOf('.')
      const head = dot === -1 ? '' : expr.slice(0, dot)
      const rest = dot === -1 ? expr : expr.slice(dot + 1)
      if (head === 'global') return resolve(GLOBAL_SCOPE, rest, [...stack, id], forKey)
      // Server-wide values are the same in every project, so inside them a reference never looks at the project: a
      // dotted name is a server-wide one (names may have dots), whatever services the project has, and one that is
      // not there names something of a project, which they can't.
      if (owner === GLOBAL_SCOPE) {
        if (head !== 'shared' && (!head || ownString(global, expr) !== undefined))
          return resolve(GLOBAL_SCOPE, expr, [...stack, id], forKey)
        errors.push({
          key: forKey,
          message: `\${{${expr}}} in ${displayId(id)}: a server-wide variable can only reference other server-wide variables`,
        })
        return ''
      }
      if (head === 'shared') {
        if (owner === serviceSlug) dependsOn.shared.add(rest)
        return resolve(SHARED_SCOPE, rest, [...stack, id], forKey)
      }
      if (head && input.services.has(head)) {
        if (head !== serviceSlug) dependsOn.services.add(head)
        return resolve(head, rest, [...stack, id], forKey)
      }
      // a plain key (which may itself contain dots) in the same scope; when there is none, a head names a service
      return resolve(owner, expr, [...stack, id], forKey, head || undefined)
    })
    memo.set(id, value)
    return value
  }

  const env: Record<string, string> = {}
  for (const name of INJECTED_BUILTINS) {
    const v = self.builtins[name]
    if (v !== undefined && v !== '') env[name] = v
  }
  for (const key of Object.keys(self.vars)) env[key] = resolve(serviceSlug, key, [], key)
  return { env, errors, dependsOn }
}

/**
 * The other services a service's variables name directly, as the project canvas draws them: its own values, and the
 * shared values those reach (shared variables are no card of their own, so a reference through one is the
 * service's). Unlike `dependsOn.services`, it does not follow into another service's values: api → db → cache draws
 * two arrows, not three. The scoping follows resolveServiceEnv: a dotted name whose head is no service, or is the
 * service itself, is a plain key of the same scope.
 */
export function referencedServices(
  self: string,
  vars: Record<string, string>,
  shared: Record<string, string>,
  services: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>()
  const seenShared = new Set<string>()
  const scan = (value: string, inShared: boolean) => {
    for (const expr of findReferences(value)) {
      const dot = expr.indexOf('.')
      const head = dot === -1 ? '' : expr.slice(0, dot)
      const rest = dot === -1 ? expr : expr.slice(dot + 1)
      if (head === 'global') continue
      if (head === 'shared') visitShared(rest)
      else if (head && head !== self && services.has(head)) out.add(head)
      // a plain key: inside a shared value it is another shared one
      else if (inShared) visitShared(expr)
    }
  }
  const visitShared = (key: string) => {
    if (seenShared.has(key)) return
    seenShared.add(key)
    const value = ownString(shared, key)
    if (value !== undefined) scan(value, true)
  }
  for (const key of Object.keys(vars)) {
    const value = ownString(vars, key)
    if (value !== undefined) scan(value, false)
  }
  return out
}
