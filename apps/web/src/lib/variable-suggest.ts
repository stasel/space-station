/**
 * What the environment editor suggests (features/variable-suggest.tsx), from variables.suggestions: names for the
 * name field (those in use elsewhere on the server, the most used first), and, while a `${{…}}` reference is typed in
 * a value, what it can name: a shared variable, a service and then one of its variables, or a variable of the same
 * service. Only names: the suggestions never hold a value. Pure, so the unit tests import it (no imports from the
 * web app).
 */
import { BUILTIN_VARIABLES, parseDotenv } from '@space-station/shared'
import { plural } from './format.ts'

/** At most this many suggestions are offered at once; typing narrows them. */
export const MAX_SUGGESTIONS = 50

/** A name in use on the server, as variables.suggestions gives it. */
export interface NameUse {
  name: string
  services: number
  shared: number
}

/**
 * How well `candidate` matches the typed text: 0 when it starts with it, 1 when it holds it elsewhere, null when it
 * does not. Case is ignored: names are mostly upper case, and nobody has to hold Shift to find one.
 */
function rank(candidate: string, typed: string): 0 | 1 | null {
  if (!typed) return 0
  const c = candidate.toLowerCase()
  const t = typed.toLowerCase()
  return c.startsWith(t) ? 0 : c.includes(t) ? 1 : null
}

/** The items that match `typed`, those starting with it first; otherwise in the order given. */
function narrow<T>(items: readonly T[], typed: string, text: (item: T) => string): T[] {
  return items
    .map((item, i) => ({ item, i, r: rank(text(item), typed) }))
    .filter((x) => x.r !== null)
    .sort((a, b) => (a.r ?? 0) - (b.r ?? 0) || a.i - b.i)
    .map((x) => x.item)
}

/**
 * The names the name field offers for `text`: those in use elsewhere (variables.suggestions, the most used first),
 * but not the names the variables being edited have already (`existing`: a second one would be refused), nor the
 * text itself once it is typed out.
 */
export function nameOptions(
  text: string,
  names: readonly NameUse[] | undefined,
  existing: readonly string[],
): NameUse[] {
  const taken = new Set(existing)
  const free = (names ?? []).filter((n) => !taken.has(n.name) && n.name !== text)
  return narrow(free, text, (n) => n.name).slice(0, MAX_SUGGESTIONS)
}

/** Where a name is used, for its line in the list: "3 services", "shared in 1 project". */
export function nameUsage(n: NameUse): string {
  const shared = n.shared ? `shared in ${plural(n.shared, 'project')}` : ''
  if (!n.services) return shared
  return [plural(n.services, 'service'), shared].filter(Boolean).join(' · ')
}

/** A `${{` reference the caret is in, as far as it is typed. */
export interface ReferenceAt {
  /** Where its `${{` starts: the list opens below it. */
  open: number
  /** Where its name starts: after `${{` and any spaces. */
  start: number
  /** Where its name ends: the caret, or the end of the name the caret is in the middle of. */
  end: number
  /** The name as typed up to the caret. */
  query: string
  /** A `}}` follows the name already: picking a variable does not add another. */
  closed: boolean
}

/** The characters of a reference's name (REFERENCE_RE in packages/shared/src/variables.ts). */
const NAME_CHARS = /^[A-Za-z0-9_.-]*/
/** After `${{`: spaces, then the name typed so far, up to the caret. */
const TYPED = /^[ \t]*([A-Za-z0-9_.-]*)$/
const CLOSE = /^[ \t]*\}\}/

/**
 * The reference the caret is in: the last `${{` before it, when only a name (or nothing yet) lies between them. A
 * `}}` before the caret closes it, as does any other character (a space in the name, a newline): then there is none.
 */
