import {
  absPathProblem,
  hostnameFor,
  type Mount,
  mountHasTemplates,
  normalizeImageRef,
  primaryRoute,
  type ReachedVariable,
  type ResolvedEnv,
  type ResolvedTemplates,
  type ResolveInput,
  type ResolveScope,
  type ResolveScopeRef,
  resolveServiceEnv,
  resolveSpecTemplates,
  resolveText,
  type ServiceSpec,
  SLUG_RE,
  type Variables,
} from '@space-station/shared'
import type { App } from '#/app.ts'
import { globalSecrets, globalValues, loadGlobalVars } from './global-vars.ts'
import { privateDomain } from './naming.ts'
import { getProject, listServices, type Project, type Service } from './records.ts'
import { secretValues } from './specs.ts'

export function domainNames(app: App): Map<string, string> {
  return new Map(
    app.db.all<{ id: string; name: string }>('SELECT id, name FROM domains').map((d) => [d.id, d.name]),
  )
}

export function builtinsFor(
  project: Project,
  serviceSlug: string,
  spec: ServiceSpec | null,
  domains: ReadonlyMap<string, string>,
  gitSha?: string,
): Record<string, string> {
  const route = spec ? primaryRoute(spec) : null
  const domain = route ? domains.get(route.domainId) : undefined
  return {
    SPACE_STATION_PROJECT: project.slug,
    SPACE_STATION_SERVICE: serviceSlug,
    SPACE_STATION_PRIVATE_DOMAIN: privateDomain(project.slug, serviceSlug),
    SPACE_STATION_PUBLIC_DOMAIN: route && domain ? hostnameFor(route.subdomain, domain) : '',
    SPACE_STATION_GIT_SHA: gitSha ?? '',
  }
}

interface ResolveOptions {
  staged: boolean
  /** SPACE_STATION_GIT_SHA of the service resolved; by default the commit its active deployment runs. */
  gitSha?: string
  domains?: ReadonlyMap<string, string>
}

/**
 * Every service's variables and built-ins, the shared variables and the server-wide ones. A GitHub service's SPACE_STATION_GIT_SHA is the
 * commit its active deployment runs (the one an apply keeps), unless `gitSha` says otherwise for `serviceSlug`.
 */
function resolveInput(
  app: App,
  project: Project,
  services: readonly Service[],
  serviceSlug: string | null,
  opts: ResolveOptions,
): ResolveInput & { services: Map<string, ResolveScope> } {
  const domains = opts.domains ?? domainNames(app)
  const runningCommit = (s: Service) =>
    s.activeDeploymentId
      ? (app.db.get<{ git_sha: string | null }>('SELECT git_sha FROM deployments WHERE id = :id', {
          id: s.activeDeploymentId,
        })?.git_sha ?? undefined)
      : undefined
  const scopes = new Map<string, ResolveScope>()
  for (const s of services) {
    if (opts.staged && s.pendingDelete) continue
    const spec = opts.staged ? (s.draft ?? s.spec) : s.spec
    if (!spec) continue
    // no prototype: a variable name is never mistaken for an Object.prototype member
    const vars: Record<string, string> = Object.create(null)
    for (const [k, v] of Object.entries(spec.variables)) vars[k] = v.value
    const gitSha =
      s.slug === serviceSlug && opts.gitSha !== undefined
        ? opts.gitSha
        : spec.source.type === 'github'
          ? runningCommit(s)
          : undefined
    scopes.set(s.slug, { vars, builtins: builtinsFor(project, s.slug, spec, domains, gitSha) })
  }
  const sharedVars = opts.staged ? (project.sharedDraft ?? project.shared) : project.shared
  const shared: Record<string, string> = Object.create(null)
  for (const [k, v] of Object.entries(sharedVars)) shared[k] = v.value
  return { shared, global: globalValues(loadGlobalVars(app)), services: scopes }
}

/**
 * The image reference a deployment records (image_ref) for an image name as resolved: normalized, as pulls and the
 * cleanup compare them. Null for a GitHub source.
 */
