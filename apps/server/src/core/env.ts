import {
  absPathProblem,
  BUILTIN_VARIABLES,
  findReferences,
  hasReferences,
  hostnameFor,
  type Mount,
  mountHasTemplates,
  normalizeImageRef,
  primaryRoute,
  REFERENCE_RE,
  type ReachedVariable,
  type ResolvedEnv,
  type ResolvedTemplates,
  type ResolvedText,
  type ResolveInput,
  type ResolveScope,
  type ResolveScopeRef,
  resolveServiceEnv,
  resolveSpecTemplates,
  resolveText,
  type ServiceSpec,
  SLUG_RE,
  type Source,
  type Variables,
} from '@space-station/shared'
import type { App } from '#/app.ts'
import { createRedactor } from '#/security/redact.ts'
import { globalSecrets, loadGlobalVars } from './global-vars.ts'
import { privateDomain } from './naming.ts'
import {
  type DeploymentRow,
  deploymentEnv,
  deploymentSettings,
  getProject,
  getService,
  listServices,
  type Project,
  type Service,
} from './records.ts'
import { ownVariable, plainValues } from './specs.ts'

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
  /** What a pass over many services of the project prepared once (projectInputs); its domains are used then. */
  inputs?: ProjectInputs
}

/** What resolveInput gives: with every service's scope, and which variables are secrets. */
type ProjectInput = ResolveInput & {
  services: ReadonlyMap<string, ResolveScope>
  isSecret: (r: ReachedVariable) => boolean
}

/** The commits these deployments run, in one query however many there are; null for one that has none yet. */
function deployedCommits(app: App, ids: readonly string[]): Map<string, string | null> {
  if (!ids.length) return new Map()
  const rows = app.db.all<{ id: string; git_sha: string | null }>(
    'SELECT id, git_sha FROM deployments WHERE id IN (SELECT value FROM json_each(:ids))',
    { ids: JSON.stringify(ids) },
  )
  return new Map(rows.map((r) => [r.id, r.git_sha]))
}

/**
 * Every service's variables and built-ins, the shared variables and the server-wide ones, and which of them are
 * secrets in the same settings. A GitHub service's SPACE_STATION_GIT_SHA is the commit its active deployment runs (the
 * one an apply keeps).
 */
function resolveInput(
  app: App,
  project: Project,
  services: readonly Service[],
  opts: Pick<ResolveOptions, 'staged' | 'domains'>,
): ProjectInput {
  const domains = opts.domains ?? domainNames(app)
  const included = services.flatMap((s) => {
    if (opts.staged && s.pendingDelete) return []
    const spec = opts.staged ? (s.draft ?? s.spec) : s.spec
    return spec ? [{ s, spec, running: spec.source.type === 'github' ? s.activeDeploymentId : null }] : []
  })
  const commits = deployedCommits(
    app,
    included.flatMap(({ running }) => running ?? []),
  )
  const scopes = new Map<string, ResolveScope>()
  const variables = new Map<string, Variables>()
  for (const { s, spec, running } of included) {
    variables.set(s.slug, spec.variables)
    const gitSha = running ? (commits.get(running) ?? undefined) : undefined
    scopes.set(s.slug, {
      vars: plainValues(spec.variables),
      builtins: builtinsFor(project, s.slug, spec, domains, gitSha),
    })
  }
  const sharedVars = opts.staged ? (project.sharedDraft ?? project.shared) : project.shared
  const globals = loadGlobalVars(app)
  const isSecret = (r: ReachedVariable) => {
    const vars =
      r.scope === 'global' ? globals : r.scope === 'shared' ? sharedVars : variables.get(r.slug ?? '')
    return !!ownVariable(vars, r.key)?.secret
  }
  return { shared: plainValues(sharedVars), global: plainValues(globals), services: scopes, isSecret }
}

/** A project's resolve input: with what is applied, or (`staged`) with everything staged. */
export type ProjectInputs = (staged: boolean) => ProjectInput

/**
 * The resolve inputs of a project, for a pass that resolves many of its services (derivedRedeploys, the review, a
 * mountResolver): one input holds the variables of every service, so making it again for each of them is quadratic
 * work. Each is made when it is first asked for, and kept; an input that cannot be made (a server-wide value that
 * cannot be opened) throws at every asking, so each service still reports it. Only for work done at once: what changes
 * meanwhile is not seen.
 */
export function projectInputs(
  app: App,
  project: Project,
  services: readonly Service[],
  domains?: ReadonlyMap<string, string>,
): ProjectInputs {
  const made = new Map<boolean, ProjectInput>()
  return (staged) => {
    const input = made.get(staged) ?? resolveInput(app, project, services, { staged, domains })
    made.set(staged, input)
    return input
  }
}

