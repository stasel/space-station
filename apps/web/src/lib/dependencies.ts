/**
 * A service's Depends on (features/depends-on-picker.tsx) and the dialogs that ask before Start or Stop act on other
 * services too (features/service-actions.tsx): the choices the picker offers, which services need this one, and the
 * dialogs' words. The graph is the canvas's arrows (`projects.get` references), which say who depends on whom with
 * everything staged. Pure, so the unit tests import it (no imports from the web app).
 */
import { dependencyGraph, dependencyLoop } from '@space-station/shared'

/** A service of the project, as the project page lists it. */
export interface ProjectService {
  id: string
  slug: string
  name: string
  /** Staged for deletion (1, or 2 with its volumes). */
  pendingDelete?: number
}

/** An arrow of the canvas (core/references.ts on the server), by service id. */
export interface ServiceLink {
  from: string
  to: string
  dependsOn: boolean
  references: boolean
}

export interface DependencyChoice {
  slug: string
  name: string
  /** In the list being edited. */
  chosen: boolean
  /** The service's settings reference it (`${{db.URL}}`): the likely ones come first. */
  referenced: boolean
  /** Why it cannot be picked (a loop, a staged deletion), or null. A chosen one can always be taken out. */
  unavailable: string | null
}

/** "a", "a and b", "a, b and c". */
export function listText(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/**
 * Why `self` cannot depend on `dep`: the loop it would close, in words ("db depends on this service", "db depends on
 * this service through cache, api"), or null. `chosen` is self's list as edited.
 */
export function loopText(
  self: ProjectService,
  dep: ProjectService,
  services: readonly ProjectService[],
  links: readonly ServiceLink[],
  chosen: readonly string[],
): string | null {
  const slugOf = new Map(services.map((s) => [s.id, s.slug]))
  const nameOf = new Map(services.map((s) => [s.slug, s.name]))
  const graph = dependencyGraph(
    services.map((s) => ({
      slug: s.slug,
      dependsOn:
        s.id === self.id
          ? chosen
          : links.filter((l) => l.from === s.id && l.dependsOn).map((l) => slugOf.get(l.to) ?? ''),
    })),
  )
  const loop = dependencyLoop(graph, self.slug, dep.slug)
  if (!loop) return null
  // [self, dep, …, self]: what lies between dep and self
  const through = loop.slice(2, -1).map((slug) => nameOf.get(slug) ?? slug)
  return `${dep.name} depends on this service${through.length ? ` through ${listText(through)}` : ''}`
}

/**
 * The services `self` can depend on, for its picker: every other service of the project whose name or slug has
 * `search` in it, the ones its settings reference first (`${{db.URL}}`: most likely the ones it needs), then by name.
 * One that depends on `self`, directly or through others, cannot be picked, as a loop has no start order; nor can one
 * staged for deletion.
 */
export function dependencyChoices(opts: {
  self: ProjectService
  services: readonly ProjectService[]
  links: readonly ServiceLink[]
  chosen: readonly string[]
  search?: string
}): DependencyChoice[] {
  const { self, services, links, chosen } = opts
  const q = (opts.search ?? '').trim().toLowerCase()
  const referenced = new Set(links.filter((l) => l.from === self.id && l.references).map((l) => l.to))
  return services
    .filter((s) => s.id !== self.id)
    .filter((s) => !q || s.slug.includes(q) || s.name.toLowerCase().includes(q))
    .map((s) => {
      const isChosen = chosen.includes(s.slug)
      return {
        slug: s.slug,
        name: s.name,
        chosen: isChosen,
        referenced: referenced.has(s.id),
        unavailable: isChosen
          ? null
          : s.pendingDelete
            ? 'Staged for deletion'
            : loopText(self, s, services, links, chosen),
      }
    })
    .sort((a, b) => Number(b.referenced) - Number(a.referenced) || a.name.localeCompare(b.name))
}

/** The names of the services that depend on `self`, with everything staged, by name. */
export function neededBy(
  self: ProjectService,
  services: readonly ProjectService[],
  links: readonly ServiceLink[],
): string[] {
  const nameOf = new Map(services.map((s) => [s.id, s.name]))
  return links
    .filter((l) => l.to === self.id && l.dependsOn)
    .map((l) => nameOf.get(l.from) ?? '')
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b))
}

export type CascadeAction = 'start' | 'stop'

/**
 * What the dialog says before Start or Stop also acts on `others` (services.cascade: the stopped services the service
 * depends on, or the running ones that depend on it): a line before the list of their names, which the dialog shows
 * as bullets in the order the server acts on them, and one after it.
 */
export function cascadeText(
  action: CascadeAction,
  name: string,
  others: readonly unknown[],
): { title: string; lead: string; after: string; confirmLabel: string } {
  const one = others.length === 1
  const count = `${others.length + 1} services`
  if (action === 'start')
    return {
      title: `Start ${name}?`,
      lead: one
        ? `${name} depends on this service, which is stopped and starts first:`
        : `${name} depends on these services, which are stopped and start first, in this order:`,
      after: one
        ? `${name} starts once it passes its health check.`
        : `Each starts once the one before it passes its health check, and ${name} starts last.`,
      confirmLabel: `Start ${count}`,
    }
  return {
    title: `Stop ${name}?`,
    lead: one
      ? `This service depends on ${name} and stops first:`
      : `These services depend on ${name} and stop first, in this order:`,
    after: one ? 'It stays stopped until you start it.' : 'They stay stopped until you start them.',
    confirmLabel: `Stop ${count}`,
  }
}
