import { createHash } from 'node:crypto'
import {
  deepEqual,
  ENV_KEY_RE,
  envKeySchema,
  findReferences,
  idSchema,
  parseDotenv,
  sameSpec,
  serializeDotenv,
  VARIABLE_VALUE_MAX,
  type Variables,
  variablesSchema,
} from '@space-station/shared'
import { z } from 'zod'
import type { App } from '#/app.ts'
import { saveDraft, saveSharedDraft } from '#/core/records.ts'
import { variableSuggestions } from '#/core/variable-names.ts'
import { audit } from '#/db/audit.ts'
import { fail, notFound, protectedProcedure, router } from '../init.ts'
import { requireProject, requireService } from '../views.ts'

const targetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('service'), serviceId: idSchema }),
  z.object({ kind: z.literal('shared'), projectId: idSchema }),
])
type Target = z.infer<typeof targetSchema>

interface VarSet {
  label: string
  projectId: string
  /** What the user sees: staged values if any. */
  current: Variables
  /** What is deployed. null for a service that was never applied. */
  applied: Variables | null
  save: (next: Variables) => void
}

/** Own entries only: a name like constructor must not find an Object.prototype member. */
function own(vars: Variables | null, key: string): Variables[string] | undefined {
  return vars && Object.hasOwn(vars, key) ? vars[key] : undefined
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

function load(app: App, t: Target): VarSet {
  if (t.kind === 'service') {
    const svc = requireService(app, t.serviceId)
    const base = svc.draft ?? svc.spec
    if (!base) fail('The service has no settings yet')
    if (svc.pendingDelete) fail('This service is staged for deletion')
    return {
      label: svc.slug,
      projectId: svc.projectId,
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
    projectId: project.id,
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
    const set = load(ctx.app, input.target)
    const keys = [...new Set([...Object.keys(set.current), ...Object.keys(set.applied ?? {})])].sort((a, b) =>
      a.localeCompare(b),
    )
    return keys.map((key) => {
      const cur = own(set.current, key)
      const old = own(set.applied, key)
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
        references: v && !v.secret ? findReferences(v.value) : [],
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
      const set = load(ctx.app, input.target)
      const next: Variables = { ...set.current }
      const fromKey = input.previousKey ?? input.key
      const existing = own(next, fromKey)
      if (input.previousKey && input.previousKey !== input.key && own(next, input.key))
        fail(`${input.key} already exists`)
      if (!existing && input.value === undefined) fail('Enter a value')
      // a secret's value is never sent to the browser, so an empty value here means "not entered"
      if (existing?.secret && !input.secret && !input.value)
        fail('Enter the value to turn a secret into a plain variable')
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
      const set = load(ctx.app, input.target)
      if (!own(set.current, input.key)) return { ok: true }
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
      const set = load(ctx.app, input.target)
      const old = own(set.applied, input.key)
      if (old && !own(set.current, input.key)) set.save({ ...set.current, [input.key]: old })
      return { ok: true }
    }),

  /**
   * What the environment editor suggests for the variables of a project: the names in use on the server (every
   * project's), this project's shared variables and services with their variables' names, and the built-ins. Names
   * only: it never opens a value (core/variable-names.ts).
   */
  suggestions: protectedProcedure.input(z.object({ projectId: idSchema })).query(({ ctx, input }) => {
    const found = variableSuggestions(ctx.app, input.projectId)
    if (!found) notFound('Project')
    return found
  }),

  /** The non-secret variables as a .env text (secrets are never sent to the browser). */
  raw: protectedProcedure
    .input(z.object({ target: targetSchema }))
    .query(({ ctx, input }) => rawView(load(ctx.app, input.target))),

  /**
   * Replaces the non-secret variables with the parsed text. Secrets the text leaves out stay as they are;
   * secrets it sets get the new value and stay secret (and keep their build flag).
   * base is the snapshot the editor loaded: the save is refused when the variables changed since.
   */
  saveRaw: protectedProcedure
    .input(z.object({ target: targetSchema, text: z.string().max(1_000_000), base: z.string().max(100) }))
    .mutation(({ ctx, input }) => {
      const set = load(ctx.app, input.target)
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
        const prev = own(set.current, key)
        next[key] = { value, secret: prev?.secret ?? false, buildArg: prev?.buildArg ?? false }
      }
      set.save(next)
      return { count: parsed.entries.length }
    }),

  reveal: protectedProcedure
    .input(z.object({ target: targetSchema, key: z.string() }))
    .mutation(({ ctx, input }) => {
      const set = load(ctx.app, input.target)
      const v = own(set.current, input.key) ?? own(set.applied, input.key)
      if (!v) fail('No such variable')
      audit(ctx.app.db, {
        actor: ctx.user.username,
        action: 'variables.reveal',
        target: `${set.label}:${input.key}`,
        ip: ctx.ip,
      })
      return { value: v.value }
    }),
})