export function resolvedImageRef(image: string | null): string | null {
  return image === null ? null : normalizeImageRef(image)
}

/** A service resolved: its env, and its image name and mounts (`templates`), whose errors and dependencies it has. */
export interface ResolvedService extends ResolvedEnv {
  templates: ResolvedTemplates
}

/**
 * Resolves a service's environment against the project's other services and shared variables, and the references in
 * its image name and mounts (packages/shared/src/templates.ts) with them: `errors` and `dependsOn` are of both, so
 * what does not resolve in a path blocks an apply and fails a deploy as a variable does, and a server-wide variable a
 * path uses makes the service a pending redeploy when it changes. staged = true previews the result of applying every
 * staged change (drafts and the shared draft).
 */
export function resolveEnv(
  app: App,
  project: Project,
  services: readonly Service[],
  serviceSlug: string,
  opts: ResolveOptions,
): ResolvedService {
  const input = resolveInput(app, project, services, serviceSlug, opts)
  if (!input.services.has(serviceSlug)) throw new Error(`Service ${serviceSlug} has no spec to resolve`)
  const env = resolveServiceEnv(serviceSlug, input)
  const svc = services.find((s) => s.slug === serviceSlug)
  const spec = svc ? (opts.staged ? (svc.draft ?? svc.spec) : svc.spec) : null
  if (!spec) throw new Error(`Service ${serviceSlug} has no spec to resolve`)
  const templates = resolveSpecTemplates(spec, serviceSlug, input)
  const dependsOn = env.dependsOn
  for (const k of ['shared', 'global', 'services'] as const)
    for (const v of templates.dependsOn[k]) dependsOn[k].add(v)
  return { ...env, errors: [...env.errors, ...templates.errors], dependsOn, templates }
}

/**
 * Where `resolveTexts` resolves, with everything staged (what the next deploy gets): as a value of a service, of a
 * service the New service dialog has not staged yet (`draft`, whose values are the dialog's), of the project's shared
 * variables, or of the server-wide ones.
 */
export type ResolveWhere =
  | { kind: 'service'; project: Project; services: readonly Service[]; slug: string }
  | {
      kind: 'draft'
      project: Project
      services: readonly Service[]
      slug: string
      /** The draft's plain values. */
      values: Record<string, string>
      /** The names of its secrets: what reaches one is secret, so their values are never needed. */
      secrets: readonly string[]
    }
  | { kind: 'shared'; project: Project; services: readonly Service[] }
  | { kind: 'global' }

/**
 * The image name of a service's applied settings as a deploy of them would resolve its references (with what is
 * applied): what the update checks ask the registry about. Null with why, when it does not resolve; null for a GitHub
 * source.
 */
export function resolveAppliedImage(app: App, svc: Service): { image: string | null; error: string | null } {
  const project = getProject(app, svc.projectId)
  if (!project || !svc.spec) return { image: null, error: 'The service has no applied settings' }
  try {
    const r = resolveEnv(app, project, listServices(app, project.id), svc.slug, { staged: false })
    const errors = r.templates.errors.filter((e) => e.key === 'Image').map((e) => e.message)
    return errors.length
      ? { image: null, error: `The image name does not resolve: ${errors.join('; ')}` }
      : { image: r.templates.image, error: null }
  } catch (err) {
    return { image: null, error: (err as Error).message }
  }
}

/** A mount as resolved, when it resolved to a volume name and paths a mount can have. */
function usableMount(m: Mount): boolean {
  if (mountHasTemplates(m) || absPathProblem(m.target) !== null) return false
  return m.type === 'volume' ? SLUG_RE.test(m.volume) : absPathProblem(m.source) === null
}

/** Resolves the references in a service's mounts, for mountResolver. */
export type MountResolver = (s: Service, spec: ServiceSpec | null, staged: boolean) => ServiceSpec | null

