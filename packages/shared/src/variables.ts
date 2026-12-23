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
  /**
   * Whether a variable is a secret, for errors that name what a text resolved to (templates.ts): none is when left
   * out.
   */
  isSecret?: (r: ReachedVariable) => boolean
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

/** Whether a text has a `${{…}}` reference in it. */
export function hasReferences(text: string): boolean {
  return findReferences(text).length > 0
}

/**
 * Where a text is resolved, which decides what a plain `${{KEY}}` names, as inside a value there: a variable of the
 * service, a shared variable, or a server-wide one.
 */
export type ResolveScopeRef = { kind: 'service'; slug: string } | { kind: 'shared' } | { kind: 'global' }

/** A variable a resolution read, through any number of references. */
export interface ReachedVariable {
  scope: 'service' | 'shared' | 'global'
  /** The service, for scope 'service'. */
  slug?: string
  key: string
}

export interface ResolvedText {
  value: string
  errors: ResolveError[]
  dependsOn: ResolvedEnv['dependsOn']
  /** Every variable whose value went into `value` (a built-in counts as its service's), for telling secrets. */
  reached: ReachedVariable[]
}

/**
 * The resolver behind resolveServiceEnv and resolveText. `serviceSlug`: the service resolved for, whose own values'
 * references to shared variables and to other services are its dependencies; null for a text of the shared or
 * server-wide scope.
 */
function createResolver(serviceSlug: string | null, input: ResolveInput) {
  const errors: ResolveError[] = []
  const memo = new Map<string, string>()
  const dependsOn = { shared: new Set<string>(), global: new Set<string>(), services: new Set<string>() }
  const reached = new Map<string, ReachedVariable>()
  const global = input.global ?? {}

  const lookup = (owner: string, key: string): string | undefined => {
    if (owner === SHARED_SCOPE) return ownString(input.shared, key)
    if (owner === GLOBAL_SCOPE) return ownString(global, key)
    const s = input.services.get(owner)
    if (!s) return undefined
    return ownString(s.vars, key) ?? ownString(s.builtins, key)
  }

  /**
   * The references of a text of `owner`'s scope, replaced by their values. `id`: the variable whose value the text
   * is, null for a text of no variable (resolveText).
   */
  const expand = (owner: string, text: string, stack: string[], forKey: string, id: string | null): string =>
    text.replace(REFERENCE_RE, (_m, expr: string) => {
      const dot = expr.indexOf('.')
      const head = dot === -1 ? '' : expr.slice(0, dot)
      const rest = dot === -1 ? expr : expr.slice(dot + 1)
      const inner = id === null ? stack : [...stack, id]
      if (head === 'global') return resolve(GLOBAL_SCOPE, rest, inner, forKey)
      // Server-wide values are the same in every project, so inside them a reference never looks at the project: a
      // dotted name is a server-wide one (names may have dots), whatever services the project has, and one that is
      // not there names something of a project, which they can't.
      if (owner === GLOBAL_SCOPE) {
        if (head !== 'shared' && (!head || ownString(global, expr) !== undefined))
          return resolve(GLOBAL_SCOPE, expr, inner, forKey)
        errors.push({
          key: forKey,
          message: `\${{${expr}}}${id === null ? '' : ` in ${displayId(id)}`}: a server-wide variable can only reference other server-wide variables`,
        })
        return ''
      }
      if (head === 'shared') {
        if (owner === serviceSlug) dependsOn.shared.add(rest)
        return resolve(SHARED_SCOPE, rest, inner, forKey)
      }
      if (head && input.services.has(head)) {
        if (head !== serviceSlug) dependsOn.services.add(head)
        return resolve(head, rest, inner, forKey)
      }
      // a plain key (which may itself contain dots) in the same scope; when there is none, a head names a service
      return resolve(owner, expr, inner, forKey, head || undefined)
    })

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
    reached.set(
      id,
      owner === SHARED_SCOPE
        ? { scope: 'shared', key }
        : owner === GLOBAL_SCOPE
          ? { scope: 'global', key }
          : { scope: 'service', slug: owner, key },
    )
    const value = expand(owner, raw, stack, forKey, id)
    memo.set(id, value)
    return value
  }

  return { resolve, expand, errors, dependsOn, reached }
}

export function resolveServiceEnv(serviceSlug: string, input: ResolveInput): ResolvedEnv {
  const self = input.services.get(serviceSlug)
  if (!self) throw new Error(`Unknown service ${serviceSlug}`)
  const r = createResolver(serviceSlug, input)
  const env: Record<string, string> = {}
  for (const name of INJECTED_BUILTINS) {
    const v = self.builtins[name]
    if (v !== undefined && v !== '') env[name] = v
  }
  for (const key of Object.keys(self.vars)) env[key] = r.resolve(serviceSlug, key, [], key)
  return { env, errors: r.errors, dependsOn: r.dependsOn }
}

/**
 * Resolves the references in any text (an image name, a path, a reference hovered in the editor) as they would
 * resolve inside a value of `scope`. Errors carry `forKey` as their key.
 */
export function resolveText(
  text: string,
  scope: ResolveScopeRef,
  input: ResolveInput,
  forKey = '',
): ResolvedText {
  if (scope.kind === 'service' && !input.services.has(scope.slug))
    throw new Error(`Unknown service ${scope.slug}`)
  const r = createResolver(scope.kind === 'service' ? scope.slug : null, input)
  const owner = scope.kind === 'service' ? scope.slug : scope.kind === 'shared' ? SHARED_SCOPE : GLOBAL_SCOPE
  const value = r.expand(owner, text, [], forKey, null)
  return { value, errors: r.errors, dependsOn: r.dependsOn, reached: [...r.reached.values()] }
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
