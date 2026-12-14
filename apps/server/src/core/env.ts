import {
  hostnameFor,
  primaryRoute,
  type ResolvedEnv,
  type ResolveInput,
  type ResolveScope,
  resolveServiceEnv,
  type ServiceSpec,
} from '@space-station/shared'
import type { App } from '#/app.ts'
import { globalSecrets, globalValues, loadGlobalVars } from './global-vars.ts'
import { privateDomain } from './naming.ts'
import type { Project, Service } from './records.ts'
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
 * Resolves a service's environment against the project's other services and shared variables.
 * staged = true previews the result of applying every staged change (drafts and the shared draft).
 */
export function resolveEnv(
  app: App,
  project: Project,
  services: readonly Service[],
  serviceSlug: string,
  opts: ResolveOptions,
): ResolvedEnv {
  const input = resolveInput(app, project, services, serviceSlug, opts)
  if (!input.services.has(serviceSlug)) throw new Error(`Service ${serviceSlug} has no spec to resolve`)
  return resolveServiceEnv(serviceSlug, input)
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