export function referenceAt(text: string, caret: number): ReferenceAt | null {
  const at = Math.max(0, Math.min(caret, text.length))
  const before = text.slice(0, at)
  const open = before.lastIndexOf('${{')
  if (open < 0) return null
  const typed = TYPED.exec(before.slice(open + 3))
  if (!typed) return null
  const query = typed[1] ?? ''
  const end = at + (NAME_CHARS.exec(text.slice(at))?.[0].length ?? 0)
  return { open, start: at - query.length, end, query, closed: CLOSE.test(text.slice(end)) }
}

/** What a reference can name, from variables.suggestions and the variables being edited. */
export interface ReferenceSources {
  /** The server-wide variables: `${{global.NAME}}`. */
  global: readonly string[]
  /** The project's shared variables: `${{shared.NAME}}`. */
  shared: readonly string[]
  /** The project's services with their variables' names: `${{<slug>.NAME}}`. */
  services: readonly { slug: string; name: string; variables: readonly string[] }[]
  /** The SPACE_STATION_* names every service has. */
  builtins: readonly string[]
  /**
   * What a plain `${{NAME}}` names where the value is: the other variables of the same service, or the other shared
   * variables in a shared value.
   */
  own: readonly string[]
  /**
   * The service whose variable this is, none for a shared one. It is not offered as a service (`${{NAME}}` says the
   * same), and its built-ins go with its own names: a shared value has no service of its own to take them from.
   */
  self?: string
  /** The value is a server-wide variable's: `${{global.NAME}}` and `${{NAME}}` name the same ones. */
  inGlobal?: boolean
  /**
   * The name of the variable the value is of (and its old name while it is renamed). A reference to it would be
   * circular, which the deploy refuses, so it is offered nowhere it names that variable: not as a plain name, not
   * after `shared.` in a shared value, nor after the service's own slug.
   */
  editing?: readonly (string | undefined)[]
}

export interface ReferenceOption {
  /** What replaces the typed name: `shared.`, `db.`, `shared.REGION`, `db.POSTGRES_USER` or `REGION`. */
  value: string
  /** What the list shows: the scope, or the variable's name without it. */
  label: string
  /** The line under it: what the scope holds, or what a built-in is. */
  detail?: string
  kind: 'scope' | 'variable' | 'builtin'
}

const SHARED = 'shared'
const GLOBAL = 'global'

/** The names of a scope (`shared` or a service), as options that complete the reference. */
function scopeNames(scope: string, typed: string, names: readonly string[], builtins: readonly string[]) {
  const all: ReferenceOption[] = [
    ...names.map((n) => ({ value: `${scope}.${n}`, label: n, kind: 'variable' as const })),
    ...builtins
      .filter((b) => !names.includes(b))
      .map((b) => ({ value: `${scope}.${b}`, label: b, detail: builtinDetail(b), kind: 'builtin' as const })),
  ]
  return narrow(all, typed, (o) => o.label)
}

function builtinDetail(name: string): string | undefined {
  return Object.hasOwn(BUILTIN_VARIABLES, name)
    ? BUILTIN_VARIABLES[name as keyof typeof BUILTIN_VARIABLES]
    : undefined
}

/**
 * What the list offers for the name typed so far. Before a dot: the scopes, `global.`, `shared.` and each other service (they go
 * on to their names), then the plain names of the same scope. After `shared.` or `<service>.`: that scope's names
 * (a service's built-ins too). A name whose head is no scope is a plain one with a dot in it.
 */
