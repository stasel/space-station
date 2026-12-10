/**
 * What the capability pickers of the Advanced section offer (features/capability-picker.tsx): the catalog
 * (`CAPABILITIES` in packages/shared/src/capabilities.ts) in groups ordered for the list at hand, narrowed by a search
 * over names and the words of what each allows, plus a typed name the catalog lacks. Pure, without imports from the
 * web app: unit tests import it (apps/server/test/unit/capability-picker.test.ts).
 *
 * Add lists first what Docker does not grant by default, as adding a default one changes nothing, unless Drop
 * capabilities has ALL: then the defaults are the ones to add back, and come first. Drop lists ALL first (the usual
 * hardening: drop all, add back what the app needs), then the defaults; dropping one Docker does not grant changes
 * nothing, unless Add capabilities has ALL.
 */
import {
  ALL_CAPABILITIES,
  ALL_CAPABILITIES_INFO,
  CAPABILITIES,
  type CapabilityInfo,
  capInfo,
  isCapName,
  normalizeCap,
} from '@space-station/shared'

export type CapList = 'add' | 'drop'

export interface CapChoice {
  /** The name a pick puts in the list: the catalog's, or the typed one in upper case without `CAP_`. */
  name: string
  /** False for a typed name the catalog lacks. */
  known: boolean
  /** What it allows, as this list says it (ALL reads differently in each). */
  summary: string
  /** Why adding it is risky; only in the Add list, which is where the risk is. */
  risk: string | null
  /** In the list already, under this name or another spelling of it (`CAP_…`). */
  chosen: boolean
}

export interface CapGroup {
  id: 'defaults' | 'extra' | 'all' | 'typed'
  heading: string
  choices: CapChoice[]
}

/** What the pickers say of a name the catalog lacks. */
export const UNKNOWN_CAP =
  'Unknown to Space station: check the name, as Docker refuses a capability it does not know'

/**
 * What a picker says when its search finds nothing, which is also where it says how to add a name the catalog lacks.
 * Shown in the list (hidden from screen readers there) and said by a status region next to it, which a screen reader
 * announces: the list itself only reports options.
 */
export const NO_CAP_MATCH =
  'No capability matches. To add one Space station does not list, type its name: letters and _ only, like NET_ADMIN.'

/** What a capability allows, as a list says it: ALL means every one in Add, and none but the added ones in Drop. */
export function capSummary(info: CapabilityInfo, list: CapList): string {
  if (info.name !== ALL_CAPABILITIES) return info.summary
  return list === 'add'
    ? 'Every capability at once'
    : 'Drop every capability: the container gets only those under Add capabilities'
}

/**
 * What an empty picker says the container has, which privileged mode and an ALL in the other list decide: Docker's
 * defaults only when neither is there (effectiveCapabilities).
 */
export function noneText(list: CapList, other: readonly string[], privileged: boolean): string {
  if (privileged) return 'None: privileged mode gives the container every capability'
  const otherAll = other.some((n) => normalizeCap(n) === ALL_CAPABILITIES)
  if (list === 'add')
    return otherAll
      ? 'None: with Drop ALL, the container has no capabilities'
      : "None beyond Docker's defaults"
  return otherAll ? 'None: with Add ALL, the container has every capability' : "None: Docker's defaults stay"
}

/** A risk fragment ("in host network mode …") as a sentence of its own. */
export function riskSentence(risk: string): string {
  return `${risk.charAt(0).toUpperCase()}${risk.slice(1)}`
}

/** How a chosen name shows: as stored (never rewritten), with what the catalog knows of it under any spelling. */
export function capChip(name: string, list: CapList): Omit<CapChoice, 'chosen'> {
  const info = capInfo(name)
  return {
    name,
    known: !!info,
    summary: info ? capSummary(info, list) : UNKNOWN_CAP,
    risk: list === 'add' ? (info?.risk ?? null) : null,
  }
}

/** The words of a summary, in lower case, that a search term can start. */
const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/)

/**
 * How well a capability matches a search, lower is better, or null when it does not: 0 the name itself ("net admin",
 * "cap_net_admin" and "NET_ADMIN" all are NET_ADMIN), 1 the start of the name, 2 every word in the name, 3 every word
 * in the name or the start of a word of what it allows ("port" finds NET_BIND_SERVICE, "clock" SYS_TIME).
 */