/**
 * Reads specs with the references in their mounts resolved (packages/shared/src/templates.ts), for what tells volumes
 * and host folders by the names and paths Docker sees: who uses a volume (core/usage.ts), the review's shared-volume
 * warning, the volumes a delete removes. `staged`: resolved with everything staged, as the next apply would, rather
 * than with what is applied. A spec without references in its mounts is returned as it is; a mount whose references
 * do not resolve (or resolve to no volume name or path) is left out. Each project is read once, and only when a
 * service of it has references in a mount.
 */
export function mountResolver(app: App): MountResolver {
  const inputs = new Map<string, ResolveInput | null>()
  let domains: ReadonlyMap<string, string> | undefined
  return (s, spec, staged) => {
    if (!spec?.mounts.some(mountHasTemplates)) return spec
    const key = `${s.projectId}/${staged}`
    let input = inputs.get(key)
    if (input === undefined) {
      const project = getProject(app, s.projectId)
      domains ??= domainNames(app)
      input = project
        ? resolveInput(app, project, listServices(app, project.id), null, { staged, domains })
        : null
      inputs.set(key, input)
    }
    let mounts: Mount[] = []
    try {
      if (input) mounts = resolveSpecTemplates(spec, s.slug, input).mounts
    } catch {
      // not in the project's scope (staged for deletion): only the mounts without references below
      mounts = spec.mounts
    }
    return { ...spec, mounts: mounts.filter(usableMount) }
  }
}

/** A text resolved for the browser: its value, or null when it reaches a secret (`secret`), and what failed. */
export interface TextResolution {
  value: string | null
  secret: boolean
  errors: string[]
}

/** The scope a draft is resolved in: never a slug (no '@' in one), so it cannot stand for a service of the project. */
const DRAFT_SCOPE = '@draft'

/**
 * The references in each text, resolved as in a value of `where` with everything staged. A text that reaches a
 * secret variable, directly or through other values, gives no value: the browser gets a secret's value only from an
 * audited reveal.
 */
export function resolveTexts(app: App, where: ResolveWhere, texts: readonly string[]): TextResolution[] {
  const globals = loadGlobalVars(app)
  let input: ResolveInput
  let scope: ResolveScopeRef
  /** Secret flags, by the variable read. */
  let isSecret: (r: ReachedVariable) => boolean
  if (where.kind === 'global') {
    input = { shared: {}, global: globalValues(globals), services: new Map() }
    scope = { kind: 'global' }
    isSecret = (r) => r.scope === 'global' && !!ownVariable(globals, r.key)?.secret
  } else {
    const full = resolveInput(app, where.project, where.services, null, { staged: true })
    input = full
    const shared = where.project.sharedDraft ?? where.project.shared
    const stagedVars = (slug: string): Variables => {
      const s = where.services.find((x) => x.slug === slug && !x.pendingDelete)
      return (s?.draft ?? s?.spec)?.variables ?? {}
    }
    const draftSecrets = where.kind === 'draft' ? new Set(where.secrets) : new Set<string>()
    if (where.kind === 'draft') {
      const vars: Record<string, string> = Object.create(null)
      for (const [k, v] of Object.entries(where.values)) vars[k] = v
      for (const k of where.secrets) vars[k] = ''
      full.services.set(DRAFT_SCOPE, {
        vars,
        builtins: builtinsFor(where.project, where.slug, null, domainNames(app)),
      })
    }
    scope =
      where.kind === 'shared'
        ? { kind: 'shared' }
        : { kind: 'service', slug: where.kind === 'draft' ? DRAFT_SCOPE : where.slug }
    isSecret = (r) =>
      r.scope === 'global'
        ? !!ownVariable(globals, r.key)?.secret
        : r.scope === 'shared'
          ? !!ownVariable(shared, r.key)?.secret
          : r.slug === DRAFT_SCOPE
            ? draftSecrets.has(r.key)
            : !!ownVariable(stagedVars(r.slug ?? ''), r.key)?.secret
  }
  return texts.map((text) => {
    try {
      const r = resolveText(text, scope, input)
      const secret = r.reached.some(isSecret)
      return { value: secret ? null : r.value, secret, errors: r.errors.map((e) => e.message) }
    } catch (err) {
      // a service staged for deletion has no scope to resolve in
      return { value: null, secret: false, errors: [(err as Error).message] }
    }
  })
}

