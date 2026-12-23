/**
 * Importing a Compose file or `docker run` commands: what the import would stage (`imports.preview`), and staging it
 * (`imports.stage`). Nothing runs: the services land as staged changes of a project, new or existing, to review and
 * deploy like any other.
 *
 * The draft (compose.ts, docker-run.ts) becomes services of the project here, against what the server already has:
 *
 * - Slugs from the file's names, made unique in the project and checked as a new service's (core/slugs.ts).
 * - Volumes named `<project>-<name>`, never one a service already keeps its data in (uniqueVolumeName), so an import
 *   never shares a database's folder by accident. An external Compose volume is the server's volume of its name.
 * - A variable whose value is the same secret as a variable of a service it depends on becomes a reference to that
 *   one (`DB_PASSWORD: ${{db.POSTGRES_PASSWORD}}`), so the two stay one value, and the canvas draws the arrow.
 * - A secret whose value is a placeholder (`changeme`, `example`, `<your password>`) is replaced with a random value
 *   when asked (`generateSecrets`), the same value wherever the file had the same placeholder. Only when every place
 *   the placeholder appears is a whole secret's value: a placeholder also written inside another value (a URL), in a
 *   plain variable or in a command (`redis-server --requirepass changeme`) is left, with a warning to change it.
 * - Host ports another service (or Space station, or the proxy) already maps get a warning; the review refuses them.
 *
 * The preview echoes no secret value: the browser has the text it sent, and what the import generated it never sees.
 */
import { randomBytes } from 'node:crypto'
import { readdirSync } from 'node:fs'
import {
  type DotenvResult,
  hasReferences,
  idSchema,
  looksSecret,
  MAX_DEPENDENCIES,
  MAX_PORTS,
  type Mount,
  numberedSlug,
  parseDotenv,
  type ServiceSpec,
  SLUG_RE,
  serviceSpecSchema,
  slugify,
  uniqueVolumeName,
  type Variables,
} from '@space-station/shared'
import { z } from 'zod'
import type { App } from '#/app.ts'
import {
  effectiveSpec,
  getProject,
  insertService,
  listAllServices,
  type Project,
  saveSharedDraft,
} from '#/core/records.ts'
import { newProjectSlugProblem, newServiceSlugProblem, takenSlugs } from '#/core/slugs.ts'
import { usage } from '#/core/usage.ts'
import { volumesRoot } from '#/core/volume-storage.ts'
import { audit } from '#/db/audit.ts'
import { newId } from '#/ids.ts'
import {
  type DraftService,
  type ImportDraft,
  type ImportNote,
  ImportParseError,
  Interpolator,
} from './common.ts'
import { translateCompose } from './compose.ts'
import { hasDockerRun, translateDockerRun } from './docker-run.ts'

/** The most text an import reads: far more than any Compose file. */
export const IMPORT_TEXT_MAX = 512 * 1024
export const IMPORT_ENV_MAX = 64 * 1024
/** The most services one import stages. */
export const IMPORT_SERVICES_MAX = 50

export const importInputSchema = z.object({
  /** A Compose file, or `docker run` commands. */
  text: z.string().max(IMPORT_TEXT_MAX),
  /** A .env file: the values of `${…}`, and the variables of an env_file or --env-file. */
  env: z.string().max(IMPORT_ENV_MAX).default(''),
  target: z.discriminatedUnion('kind', [
    /** A new project; an empty name or slug is what the file suggests. */
    z.object({
      kind: z.literal('new'),
      name: z.string().trim().max(64).default(''),
      slug: z.string().trim().max(64).default(''),
    }),
    z.object({ kind: z.literal('existing'), projectId: idSchema }),
  ]),
  /** Services of the file, by their names there, left out. */
  exclude: z.array(z.string().max(256)).max(500).default([]),
  /** Replace placeholder secrets with random values. */
  generateSecrets: z.boolean().default(true),
  /** Each service's icon, by its name in the file: the browser guesses them from the images, as for a new service. */
  icons: z.record(z.string().max(256), z.string().max(64)).default({}),
})
export type ImportInput = z.input<typeof importInputSchema>

