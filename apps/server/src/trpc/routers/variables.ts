import { createHash } from 'node:crypto'
import {
  deepEqual,
  ENV_KEY_MAX,
  ENV_KEY_RE,
  envKeySchema,
  findReferences,
  idSchema,
  looksSecret,
  parseDotenv,
  sameSpec,
  serializeDotenv,
  VARIABLE_VALUE_MAX,
  type Variables,
  variablesSchema,
} from '@space-station/shared'
import { z } from 'zod'
import type { App } from '#/app.ts'
import { resolveTexts } from '#/core/env.ts'
import { globalUses, loadGlobalVars, markGlobalsChanged, saveGlobalVars } from '#/core/global-vars.ts'
import { listServices, saveDraft, saveSharedDraft } from '#/core/records.ts'
import { ownVariable } from '#/core/specs.ts'
import { variableSuggestions } from '#/core/variable-names.ts'
import { audit } from '#/db/audit.ts'
import { recordSecretNames } from '#/engine/image-tracking.ts'
import { fail, notFound, protectedProcedure, router } from '../init.ts'
import { requireProject, requireService } from '../views.ts'

const targetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('service'), serviceId: idSchema }),
  z.object({ kind: z.literal('shared'), projectId: idSchema }),
  /** The server-wide variables (core/global-vars.ts). */
  z.object({ kind: z.literal('global') }),
])
type Target = z.infer<typeof targetSchema>

/**
 * Where variables.resolve resolves: a target, or a service of the New service dialog, not staged yet (`draft`): its
 * slug to be, its plain values, and only the names of its secrets (a value that reaches a secret is never sent back
 * anyway).
 */
const resolveTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('service'), serviceId: idSchema }),
  z.object({ kind: z.literal('shared'), projectId: idSchema }),
  z.object({ kind: z.literal('global') }),
  z.object({
    kind: z.literal('draft'),
    projectId: idSchema,
    slug: z.string().max(64),
    values: z.record(z.string().max(ENV_KEY_MAX), z.string().max(VARIABLE_VALUE_MAX)),
    secrets: z.array(z.string().max(ENV_KEY_MAX)).max(1000),
  }),
])

/** Who is saving, for the audit log of the server-wide variables, which a save changes at once. */
interface Caller {
  app: App
  user: { username: string }
  ip: string
}

interface VarSet {
  /** Whose variables, for the audit log. */
  label: string
  /** What the user sees: staged values if any. */
  current: Variables
  /** What is deployed. null for a service that was never applied, and for the server-wide ones, which are not staged. */
  applied: Variables | null
  save: (next: Variables) => void
}

/**
 * Every write passes through here, so nothing is stored that loading would reject later:
 * names and plain-text values within the limits (values are sealed when stored, which makes them longer).
 */
function checkVariables(vars: Variables): void {
  const problems: string[] = []
  for (const [key, v] of Object.entries(vars)) {
    const name = envKeySchema.safeParse(key)
    const shown = key.length > 40 ? `${key.slice(0, 40)}…` : key
    if (!name.success) problems.push(`${shown}: ${name.error.issues[0]?.message ?? 'Invalid name'}`)
    else if (v.value.length > VARIABLE_VALUE_MAX)
      problems.push(
        `${key}: the value is longer than ${VARIABLE_VALUE_MAX.toLocaleString('en-US')} characters`,
      )
  }
  if (problems.length) fail(problems.join('\n'))
  const r = variablesSchema.safeParse(vars)
  if (!r.success) fail(r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n'))
}

/**
 * A server-wide value may reference only other server-wide variables: one project's shared variables are not there
 * in another (packages/shared/src/variables.ts refuses it at deploy time too; a service's name can't be told from a
 * dotted variable name here).
 */
function checkGlobalReferences(vars: Variables): void {
  const problems = Object.entries(vars).flatMap(([key, v]) =>
    findReferences(v.value)
      .filter((ref) => ref.startsWith('shared.'))
      .map((ref) => `${key}: \${{${ref}}} is a project's shared variable; use another server-wide one`),
  )
  if (problems.length) fail(problems.join('\n'))
}

/**
 * For each server-wide name, the server-wide variables of `vars` that reference it. Inside one, a plain `${{NAME}}`
 * (dots included) is a server-wide variable too, as `${{global.NAME}}` is.
 */
function globalUsers(vars: Variables): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const [key, v] of Object.entries(vars))
    for (const ref of new Set(findReferences(v.value).map((r) => r.replace(/^global\./, ''))))
      out.set(ref, [...(out.get(ref) ?? []), key])
  return out
}