/** A variable of a map by name, never an Object.prototype member. */
function ownVariable(vars: Variables, key: string): Variables[string] | undefined {
  return Object.hasOwn(vars, key) ? vars[key] : undefined
}

/** Which settings to read secrets from: the applied ones, or (staged) the drafts where there are any. */
interface SecretsOptions {
  staged?: boolean
}

const sharedVarsOf = (project: Project, opts: SecretsOptions) =>
  opts.staged ? (project.sharedDraft ?? project.shared) : project.shared
const variablesOf = (s: Service, opts: SecretsOptions) =>
  (opts.staged ? (s.draft ?? s.spec) : s.spec)?.variables ?? {}

/**
 * Every secret value a service's env could contain (own + shared + referenced), as written, for log redaction.
 * staged = true reads the staged settings instead, which mark a variable secret before it is applied.
 */
export function secretsFor(
  project: Project,
  services: readonly Service[],
  opts: SecretsOptions = {},
): string[] {
  const out: string[] = []
  for (const v of Object.values(sharedVarsOf(project, opts))) if (v.secret) out.push(v.value)
  for (const s of services)
    for (const v of Object.values(variablesOf(s, opts))) if (v.secret) out.push(v.value)
  return out
}

/** A scope only resolvedSecrets uses: '@' is never part of a service slug, nor of a reference. */
const SHARED_SECRETS_SCOPE = '@shared-secrets'

/**
 * The resolved values of every secret variable (own, shared and referenced). A secret that embeds a reference, e.g.
 * `redis://:pw@${{redis.SPACE_STATION_PRIVATE_DOMAIN}}`, only ever shows up resolved: secretsFor has it as written.
 * staged = true resolves the staged settings instead, as secretsFor reads them.
 */
export function resolvedSecrets(
  app: App,
  project: Project,
  services: readonly Service[],
  domains?: ReadonlyMap<string, string>,
  opts: SecretsOptions = {},
): string[] {
  const input = resolveInput(app, project, services, null, { staged: !!opts.staged, domains })
  const out: string[] = []
  const collect = (slug: string, keys: string[], scopes = input.services) => {
    if (!keys.length || !scopes.has(slug)) return
    const { env } = resolveServiceEnv(slug, { shared: input.shared, global: input.global, services: scopes })
    for (const k of keys) {
      const v = env[k]
      if (v) out.push(v)
    }
  }
  const secretKeys = (vars: Record<string, { secret: boolean }>) =>
    Object.entries(vars).flatMap(([k, v]) => (v.secret ? [k] : []))
  for (const s of services) collect(s.slug, secretKeys(variablesOf(s, opts)))
  // shared values resolve in the shared scope: through a scope whose variables reference them
  const shared = secretKeys(sharedVarsOf(project, opts))
  const vars: Record<string, string> = Object.create(null)
  for (const k of shared) vars[k] = `\${{shared.${k}}}`
  collect(
    SHARED_SECRETS_SCOPE,
    shared,
    new Map(input.services).set(SHARED_SECRETS_SCOPE, { vars, builtins: {} }),
  )
  return out
}

/**
 * What a deployment's output (log lines, errors) must never show: every secret of the project as stored and as
 * resolved, and the deployment's own secrets as it deployed them (a rollback deploys older values).
 */
export function deploymentSecrets(
  app: App,
  project: Project,
  services: readonly Service[],
  spec: ServiceSpec,
  env: Record<string, string>,
): string[] {
  const own = Object.entries(spec.variables).flatMap(([k, v]) => {
    const resolved = v.secret ? env[k] : undefined
    return resolved ? [resolved] : []
  })
  return [
    ...secretsFor(project, services),
    ...resolvedSecrets(app, project, services),
    ...globalSecrets(app),
    ...secretValues(spec.variables),
    ...own,
  ]
}