export interface PlannedVolume {
  name: string
  target: string
  /** No service mounts it and it has no folder yet: the first deploy makes it, empty. */
  isNew: boolean
  /** How the file wrote it: a volume's name, a folder (`./config`) or the target of an anonymous volume. */
  from: string
  readOnly: boolean
}

export interface PlannedService {
  /** Its name in the file, which `exclude` uses. */
  key: string
  slug: string
  /** Whether it will be staged: it can be, and it isn't excluded. */
  included: boolean
  /** Its settings; null when there is nothing to run (a build from a local folder). */
  spec: ServiceSpec | null
  volumes: PlannedVolume[]
  notes: ImportNote[]
  /** Why it cannot be staged as it is: the checks every service's settings pass. */
  errors: string[]
  /** Its secrets whose placeholder value `generateSecrets` replaces. */
  placeholders: string[]
  /** Its variables made references to a service it depends on: `{ key: 'DB_PASSWORD', to: 'db.POSTGRES_PASSWORD' }`. */
  linked: { key: string; to: string }[]
}

export interface PlannedShared {
  key: string
  value: string
  secret: boolean
  /** The pasted .env, the file's default, nowhere (to fill in), or the project's own variable, which stays. */
  origin: 'env' | 'default' | 'missing' | 'existing'
  placeholder: boolean
}

export interface ImportPlan {
  format: ImportDraft['format'] | null
  /** Why the text cannot be read; null when it can, or when there is none yet. */
  error: { message: string; line: number | null } | null
  project: {
    kind: 'new' | 'existing'
    id: string | null
    name: string
    slug: string
    /** Why the project cannot be created so; null when it can (always for an existing one). */
    problem: string | null
  }
  services: PlannedService[]
  shared: PlannedShared[]
  notes: ImportNote[]
}

/** The plan, with what only the server keeps: the placeholder values the import may replace. */
interface FullPlan {
  plan: ImportPlan
  placeholders: Set<string>
  existing: Project | null
}

export class ImportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImportError'
  }
}

/** A Compose file or `docker run` commands as a draft: commands when any line starts one, else YAML. */
export function translate(text: string, env: ReadonlyMap<string, string>, envFile: boolean): ImportDraft {
  if (hasDockerRun(text)) return translateDockerRun(text, env, envFile)
  try {
    return translateCompose(text, env, envFile)
  } catch (err) {
    if (err instanceof ImportParseError && err.line === null && !/^\s*[\w.-]+\s*:/m.test(text))
      throw new ImportParseError('Paste a Compose file or a docker run command')
    throw err
  }
}

/** Values that stand for "put your own here", in secrets: `changeme`, `example`, `<password>`, `your_token_here`. */
export function isPlaceholder(value: string): boolean {
  const s = value.trim()
  if (!s || hasReferences(s)) return false
  return (
    /^(example|password|passw0rd|pass|secret|supersecret|mysecret|mysecretpassword|admin|root|test|default|1234|12345|123456|12345678|qwerty|letmein|todo|fixme|x{3,}|\*{3,})$/i.test(
      s,
    ) ||
    /change[-_ .]?(me|it|this)|replace[-_ .]?(me|this)|please[-_ .]?change|^your[-_ .]|^my[-_ .]?(secret|password|token)|^<[^>]+>$|^\[[^\]]+\]$/i.test(
      s,
    )
  )
}

/** What the import makes the placeholders into: 24 characters that fit in a URL, a shell or a .env as they are. */
const randomValue = () => randomBytes(18).toString('base64url')

/** Volume names the server already uses: mounted by a service, or a folder in the volumes folder. */
function takenVolumeNames(app: App): Set<string> {
  const taken = new Set(usage(app).volumes.keys())
  try {
    for (const e of readdirSync(volumesRoot(app), { withFileTypes: true }))
      if (SLUG_RE.test(e.name)) taken.add(e.name)
  } catch {
    // no volumes folder yet: no volume has one
  }
  return taken
}

/**
 * The host ports in use, `8080/tcp` → who maps it. The proxy's are never free, as in the review (hostPortConflicts),
 * also while there is no domain and it does not run.
 */