/** The input with another commit as one service's SPACE_STATION_GIT_SHA; the input itself stays as it is. */
function withCommit(input: ProjectInput, slug: string, gitSha: string): ProjectInput {
  const scope = input.services.get(slug)
  if (!scope) return input
  const builtins = { ...scope.builtins, SPACE_STATION_GIT_SHA: gitSha }
  return { ...input, services: new Map(input.services).set(slug, { ...scope, builtins }) }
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
  const prepared = opts.inputs?.(opts.staged) ?? resolveInput(app, project, services, opts)
  const input = opts.gitSha === undefined ? prepared : withCommit(prepared, serviceSlug, opts.gitSha)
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
 * source. `known`: its project and the project's services, when the caller has them (a list of cards), as reading
 * them opens every variable of the project.
 */
export function resolveAppliedImage(
  app: App,
  svc: Service,
  known?: { project: Project; services: readonly Service[] },
): { image: string | null; error: string | null } {
  const project = known?.project ?? getProject(app, svc.projectId)
  if (!project || !svc.spec) return { image: null, error: 'The service has no applied settings' }
  try {
    const services = known?.services ?? listServices(app, project.id)
    const input = resolveInput(app, project, services, { staged: false })
    const r = resolveSpecTemplates(svc.spec, svc.slug, input)
    const errors = r.errors.filter((e) => e.key === 'Image').map((e) => e.message)
    return errors.length
      ? { image: null, error: `The image name does not resolve: ${errors.join('; ')}` }
      : { image: r.image, error: null }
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
  const projects = new Map<string, ProjectInputs | null>()
  let domains: ReadonlyMap<string, string> | undefined
  return (s, spec, staged) => {
    if (!spec?.mounts.some(mountHasTemplates)) return spec
    let inputs = projects.get(s.projectId)
    if (inputs === undefined) {
      const project = getProject(app, s.projectId)
      domains ??= domainNames(app)
      inputs = project ? projectInputs(app, project, listServices(app, project.id), domains) : null
      projects.set(s.projectId, inputs)
    }
    const input = inputs?.(staged)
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
  let input: ResolveInput
  let scope: ResolveScopeRef
  let isSecret: (r: ReachedVariable) => boolean
  if (where.kind === 'global') {
    const globals = loadGlobalVars(app)
    input = { shared: {}, global: plainValues(globals), services: new Map() }
    scope = { kind: 'global' }
    isSecret = (r) => r.scope === 'global' && !!ownVariable(globals, r.key)?.secret
  } else {
    const full = resolveInput(app, where.project, where.services, { staged: true })
    input = full
    isSecret = full.isSecret
    if (where.kind === 'draft') {
      const draftSecrets = new Set(where.secrets)
      isSecret = (r) => (r.slug === DRAFT_SCOPE ? draftSecrets.has(r.key) : full.isSecret(r))
      const vars: Record<string, string> = Object.create(null)
      for (const [k, v] of Object.entries(where.values)) vars[k] = v
      for (const k of where.secrets) vars[k] = ''
      const builtins = builtinsFor(where.project, where.slug, null, domainNames(app))
      input = { ...full, services: new Map(full.services).set(DRAFT_SCOPE, { vars, builtins }) }
    }
    scope =
      where.kind === 'shared'
        ? { kind: 'shared' }
        : { kind: 'service', slug: where.kind === 'draft' ? DRAFT_SCOPE : where.slug }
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

/**
 * Tells which texts of a service reach a secret variable, directly or through other values, as its settings are now:
 * applied or staged, so one made plain in a staged edit still hides the value it had. For what a text resolved to
 * earlier (a deployment's image name and mounts), which resolveTexts does not give. A text whose reference is gone
 * since reaches nothing. The project is read once, for the first text with references; `services`: its services, when
 * the caller has them; `inputs`: what a pass over them prepared (projectInputs).
 */
export function secretTexts(
  app: App,
  project: Project,
  slug: string,
  services?: readonly Service[],
  inputs?: ProjectInputs,
): (text: string) => boolean {
  const known = new Map<string, boolean>()
  let views: ProjectInput[] | undefined
  const read = () => {
    const input = inputs ?? projectInputs(app, project, services ?? listServices(app, project.id))
    // not in scope: never applied, or staged for deletion
    return [input(false), input(true)].filter((view) => view.services.has(slug))
  }
  return (text) => {
    if (!hasReferences(text)) return false
    let secret = known.get(text)
    if (secret === undefined) {
      views ??= read()
      secret = views.some((view) =>
        resolveText(text, { kind: 'service', slug }, view).reached.some(view.isSecret),
      )
      known.set(text, secret)
    }
    return secret
  }
}

/** A project as a pass over many image names reads it once (secretImageName). */
interface ReadProject {
  project: Project
  services: readonly Service[]
  inputs: ProjectInputs
}

/**
 * The image name of a service's settings, as written, when it reaches a secret variable now (secretTexts), else null.
 * For a caller that must not fail on it: a name that cannot be looked up counts as one that does. `read`: the projects
 * read already, for a caller that asks about many names at once; it fills up as they are needed.
 */
export function secretImageName(
  app: App,
  projectId: string,
  slug: string,
  source: Source | undefined,
  read = new Map<string, ReadProject>(),
): string | null {
  if (source?.type !== 'image' || !hasReferences(source.image)) return null
  try {
    let known = read.get(projectId)
    if (!known) {
      const project = getProject(app, projectId)
      if (!project) return null
      const services = listServices(app, project.id)
      known = { project, services, inputs: projectInputs(app, project, services) }
      read.set(projectId, known)
    }
    const { project, services, inputs } = known
    return secretTexts(app, project, slug, services, inputs)(source.image) ? source.image : null
  } catch {
    return source.image
  }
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
 * staged = true resolves the staged settings instead, as secretsFor reads them. `values`: the settings that give the
 * values, when not the ones that say which variables are secret.
 */
export function resolvedSecrets(
  app: App,
  project: Project,
  services: readonly Service[],
  domains?: ReadonlyMap<string, string>,
  opts: SecretsOptions = {},
  values: SecretsOptions = opts,
): string[] {
  const input = resolveInput(app, project, services, { staged: !!values.staged, domains })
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
 * What each reference of a text gave, read back from what the text resolved to by the parts around them. Where one
 * value ends and the next begins can be unclear: nothing stands between them, or what does is in a value too
 * (`:` and `@` in the password of a URL). So each part is looked for at the first place it can have and at the last: a
 * reference has every value between those, one when they are the same. Null for a value that is not of this text.
 */
function referencedValues(text: string, resolved: string): string[][] | null {
  // the expressions REFERENCE_RE captures stand between the parts
  const parts = text.split(REFERENCE_RE).filter((_, i) => i % 2 === 0)
  const first = parts[0] ?? ''
  const last = parts.at(-1) ?? ''
  const between = parts.slice(1, -1)
  const from = first.length
  const to = resolved.length - last.length
  if (to < from || !resolved.startsWith(first) || !resolved.endsWith(last)) return null
  const starts = [[from], ...between.map((): number[] => [])]
  const ends = [...between.map((): number[] => []), [to]]
  let at = from
  for (const [i, part] of between.entries()) {
    at = resolved.indexOf(part, at)
    if (at === -1 || at + part.length > to) return null
    ends[i]?.push(at)
    at += part.length
    starts[i + 1]?.push(at)
  }
  // from the end: each part has a place there, as it has one from the start
  at = to
  for (const [i, part] of [...between.entries()].toReversed()) {
    at = resolved.lastIndexOf(part, at - part.length)
    ends[i]?.push(at)
    starts[i + 1]?.push(at + part.length)
  }
  return starts.map((begin, i) => {
    const values = begin.flatMap((a) =>
      (ends[i] ?? []).flatMap((b) => (a <= b ? [resolved.slice(a, b)] : [])),
    )
    return [...new Set(values)]
  })
}

/**
 * What a deployment's variables got from secrets that have another value by now, or are gone: a secret saved since, or
 * a rollback, which deploys older values. Nothing keeps such a value by itself, and in a plain variable
 * (`postgres://app:${{shared.PASSWORD}}@db`) it would show. It is read back from the resolved one, all of which is
 * hidden too where that is unclear. But when a plain value beside it changed, which explains the difference, a
 * reference that can have given its value of today is taken as unchanged: that is hidden as today's secret, and the
 * rest stays readable. One that is gone may have been to a secret, so it counts as one, but not a built-in, nor a
 * variable of the deployment itself, which says whether it is.
 */
function formerSecrets(
  slug: string,
  variables: Variables,
  env: Record<string, string>,
  secret: (text: string) => boolean,
  input: ProjectInput,
): string[] {
  const now = (text: string, services = input.services): ResolvedText | null =>
    services.has(slug) ? resolveText(text, { kind: 'service', slug }, { ...input, services }) : null
  const builtins = input.services.get(slug)?.builtins ?? {}
  const asDeployed = new Map(input.services).set(slug, { vars: plainValues(variables), builtins })
  const ref = (expr: string) => `\${{${expr}}}`
  const builtin = (expr: string) => Object.hasOwn(BUILTIN_VARIABLES, expr.slice(expr.indexOf('.') + 1))
  const gone = (expr: string) => !builtin(expr) && !!now(ref(expr), asDeployed)?.errors.length
  return Object.entries(variables).flatMap(([key, { value: text }]) => {
    const then = env[key]
    if (!then || !hasReferences(text) || now(text)?.value === then) return []
    const exprs = findReferences(text)
    const hides = exprs.map((expr) => gone(expr) || secret(ref(expr)))
    if (!hides.includes(true)) return []
    const values = referencedValues(text, then)
    if (!values) return [then]
    const today = exprs.map((expr) => now(ref(expr))?.value ?? '')
    const same = values.map((v, i) => v.includes(today[i] ?? ''))
    // when none did, a secret changed, and what reads as its value of today can be a part of the old one
    const plainChanged = same.some((is, i) => !is && !hides[i])
    const former = values.flatMap((v, i) =>
      !hides[i] || (plainChanged && same[i] && today[i]) ? [] : v.filter((value) => value !== today[i]),
    )
    return former.length && values.some((v) => v.length > 1) ? [then, ...former] : former
  })
}

/**
 * The secrets of a project and the server-wide ones. What is secret is what the settings say now, applied or only
 * staged: a staged one as it is written, and with the value that is applied, as no app has got the new one.
 */
function projectSecrets(app: App, project: Project, services: readonly Service[]): string[] {
  return [
    ...resolvedSecrets(app, project, services),
    ...resolvedSecrets(app, project, services, undefined, { staged: true }, { staged: false }),
    ...secretsFor(project, services, { staged: true }),
    ...globalSecrets(app),
  ]
}

/** What stands in place of a deployment's texts when the secrets of its project cannot be read. */
const NOT_SHOWN = 'Not shown, as the secrets to hide in it cannot be read'

/**
 * Masks what the deployments of a service write: as it is stored, as a message quotes it, and again as a page shows it,
 * since a variable can have been made secret meanwhile. It hides the secrets of the project and the server, and those
 * that the deployments it is given got: the ones a text is about, as a recovery writes in the log of one about the
 * container of another.
 *
 * The project is read once, for the first of them, so a list costs one read. It never throws, as no deploy, recovery or
 * page may end for it: when the secrets cannot be read, nothing is shown. Only a service of the project whose settings
 * cannot be read is left out, as everywhere.
 */
export function deploymentMask(
  app: App,
  serviceId: string,
): (...deployments: (DeploymentRow | null | undefined)[]) => (text: string) => string {
  const read = () => {
    const service = getService(app, serviceId)
    const project = service && getProject(app, service.projectId)
    if (!project) throw new Error('The service is gone')
    const services = listServices(app, project.id)
    const inputs = projectInputs(app, project, services)
    const reachesSecret = secretTexts(app, project, service.slug, services, inputs)
    /** The secrets the deployment got, its own and through references, also when they have another value since. */
    const got = (d: DeploymentRow): string[] => {
      const { variables } = deploymentSettings(app, d)
      const env = deploymentEnv(app, d)
      // its own by today's settings too: one that was made secret since, or refers to a secret only now, and got another
      // value has the old one nowhere else
      const own = Object.entries(variables).filter(([key, then]) =>
        [variables, service.spec?.variables, service.draft?.variables].some((vars) => {
          const v = ownVariable(vars, key)
          return v?.secret || (!!v && reachesSecret(v.value) && !reachesSecret(then.value))
        }),
      )
      return [
        ...own.flatMap(([key, v]) => [v.value, env[key] ?? '']),
        ...formerSecrets(service.slug, variables, env, reachesSecret, inputs(false)),
      ]
    }
    return { secrets: projectSecrets(app, project, services), got }
  }
  let known: ReturnType<typeof read> | undefined
  return (...deployments) => {
    try {
      known ??= read()
      const secrets = [...known.secrets]
      for (const d of deployments) {
        try {
          if (d) secrets.push(...known.got(d))
        } catch (err) {
          // its settings do not load any more: what it wrote was masked with its own secrets when it was stored
          app.log.debug({ err, deployment: d?.id }, 'cannot read the secrets of a deployment')
        }
      }
      return createRedactor(secrets)
    } catch (err) {
      app.log.warn(
        { err, service: serviceId },
        'cannot read the secrets to hide in what its deployments wrote',
      )
      return () => NOT_SHOWN
    }
  }
}