function load(caller: Caller, t: Target): VarSet {
  const { app } = caller
  if (t.kind === 'global')
    return {
      label: 'server-wide',
      current: loadGlobalVars(app),
      applied: null,
      save: (next) => {
        checkVariables(next)
        checkGlobalReferences(next)
        const before = loadGlobalVars(app)
        // Removing one takes effect at once, unlike a staged shared variable that an apply refuses to drop while it
        // is referenced: refuse it here instead, or a running container would hold a value nothing knows any more
        // (and a secret one would no longer be hidden from logs and compose exports).
        const dropped = Object.keys(before).filter((k) => !ownVariable(next, k))
        if (dropped.length) {
          const uses = globalUses(app)
          // of those this save keeps, as it leaves them: one save can rename a variable and what references it
          const users = globalUsers(next)
          const used = dropped.flatMap((k) => {
            const by = [
              ...(uses.get(k) ?? []).map((u) => `${u.projectSlug}/${u.serviceSlug ?? 'shared'}`),
              ...(users.get(k) ?? []).map((name) => `server-wide ${name}`),
            ]
            return by.length ? [`${k} is used by ${by.join(', ')}`] : []
          })
          if (used.length) fail(`${used.join('\n')}\nRemove those references first.`)
        }
        // one no settings use any more can still be in the name of an image deployed before
        recordSecretNames(app)
        saveGlobalVars(app, next)
        // the names that changed, never a value
        const changed = [...new Set([...Object.keys(before), ...Object.keys(next)])]
          .filter((k) => !deepEqual(ownVariable(before, k), ownVariable(next, k)))
          .sort()
        markGlobalsChanged(app, changed)
        if (changed.length)
          audit(app.db, {
            actor: caller.user.username,
            action: 'variables.global.save',
            target: changed.join(', ').slice(0, 500),
            ip: caller.ip,
          })
        app.bus.change({ kind: 'variables' })
      },
    }
  if (t.kind === 'service') {
    const svc = requireService(app, t.serviceId)
    const base = svc.draft ?? svc.spec
    if (!base) fail('The service has no settings yet')
    if (svc.pendingDelete) fail('This service is staged for deletion')
    return {
      // a slug is unique in its project only
      label: `${requireProject(app, svc.projectId).slug}/${svc.slug}`,
      current: base.variables,
      applied: svc.spec?.variables ?? null,
      save: (next) => {
        checkVariables(next)
        const draft = { ...base, variables: next }
        saveDraft(app, svc.id, svc.spec && sameSpec(svc.spec, draft) ? null : draft)
        app.bus.change({ kind: 'service', projectId: svc.projectId, serviceId: svc.id })
      },
    }
  }
  const project = requireProject(app, t.projectId)
  return {
    label: `${project.slug} (shared)`,
    current: project.sharedDraft ?? project.shared,
    applied: project.shared,
    save: (next) => {
      checkVariables(next)
      saveSharedDraft(app, project.id, deepEqual(next, project.shared) ? null : next)
      app.bus.change({ kind: 'project', projectId: project.id })
    },
  }
}

/**
 * What the raw editor shows: the non-secret variables as .env text and the names of the secrets.
 * base identifies this snapshot, so a save from an editor opened before a change elsewhere is refused
 * instead of silently undoing that change. It hashes only what is shown here, never a secret value.
 */