function hostPortsInUse(app: App): Map<string, string> {
  const used = new Map<string, string>()
  for (const s of listAllServices(app)) {
    let spec: ServiceSpec
    try {
      spec = effectiveSpec(s)
    } catch {
      continue
    }
    const p = getProject(app, s.projectId)
    for (const m of spec.ports) used.set(`${m.hostPort}/${m.protocol}`, `${p?.slug ?? '?'}/${s.slug}`)
  }
  used.set(`${app.cfg.port}/tcp`, 'Space station')
  used.set(`${app.cfg.caddyHttpPort}/tcp`, 'the proxy')
  used.set(`${app.cfg.caddyHttpsPort}/tcp`, 'the proxy')
  used.set(`${app.cfg.caddyHttpsPort}/udp`, 'the proxy')
  return used
}

/**
 * The pasted .env as Compose reads one: a `${NAME}` in a value is filled in from the values above it, also one that is
 * set again further down, but not in single quotes or after a \$. A value that cannot be read so stays as it is written.
 */
function composeEnv(parsed: DotenvResult, notes: ImportNote[]): Map<string, string> {
  const env = new Map<string, string>()
  /** Names whose last value uses a variable with none: a name set twice has one note at most. */
  const unfilled = new Set<string>()
  for (const { key, value, template } of parsed.assignments) {
    const interp = new Interpolator(env)
    let filled = value
    unfilled.delete(key)
    try {
      filled = interp.substitute(template)
      if (interp.missing.size) unfilled.add(key)
    } catch (err) {
      if (!(err instanceof ImportParseError)) throw err
    }
    env.set(key, filled)
  }
  // the variable's own name, not the one missing: that may be the end of a password with a $ in it
  for (const key of unfilled)
    notes.push({
      level: 'warn',
      text: `.env: ${key} uses a variable with no value above it, read as empty: put the value in single quotes to keep its $`,
    })
  return env
}

