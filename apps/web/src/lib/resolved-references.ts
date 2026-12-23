/**
 * What the browser asks variables.resolve for (features/reference-text.tsx): the references a table or a field shows,
 * each once, and for the New service dialog the draft's own variables that those references reach. Pure, so the unit
 * tests import it (no imports from the web app).
 */
import { findReferences, REFERENCE_RE } from '@space-station/shared'

/** The most texts one variables.resolve call takes. */
export const MAX_RESOLVE_TEXTS = 200

/** The names inside the `${{…}}` references of these values (`global.TZ`), each once, in order. */
export function referenceNames(values: readonly (string | null | undefined)[]): string[] {
  const out = new Set<string>()
  for (const v of values) if (v) for (const name of findReferences(v)) out.add(name)
  return [...out].slice(0, MAX_RESOLVE_TEXTS)
}

/** A reference as variables.resolve takes it, for a name of referenceNames. */
export const referenceText = (name: string): string => `\${{${name}}}`

/**
 * A text cut at its `${{ … }}` references, for where each shows as an element of its own: every piece as written
 * (spaces and all), with the name inside for a reference (`global.TZ`) and null for the text around them.
 */
export function splitReferences(text: string): { text: string; name: string | null }[] {
  const out: { text: string; name: string | null }[] = []
  let at = 0
  for (const m of text.matchAll(REFERENCE_RE)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index), name: null })
    out.push({ text: m[0], name: m[1] as string })
    at = m.index + m[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at), name: null })
  return out
}

/** A variable of the New service dialog's draft. */
export interface DraftValue {
  key: string
  value: string
  secret: boolean
}

/**
 * The draft target for variables.resolve: the plain values of the draft's variables that `texts` reach, through
 * references between them too, and the names of all its secrets. It carries no secret value (none is needed: what
 * reaches a secret comes back without a value) and no plain value nothing reads. It can still be long, so the query
 * is sent as a POST (lib/trpc.ts).
 */
export function draftResolveTarget(
  projectId: string,
  slug: string,
  variables: readonly DraftValue[],
  texts: readonly string[],
): {
  kind: 'draft'
  projectId: string
  slug: string
  values: Record<string, string>
  secrets: string[]
} {
  const byKey = new Map(variables.map((v) => [v.key, v]))
  const values: Record<string, string> = {}
  const queue = texts.flatMap((t) => findReferences(t))
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    const v = byKey.get(name)
    if (!v || v.secret || Object.hasOwn(values, name)) continue
    values[name] = v.value
    queue.push(...findReferences(v.value))
  }
  return {
    kind: 'draft',
    projectId,
    slug,
    values,
    secrets: variables.filter((v) => v.secret).map((v) => v.key),
  }
}

/** What one reference resolves to, as variables.resolve gives it. */
export interface ReferenceResolution {
  value: string | null
  secret: boolean
  errors: readonly string[]
}

/** A piece of a text being resolved: text as written, a reference's value, or a reference not known as a value. */
export type ResolvedPart =
  | { kind: 'text'; text: string }
  | { kind: 'value'; text: string }
  /** It reaches a secret: the browser never gets its value. */
  | { kind: 'secret'; text: string }
  /** Not resolved yet (loading), or it does not resolve or could not be asked for (`errors` says why). */
  | { kind: 'unknown'; text: string }

export interface ResolvedTextView {
  /** The text with every reference replaced by its value; null while one is a secret, unknown or wrong. */
  value: string | null
  parts: ResolvedPart[]
  /** Why references do not resolve or could not be asked for, each once. */
  errors: string[]
}

/**
 * A text with its references replaced by what `resolved` (by the name inside the reference) says they resolve to:
 * the same as resolving the whole text, as each reference is replaced on its own. For the line under a field with
 * references (the image name, a mount's paths and volume name) and the checks that need the value (a host folder
 * that is missing). `failed`: why nothing is known (the query itself failed), which is then the error of every text
 * with references, or it would look as if it still loads.
 */
export function resolvedTextView(
  text: string,
  resolved: ReadonlyMap<string, ReferenceResolution> | undefined,
  failed: string | null = null,
): ResolvedTextView {
  const parts: ResolvedPart[] = []
  const errors = new Set<string>()
  let complete = true
  let at = 0
  for (const m of text.matchAll(REFERENCE_RE)) {
    const start = m.index ?? 0
    if (start > at) parts.push({ kind: 'text', text: text.slice(at, start) })
    const r = resolved?.get(m[1] as string)
    if (r && r.errors.length === 0 && !r.secret && r.value !== null)
      parts.push({ kind: 'value', text: r.value })
    else {
      complete = false
      if (!resolved && failed) errors.add(`The references could not be resolved: ${failed}`)
      for (const e of r?.errors ?? []) errors.add(e)
      parts.push({ kind: r?.secret ? 'secret' : 'unknown', text: m[0] })
    }
    at = start + m[0].length
  }
  if (at < text.length) parts.push({ kind: 'text', text: text.slice(at) })
  return {
    value: complete ? parts.map((p) => p.text).join('') : null,
    parts,
    errors: [...errors],
  }
}