export function referenceOptions(query: string, src: ReferenceSources): ReferenceOption[] {
  const ownBuiltins = src.self ? src.builtins : []
  const editing = new Set(src.editing)
  const others = (names: readonly string[]) => names.filter((n) => !editing.has(n))
  // the edited variable is one of the shared ones only in a shared value
  const shared = src.self ? src.shared : others(src.shared)
  // a server-wide value is never one of the others' variables
  const global = src.inGlobal ? others(src.global) : src.global
  const dot = query.indexOf('.')
  if (dot >= 0) {
    const head = query.slice(0, dot)
    const rest = query.slice(dot + 1)
    if (head === GLOBAL) return scopeNames(GLOBAL, rest, global, []).slice(0, MAX_SUGGESTIONS)
    if (head === SHARED) return scopeNames(SHARED, rest, shared, []).slice(0, MAX_SUGGESTIONS)
    const service = src.services.find((s) => s.slug === head)
    if (service) {
      const names = head === src.self ? others(service.variables) : service.variables
      return scopeNames(head, rest, names, src.builtins).slice(0, MAX_SUGGESTIONS)
    }
  }
  const scopes: ReferenceOption[] = [
    // in a server-wide value, its plain names say the same
    ...(global.length && !src.inGlobal
      ? [
          {
            value: `${GLOBAL}.`,
            label: `${GLOBAL}.`,
            detail: plural(global.length, 'server-wide variable'),
            kind: 'scope' as const,
          },
        ]
      : []),
    ...(shared.length
      ? [
          {
            value: `${SHARED}.`,
            label: `${SHARED}.`,
            detail: plural(shared.length, 'shared variable'),
            kind: 'scope' as const,
          },
        ]
      : []),
    ...src.services
      .filter((s) => s.slug !== src.self)
      .map((s) => ({
        value: `${s.slug}.`,
        label: `${s.slug}.`,
        detail: [s.name === s.slug ? '' : s.name, plural(s.variables.length, 'variable')]
          .filter(Boolean)
          .join(' · '),
        kind: 'scope' as const,
      })),
  ]
  const own: ReferenceOption[] = [
    ...others(src.own).map((n) => ({ value: n, label: n, kind: 'variable' as const })),
    ...ownBuiltins
      .filter((b) => !src.own.includes(b))
      .map((b) => ({ value: b, label: b, detail: builtinDetail(b), kind: 'builtin' as const })),
  ]
  // a dot that names no scope: only names with that dot in them can match
  return narrow([...(dot >= 0 ? [] : scopes), ...own], query, (o) => o.value).slice(0, MAX_SUGGESTIONS)
}

/**
 * The text once `option` is picked for the reference `at`, and where the caret goes. A scope changes only the scope:
 * it replaces the name up to its first dot, or, in a name without one, what is typed before the caret, so the rest
 * of the name stays (`${{d|b.USER}}` picking `db2.` gives `${{db2.|USER}}`); the caret goes after its dot, for a name
 * of it next. A variable replaces the whole name, closes the reference with `}}` (unless one is there already) and
 * puts the caret after it.
 */
export function applyReference(
  text: string,
  at: ReferenceAt,
  option: ReferenceOption,
): { text: string; caret: number } {
  const head = text.slice(0, at.start) + option.value
  if (option.kind === 'scope') {
    const dot = text.indexOf('.', at.start)
    const scopeEnd = dot >= 0 && dot < at.end ? dot + 1 : at.start + at.query.length
    return { text: head + text.slice(scopeEnd), caret: head.length }
  }
  if (at.closed) {
    const close = CLOSE.exec(text.slice(at.end))?.[0] ?? ''
    return { text: head + text.slice(at.end), caret: head.length + close.length }
  }
  return { text: `${head}}}${text.slice(at.end)}`, caret: head.length + 2 }
}

/** Stands for the reference in the text dotenvKeyAt parses: no variable's value ends with it. */
const MARK = '\u0000'

/**
 * The name of the .env entry whose value holds `index` (the raw editor's `${{` being typed), if any: not in a comment
 * or a line without `=`. The text before it is parsed as the raw editor saves it, with a mark in the reference's
 * place, so a value in quotes that spans lines is found too: one still open is closed for the parse.
 */
export function dotenvKeyAt(text: string, index: number): string | undefined {
  const before = text.slice(0, Math.max(0, index)) + MARK
  for (const close of ['', '"', "'"]) {
    const entry = parseDotenv(before + close).entries.find((e) => e.value.endsWith(MARK))
    if (entry) return entry.key
  }
  return undefined
}