function fullPlan(app: App, raw: ImportInput): FullPlan {
  const input = importInputSchema.parse(raw)
  const notes: ImportNote[] = []
  const parsedEnv = parseDotenv(input.env)
  for (const e of parsedEnv.errors) notes.push({ level: 'warn', text: `.env line ${e.line}: ${e.message}` })
  // docker run --env-file takes the values as they are written
  const env = hasDockerRun(input.text)
    ? new Map(parsedEnv.entries.map((e) => [e.key, e.value]))
    : composeEnv(parsedEnv, notes)

  const existing = input.target.kind === 'existing' ? getProject(app, input.target.projectId) : null
  if (input.target.kind === 'existing' && !existing) throw new ImportError('That project is gone')

  let draft: ImportDraft | null = null
  let error: ImportPlan['error'] = null
  if (input.text.trim())
    try {
      draft = translate(input.text, env, input.env.trim() !== '')
      if (draft.services.length > IMPORT_SERVICES_MAX)
        throw new ImportParseError(`More than ${IMPORT_SERVICES_MAX} services: import them in parts`)
    } catch (err) {
      if (!(err instanceof ImportParseError)) throw err
      draft = null
      error = { message: err.message, line: err.line }
    }

  // ── the project
  const suggested = draft?.name ?? (draft?.services.length === 1 ? (draft.services[0]?.key ?? '') : '')
  const project: ImportPlan['project'] =
    input.target.kind === 'new'
      ? (() => {
          const name = input.target.name || suggested
          const slug = input.target.slug || slugify(name)
          return {
            kind: 'new',
            id: null,
            name,
            slug,
            problem: name ? newProjectSlugProblem(app, slug) : 'Name the project',
          }
        })()
      : {
          kind: 'existing',
          id: existing?.id ?? null,
          name: existing?.name ?? '',
          slug: existing?.slug ?? '',
          problem: null,
        }

  if (!draft)
    return {
      plan: { format: null, error, project, services: [], shared: [], notes },
      placeholders: new Set(),
      existing,
    }
  notes.push(...draft.notes)

  // ── slugs
  const exclude = new Set(input.exclude)
  const serverSlugs = takenSlugs(app)
  /** Of the project's services, and of those of the file named so far. */
  const slugs = new Set(serverSlugs.filter((s) => s.projectId === existing?.id).map((s) => s.slug))
  const target = { id: existing?.id ?? null, slug: project.slug }
  const slugOf = new Map<string, string>()
  for (const svc of draft.services) {
    const base = slugify(svc.key) || 'service'
    const refused = (slug: string) =>
      slugs.has(slug) ||
      (SLUG_RE.test(project.slug) && newServiceSlugProblem(app, target, slug, serverSlugs) !== null)
    // up to a limit: what is refused can be the project's part of the names, whatever the service is called
    let n = 1
    while (n < 100 && refused(numberedSlug(base, n))) n++
    const slug = numberedSlug(base, n)
    slugs.add(slug)
    slugOf.set(svc.key, slug)
  }

  // ── volumes
  const taken = takenVolumeNames(app)
  const volumeOf = new Map<string, { name: string; isNew: boolean }>()
  const prefix = SLUG_RE.test(project.slug) ? project.slug : 'import'
  for (const svc of draft.services)
    for (const m of svc.mounts) {
      if (m.type !== 'volume' || volumeOf.has(m.origin)) continue
      if (m.external) volumeOf.set(m.origin, { name: m.base, isNew: !taken.has(m.base) })
      else {
        const name = uniqueVolumeName(slugify(`${prefix}-${m.base}`), taken)
        taken.add(name)
        volumeOf.set(m.origin, { name, isNew: true })
      }
    }

  // ── services
  const used = hostPortsInUse(app)
  const mappedHere = new Map<string, string>()
  const services: PlannedService[] = draft.services.map((svc) => plannedService(svc))
  function plannedService(svc: DraftService): PlannedService {
    const slug = slugOf.get(svc.key) as string
    const notes = [...svc.notes]
    const volumes: PlannedVolume[] = []
    const mounts: Mount[] = svc.mounts.map((m) => {
      if (m.type === 'bind') return { type: 'bind', source: m.source, target: m.target, readOnly: m.readOnly }
      const v = volumeOf.get(m.origin) as { name: string; isNew: boolean }
      volumes.push({ name: v.name, target: m.target, isNew: v.isNew, from: m.from, readOnly: m.readOnly })
      if (m.origin.startsWith('path:'))
        notes.push({
          level: 'warn',
          text: `${m.from} is volume ${v.name} now: copy its files there before you deploy`,
        })
      else if (m.origin.startsWith('anon:'))
        notes.push({ level: 'info', text: `Its anonymous volume ${m.target} is volume ${v.name}` })
      else if (m.external && v.isNew)
        notes.push({
          level: 'warn',
          text: `External volume ${v.name} is not on this server: it starts empty`,
        })
      return { type: 'volume', volume: v.name, target: m.target, readOnly: m.readOnly }
    })
    const spec: ServiceSpec | null = svc.source ? { ...svc.spec, source: svc.source, mounts } : null
    return {
      key: svc.key,
      slug,
      included: !!spec && !exclude.has(svc.key),
      spec,
      volumes,
      notes,
      errors: [],
      placeholders: [],
      linked: [],
    }
  }
  const byKey = new Map(services.map((s) => [s.key, s]))

  // ── values shared with a service it depends on become references to it
  for (const [i, svc] of draft.services.entries()) {
    const planned = services[i] as PlannedService
    if (!planned.spec || !planned.included) continue
    for (const dep of svc.dependsOn) {
      const other = byKey.get(dep)
      if (!other?.spec || !other.included || other === planned) continue
      for (const [key, v] of Object.entries(planned.spec.variables)) {
        if (hasReferences(v.value) || v.value.length < 4) continue
        const match = Object.entries(other.spec.variables).find(
          ([k2, v2]) =>
            v2.value === v.value && !hasReferences(v2.value) && (looksSecret(key) || looksSecret(k2)),
        )
        if (!match) continue
        planned.spec.variables[key] = { ...v, value: `\${{${other.slug}.${match[0]}}}` }
        planned.linked.push({ key, to: `${other.slug}.${match[0]}` })
      }
    }
  }

  // ── what it depends on: the services of the file it names that are imported with it (Depends on)
  for (const [i, svc] of draft.services.entries()) {
    const planned = services[i] as PlannedService
    if (!planned.spec || !planned.included) continue
    const deps: string[] = []
    for (const dep of svc.dependsOn) {
      const other = byKey.get(dep)
      if (other === planned) continue
      if (other?.spec && other.included) {
        if (!deps.includes(other.slug)) deps.push(other.slug)
      } else
        planned.notes.push({
          level: 'info',
          text: `It depends on ${dep}, which is not imported: left out of its Depends on`,
        })
    }
    planned.spec.dependsOn = deps.slice(0, MAX_DEPENDENCIES)
  }

  // ── shared variables
  const current: Variables = existing ? (existing.sharedDraft ?? existing.shared) : {}
  const shared: PlannedShared[] = [...draft.shared].map(([key, s]) =>
    Object.hasOwn(current, key)
      ? { key, value: '', secret: current[key]?.secret ?? false, origin: 'existing', placeholder: false }
      : { key, value: s.value, secret: looksSecret(key), origin: s.origin, placeholder: false },
  )

  // ── placeholder secrets
  const included = services.filter((s) => s.included && s.spec)
  const values: {
    value: string
    secret: boolean
    mark: () => void
    where: PlannedService | null
    key: string
  }[] = []
  for (const s of shared)
    if (s.origin !== 'existing')
      values.push({
        value: s.value,
        secret: s.secret,
        mark: () => (s.placeholder = true),
        where: null,
        key: s.key,
      })
  for (const s of included)
    for (const [key, v] of Object.entries((s.spec as ServiceSpec).variables))
      values.push({ value: v.value, secret: v.secret, mark: () => s.placeholders.push(key), where: s, key })
  /** The words a service runs: text like any other, so a secret made up for a placeholder in them would not reach it. */
  const commands = included.flatMap((where) => {
    const { command, entrypoint, healthcheck: check } = (where.spec as ServiceSpec).deploy
    return [
      { where, what: 'start command', words: command ?? [] },
      { where, what: 'entrypoint', words: entrypoint ?? [] },
      { where, what: 'health check command', words: check.type === 'command' ? check.command : [] },
    ]
  })
  const placeholders = new Set<string>()
  const warned = new Set<string>()
  for (const p of new Set(values.filter((v) => v.secret && isPlaceholder(v.value)).map((v) => v.value))) {
    const inCommands = commands.filter((c) => c.words.some((w) => w.includes(p)))
    const safe =
      !inCommands.length && values.every((v) => !v.value.includes(p) || (v.value === p && v.secret))
    for (const c of inCommands)
      c.where.notes.push({
        level: 'warn',
        text: `Its ${c.what} has ${p} in it: where that is the same secret, change it there too`,
      })
    for (const v of values)
      if (v.value === p && v.secret) {
        if (safe) v.mark()
        else if (v.where && !warned.has(`${v.where.key}/${v.key}`)) {
          warned.add(`${v.where.key}/${v.key}`)
          v.where.notes.push({
            level: 'warn',
            text: `${v.key} is a placeholder (${p}): change it before you deploy`,
          })
        } else if (!v.where)
          notes.push({
            level: 'warn',
            text: `Shared ${v.key} is a placeholder (${p}): change it before you deploy`,
          })
      }
    if (safe) placeholders.add(p)
  }
  for (const s of shared)
    if (s.origin === 'missing')
      notes.push({
        level: 'warn',
        text: `Shared ${s.key} has no value: add it to the .env, or set it after the import`,
      })

  // ── the checks of every service's settings, and the host ports
  for (const s of included) {
    const r = serviceSpecSchema.safeParse(s.spec)
    if (!r.success) s.errors = r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
    const { ports } = s.spec as ServiceSpec
    // an input's limit, which the schema of a stored spec leaves out
    if (ports.length > MAX_PORTS)
      s.errors.push(`More than ${MAX_PORTS} port mappings: import fewer, or use host network mode`)
    for (const m of ports) {
      const k = `${m.hostPort}/${m.protocol}`
      const who = used.get(k) ?? mappedHere.get(k)
      if (who && who !== s.slug) s.notes.push({ level: 'warn', text: `Host port ${k} is taken by ${who}` })
      else mappedHere.set(k, s.slug)
    }
  }

  return { plan: { format: draft.format, error, project, services, shared, notes }, placeholders, existing }
}