function rawView(set: VarSet): { text: string; secrets: string[]; base: string } {
  const entries = Object.entries(set.current)
    .filter(([, v]) => !v.secret)
    .map(([key, v]) => ({ key, value: v.value }))
    .sort((a, b) => a.key.localeCompare(b.key))
  const secrets = Object.entries(set.current)
    .filter(([, v]) => v.secret)
    .map(([k]) => k)
    .sort()
  const text = serializeDotenv(entries)
  const base = createHash('sha256')
    .update(JSON.stringify([text, secrets]))
    .digest('base64url')
  return { text, secrets, base }
}

export const variablesRouter = router({
  list: protectedProcedure.input(z.object({ target: targetSchema })).query(({ ctx, input }) => {
    const set = load(ctx, input.target)
    const keys = [...new Set([...Object.keys(set.current), ...Object.keys(set.applied ?? {})])].sort((a, b) =>
      a.localeCompare(b),
    )
    return keys.map((key) => {
      const cur = ownVariable(set.current, key)
      const old = ownVariable(set.applied, key)
      const state: 'added' | 'changed' | 'removed' | null = !set.applied
        ? null
        : cur && !old
          ? 'added'
          : !cur && old
            ? 'removed'
            : cur && old && !deepEqual(cur, old)
              ? 'changed'
              : null
      const v = cur ?? old
      return {
        key,
        value: v && !v.secret ? v.value : null,
        secret: !!v?.secret,
        buildArg: !!v?.buildArg,
        state,
        portable: ENV_KEY_RE.test(key),
      }
    })
  }),

  /** Adds, edits or renames one variable. Omitting value keeps the existing (possibly secret) value. */
  upsert: protectedProcedure
    .input(
      z.object({
        target: targetSchema,
        key: envKeySchema,
        previousKey: envKeySchema.optional(),
        value: z.string().max(VARIABLE_VALUE_MAX).optional(),
        secret: z.boolean().default(false),
        buildArg: z.boolean().default(false),
      }),
    )
    .mutation(({ ctx, input }) => {
      const set = load(ctx, input.target)
      const next: Variables = { ...set.current }
      const fromKey = input.previousKey ?? input.key
      const existing = ownVariable(next, fromKey)
      if (input.previousKey && input.previousKey !== input.key && ownVariable(next, input.key))
        fail(`${input.key} already exists`)
      if (!existing && input.value === undefined) fail('Enter a value')
      // A value left out keeps the stored one, a secret's too when it turns plain: the edit dialog prefills a secret's
      // value (revealed for it, and audited), so whoever turns it plain has seen what it becomes.
      delete next[fromKey]
      next[input.key] = {
        value: input.value ?? existing?.value ?? '',
        secret: input.secret,
        buildArg: input.buildArg,
      }
      set.save(next)
      return { ok: true }
    }),

  /** Stages the removal of a variable. Idempotent: a variable that is already gone (or staged as removed) stays so. */
  remove: protectedProcedure
    .input(z.object({ target: targetSchema, key: z.string() }))
    .mutation(({ ctx, input }) => {
      const set = load(ctx, input.target)
      if (!ownVariable(set.current, input.key)) return { ok: true }
      const next = { ...set.current }
      delete next[input.key]
      set.save(next)
      return { ok: true }
    }),

  /**
   * Undoes a staged removal: puts the deployed variable back. Idempotent: a variable that is staged (again) or was
   * never deployed is left as it is.
   */
  restore: protectedProcedure
    .input(z.object({ target: targetSchema, key: z.string() }))
    .mutation(({ ctx, input }) => {
      const set = load(ctx, input.target)
      const old = ownVariable(set.applied, input.key)
      if (old && !ownVariable(set.current, input.key)) set.save({ ...set.current, [input.key]: old })
      return { ok: true }
    }),

  /**
   * What the environment editor suggests for the variables of a project: the names in use on the server (every
   * project's), this project's shared variables and services with their variables' names, and the built-ins. Names
   * only: it never opens a value (core/variable-names.ts).
   */
  suggestions: protectedProcedure
    .input(z.object({ projectId: idSchema.optional() }))
    .query(({ ctx, input }) => {
      const found = variableSuggestions(ctx.app, input.projectId)
      if (!found) notFound('Project')
      return found
    }),

  /**
   * Where each server-wide variable is used: the services and projects whose variables (applied or staged) reference
   * it as `${{global.NAME}}`, by name.
   */
  globalUses: protectedProcedure.query(({ ctx }) => Object.fromEntries(globalUses(ctx.app))),

  /**
   * What each text's `${{…}}` references resolve to, as in a value of the target, with everything staged (what the next
   * deploy gets): for the editor's references, shown on hover, and for an image name or a mount that has some. A text
   * that reaches a secret variable, through any number of references, comes back without a value (`secret`).
   */
  resolve: protectedProcedure
    .input(z.object({ target: resolveTargetSchema, texts: z.array(z.string().max(4096)).max(200) }))
    .query(({ ctx, input }) => {
      const { app } = ctx
      const t = input.target
      if (t.kind === 'global') return resolveTexts(app, { kind: 'global' }, input.texts)
      if (t.kind === 'service') {
        const svc = requireService(app, t.serviceId)
        const project = requireProject(app, svc.projectId)
        const services = listServices(app, project.id)
        return resolveTexts(app, { kind: 'service', project, services, slug: svc.slug }, input.texts)
      }
      const project = requireProject(app, t.projectId)
      const services = listServices(app, project.id)
      if (t.kind === 'shared') return resolveTexts(app, { kind: 'shared', project, services }, input.texts)
      const { slug, values, secrets } = t
      return resolveTexts(app, { kind: 'draft', project, services, slug, values, secrets }, input.texts)
    }),

  /** The non-secret variables as a .env text (secrets are never sent to the browser). */
  raw: protectedProcedure
    .input(z.object({ target: targetSchema }))
    .query(({ ctx, input }) => rawView(load(ctx, input.target))),

  /**
   * Replaces the non-secret variables with the parsed text. Secrets the text leaves out stay as they are;
   * secrets it sets get the new value and stay secret (and keep their build flag). A new name that looks like a
   * secret's (DB_PASSWORD) becomes one, as in the variable dialog; a variable that is there, or deployed and staged as
   * removed, keeps the flags it has.
   * base is the snapshot the editor loaded: the save is refused when the variables changed since.
   */
  saveRaw: protectedProcedure
    .input(z.object({ target: targetSchema, text: z.string().max(1_000_000), base: z.string().max(100) }))
    .mutation(({ ctx, input }) => {
      const set = load(ctx, input.target)
      if (rawView(set).base !== input.base)
        fail(
          'The variables changed since the raw editor loaded them. Reload it and make your edits again.',
          'CONFLICT',
        )
      const parsed = parseDotenv(input.text)
      if (parsed.errors.length) fail(parsed.errors.map((e) => `Line ${e.line}: ${e.message}`).join('\n'))
      const next: Variables = {}
      for (const [k, v] of Object.entries(set.current)) if (v.secret) next[k] = v
      for (const { key, value } of parsed.entries) {
        const prev = ownVariable(set.current, key) ?? ownVariable(set.applied, key)
        next[key] = {
          value,
          secret: prev ? prev.secret : looksSecret(key),
          buildArg: prev?.buildArg ?? false,
        }
      }
      set.save(next)
      return { count: parsed.entries.length }
    }),

  /**
   * A variable's value as stored, secrets included: every call is recorded in the audit log, with what the value was
   * fetched for (`purpose`): shown in the table, copied without being shown, or prefilled in the edit dialog.
   */
  reveal: protectedProcedure
    .input(
      z.object({
        target: targetSchema,
        key: z.string(),
        purpose: z.enum(['reveal', 'copy', 'edit']).default('reveal'),
      }),
    )
    .mutation(({ ctx, input }) => {
      const set = load(ctx, input.target)
      const v = ownVariable(set.current, input.key) ?? ownVariable(set.applied, input.key)
      if (!v) fail('No such variable')
      audit(ctx.app.db, {
        actor: ctx.user.username,
        action: 'variables.reveal',
        target: `${set.label}:${input.key}`,
        detail: input.purpose,
        ip: ctx.ip,
      })
      return { value: v.value }
    }),
})
