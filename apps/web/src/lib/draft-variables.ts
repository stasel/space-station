/**
 * The variables of a service not staged yet: what the New service dialog's editor (`DraftVariablesEditor` in
 * features/variables.tsx) holds until "Stage service" sends them with services.create. Nothing is stored before
 * that, so every value is in the browser, secrets included, and the raw view shows them all.
 *
 * The whole draft, the raw view's text included, is the dialog's state rather than the editor's: "Change" (back to
 * the source step) unmounts the editor, and a text that does not parse yet must not be lost with it. Its validity is
 * derived from the draft (`rawProblem`), so the dialog blocks "Stage service" in the same render, with no effect to
 * report it. Pure, so the unit tests import it (no imports from the web app).
 */
import {
  type DotenvError,
  ENV_KEY_MAX,
  ENV_KEY_RE,
  LOOSE_ENV_KEY_RE,
  looksSecret,
  parseDotenv,
  RESERVED_ENV_KEY,
  serializeDotenv,
} from '@space-station/shared'

export interface DraftVariable {
  key: string
  value: string
  secret: boolean
  /** Passed to the image build too: only a GitHub source has one, so only that sends it. */
  buildArg: boolean
}

/** The raw view while it is open: its text, and the variables as they were when it opened. */
export interface RawDraft {
  text: string
  /** Whose flags the names already there keep; a name new since then gets its flags from `newVariable`. */
  opened: readonly DraftVariable[]
}

export interface VariablesDraft {
  variables: readonly DraftVariable[]
  /** null while the table shows. */
  raw: RawDraft | null
}

export const emptyVariablesDraft: VariablesDraft = { variables: [], raw: null }

/**
 * Where the variable dialog's Secret switch is until the user sets it (`row` null: a new variable). An existing
 * variable keeps its flag under its own name, a rename to a name that looks secret turns it on, and nothing turns a
 * secret plain.
 */
export function secretFromName(key: string, row: { key: string; secret: boolean } | null): boolean {
  if (row?.secret) return true
  return key !== row?.key && looksSecret(key)
}

/** A variable whose name the raw view did not have when it opened. */
function newVariable(key: string, value: string): DraftVariable {
  return { key, value, secret: looksSecret(key), buildArg: false }
}

/** The .env text of the variables, every value written out (nothing is stored yet, so nothing is hidden). */
export function draftText(variables: readonly DraftVariable[]): string {
  return serializeDotenv(variables)
}

/** Opens the raw view on the variables as they are. */
export function openRaw(draft: VariablesDraft): VariablesDraft {
  if (draft.raw) return draft
  return { variables: draft.variables, raw: { text: draftText(draft.variables), opened: draft.variables } }
}

/**
 * The raw view's text changed. The view is live: a text that parses is applied at once, so neither "Stage service"
 * nor "Change" can leave part of it behind; one that does not keeps the variables of the last text that did.
 */
export function editRaw(draft: VariablesDraft, text: string): VariablesDraft {
  const raw = draft.raw ?? { text: '', opened: draft.variables }
  const parsed = parseDotenv(text)
  if (parsed.errors.length > 0) return { variables: draft.variables, raw: { ...raw, text } }
  const opened = new Map(raw.opened.map((v) => [v.key, v]))
  const variables = parsed.entries.map(({ key, value }) => {
    const before = opened.get(key)
    return before ? { ...before, value } : newVariable(key, value)
  })
  return { variables, raw: { ...raw, text } }
}

/** The raw view's parse errors; none while the table shows. */
export function rawErrors(draft: VariablesDraft): DotenvError[] {
  return draft.raw ? parseDotenv(draft.raw.text).errors : []
}

/** Why the draft cannot be staged: its raw text does not parse. The reason the blocked "Stage service" gives. */
export function rawProblem(draft: VariablesDraft): string | null {
  const first = rawErrors(draft)[0]
  return first ? `Variables, line ${first.line}: ${first.message}` : null
}

/** Back to the table. Only a text that parses can go: its variables are applied already, so nothing is dropped. */
export function closeRaw(draft: VariablesDraft): VariablesDraft {
  if (!draft.raw || rawErrors(draft).length > 0) return draft
  return { variables: draft.variables, raw: null }
}

/** Why a name cannot be a variable's, or null. The same rules as the server's `envKeySchema`. */
export function variableKeyProblem(key: string): string | null {
  if (!LOOSE_ENV_KEY_RE.test(key)) return 'Start with a letter or _, then letters, digits, _ . or -'
  if (key.length > ENV_KEY_MAX) return `Use at most ${ENV_KEY_MAX} characters`
  if (key === RESERVED_ENV_KEY) return `${key} is a reserved name`
  return null
}

/** Whether shells and most tools can read the name (Docker passes the others as well). */
export const portableKey = (key: string) => ENV_KEY_RE.test(key)

/**
 * Adds a variable, or changes one in place (renamed when `previousKey` differs). Refuses a name another variable has,
 * as variables.upsert does.
 */
export function upsertDraft(
  draft: VariablesDraft,
  next: DraftVariable & { previousKey?: string },
): VariablesDraft {
  const { previousKey, ...variable } = next
  const from = previousKey ?? variable.key
  if (variable.key !== from && draft.variables.some((v) => v.key === variable.key))
    throw new Error(`${variable.key} already exists`)
  const at = draft.variables.findIndex((v) => v.key === from)
  const variables =
    at < 0 ? [...draft.variables, variable] : draft.variables.map((v, i) => (i === at ? variable : v))
  return { ...draft, variables }
}

/** Removes a variable: nothing is staged yet, so there is no removed state to undo. */
export function removeDraft(draft: VariablesDraft, key: string): VariablesDraft {
  return { ...draft, variables: draft.variables.filter((v) => v.key !== key) }
}

/** What services.create takes: a build arg only for a GitHub source, as an image is never built. */
export function draftVariablesToCreate(
  draft: VariablesDraft,
  buildArgs: boolean,
): { key: string; value: string; secret: boolean; buildArg?: boolean }[] {
  return draft.variables.map((v) => ({
    key: v.key,
    value: v.value,
    secret: v.secret,
    ...(buildArgs ? { buildArg: v.buildArg } : {}),
  }))
}