/** What `imports.preview` shows: the plan, with every secret value blanked. */
export function previewImport(app: App, input: ImportInput): ImportPlan {
  const { plan } = fullPlan(app, input)
  return {
    ...plan,
    shared: plan.shared.map((s) => (s.secret ? { ...s, value: '' } : s)),
    services: plan.services.map((s) =>
      s.spec
        ? {
            ...s,
            spec: {
              ...s.spec,
              variables: Object.fromEntries(
                Object.entries(s.spec.variables).map(([k, v]) => [k, v.secret ? { ...v, value: '' } : v]),
              ),
            },
          }
        : s,
    ),
  }
}

export interface ImportResult {
  projectId: string
  projectSlug: string
  services: string[]
  generated: number
}

/**
 * Stages the import: creates the project when it is new, adds the shared variables it doesn't have yet (one it has
 * stays as it is), and stages each service included. All in one transaction, after the same checks as the preview,
 * so what was shown is what is staged. Audited as `project.import`, with the services staged.
 */
export function applyImport(app: App, raw: ImportInput, who: { actor: string; ip: string }): ImportResult {
  const input = importInputSchema.parse(raw)
  const { plan, placeholders, existing } = fullPlan(app, input)
  if (plan.error) throw new ImportError(plan.error.message)
  if (plan.project.problem) throw new ImportError(plan.project.problem)
  const chosen = plan.services.filter((s) => s.included)
  if (chosen.length === 0) throw new ImportError('Choose at least one service to import')
  const broken = chosen.filter((s) => s.errors.length)
  if (broken.length) throw new ImportError(broken.map((s) => `${s.slug}: ${s.errors.join('; ')}`).join('\n'))

  const generated = new Map<string, string>()
  const value = (v: string) => {
    if (!input.generateSecrets || !placeholders.has(v)) return v
    const made = generated.get(v) ?? randomValue()
    generated.set(v, made)
    return made
  }
  const withValues = (vars: Variables): Variables =>
    Object.fromEntries(
      Object.entries(vars).map(([k, v]) => [k, v.secret ? { ...v, value: value(v.value) } : v]),
    )

  let projectId = existing?.id ?? ''
  app.db.tx(() => {
    if (!existing) {
      projectId = newId()
      app.db.run(
        `INSERT INTO projects (id, slug, name, description, created_at, updated_at) VALUES (:id, :slug, :name, '', :t, :t)`,
        { id: projectId, slug: plan.project.slug, name: plan.project.name, t: Date.now() },
      )
    }
    const fresh = plan.shared.filter((s) => s.origin !== 'existing')
    if (fresh.length) {
      const project = getProject(app, projectId) as Project
      const next: Variables = { ...(project.sharedDraft ?? project.shared) }
      for (const s of fresh)
        next[s.key] = { value: s.secret ? value(s.value) : s.value, secret: s.secret, buildArg: false }
      saveSharedDraft(app, projectId, next)
    }
    let position =
      app.db.get<{ n: number }>(
        'SELECT COALESCE(MAX(position), 0) AS n FROM services WHERE project_id = :p',
        {
          p: projectId,
        },
      )?.n ?? 0
    for (const s of chosen) {
      const spec = s.spec as ServiceSpec
      insertService(app, {
        projectId,
        slug: s.slug,
        name: s.key.slice(0, 64),
        icon: input.icons[s.key] ?? '',
        iconColor: '',
        position: ++position,
        canvas: null,
        draft: { ...spec, variables: withValues(spec.variables) },
      })
    }
  })

  if (!existing)
    audit(app.db, { actor: who.actor, action: 'project.create', target: plan.project.slug, ip: who.ip })
  audit(app.db, {
    actor: who.actor,
    action: 'project.import',
    target: plan.project.slug,
    detail: [
      `${plan.format === 'compose' ? 'Compose file' : 'docker run'}: ${chosen.map((s) => s.slug).join(', ')}`,
      generated.size ? `${generated.size} placeholder secret${generated.size > 1 ? 's' : ''} replaced` : '',
    ]
      .filter(Boolean)
      .join('; '),
    ip: who.ip,
  })
  app.bus.change({ kind: 'projects' })
  app.bus.change({ kind: 'project', projectId })
  return {
    projectId,
    projectSlug: plan.project.slug,
    services: chosen.map((s) => s.slug),
    generated: generated.size,
  }
}