export function capMatch(name: string, summary: string, search: string): number | null {
  const terms = search.trim().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return 0
  const whole = normalizeCap(terms.join('_'))
  if (name === whole) return 0
  if (name.startsWith(whole)) return 1
  const inName = (t: string) => name.includes(normalizeCap(t))
  if (terms.every(inName)) return 2
  const said = words(summary)
  const inSummary = (t: string) => {
    const term = t.toLowerCase()
    return said.some((w) => w.startsWith(term))
  }
  return terms.every((t) => inName(t) || inSummary(t)) ? 3 : null
}

/**
 * The groups a picker lists, in order, each sorted by how well it matches the search and then by name, empty groups
 * left out. `chosen` is the picker's own list, `other` the other picker's (Add's for Drop and the reverse): an ALL
 * there changes what matters here. A search that is a well-formed name the catalog lacks offers that name too, unless
 * it is the start of one the catalog has, or a plain word in lower case that finds something.
 */
export function capabilityGroups({
  list,
  chosen,
  other,
  search,
}: {
  list: CapList
  chosen: readonly string[]
  other: readonly string[]
  search: string
}): CapGroup[] {
  const mine = new Set(chosen.map(normalizeCap))
  const otherAll = other.some((n) => normalizeCap(n) === ALL_CAPABILITIES)
  const pick = (infos: readonly CapabilityInfo[]): CapChoice[] =>
    infos
      .map((info) => {
        const summary = capSummary(info, list)
        return { info, summary, rank: capMatch(info.name, summary, search) }
      })
      .filter((x): x is typeof x & { rank: number } => x.rank !== null)
      .sort((a, b) => a.rank - b.rank || (a.info.name < b.info.name ? -1 : 1))
      .map(({ info, summary }) => ({
        name: info.name,
        known: true,
        summary,
        risk: list === 'add' ? (info.risk ?? null) : null,
        chosen: mine.has(info.name),
      }))
  const defaults: CapGroup = {
    id: 'defaults',
    heading:
      list === 'drop'
        ? 'Granted by default'
        : otherAll
          ? "Docker's defaults, which Drop ALL takes away"
          : 'Granted by default: adding one changes nothing',
    choices: pick(CAPABILITIES.filter((c) => c.default)),
  }
  const extra: CapGroup = {
    id: 'extra',
    heading:
      list === 'drop' && !otherAll
        ? 'Not granted by default: dropping one changes nothing'
        : 'Not granted by default',
    choices: pick(CAPABILITIES.filter((c) => !c.default)),
  }
  const all: CapGroup = { id: 'all', heading: 'Every capability', choices: pick([ALL_CAPABILITIES_INFO]) }
  const groups =
    list === 'drop' ? [all, defaults, extra] : otherAll ? [defaults, extra, all] : [extra, defaults, all]
  const typed = normalizeCap(search)
  // not while it is still the start of a name the catalog has ("SYS_" on the way to SYS_TIME), nor for a plain word
  // the catalog answers ("clock" finds SYS_TIME; CLOCK, written as a name, is offered too)
  const partOfKnown = CAPABILITIES.some((c) => c.name.startsWith(typed)) || ALL_CAPABILITIES.startsWith(typed)
  const trimmed = search.trim()
  const asName = trimmed.includes('_') || trimmed === trimmed.toUpperCase()
  const found = groups.some((g) => g.choices.length > 0)
  if (isCapName(search) && !capInfo(typed) && !partOfKnown && (asName || !found))
    groups.push({
      id: 'typed',
      heading: 'Unknown to Space station',
      choices: [{ name: typed, known: false, summary: UNKNOWN_CAP, risk: null, chosen: mine.has(typed) }],
    })
  return groups.filter((g) => g.choices.length > 0)
}

/**
 * A picker's list after a choice is picked: a chosen one comes out (under every spelling it is stored as), another
 * goes on at the end. The names already there stay as they are stored.
 */
export function toggleCap(chosen: readonly string[], name: string): string[] {
  const n = normalizeCap(name)
  return chosen.some((c) => normalizeCap(c) === n)
    ? chosen.filter((c) => normalizeCap(c) !== n)
    : [...chosen, name]
}
