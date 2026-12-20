/**
 * Dependencies between the services of one project: a service's `dependsOn` lists the services it needs, by slug
 * (Compose's `depends_on`). Starting a service starts what it needs first (dependenciesOf), stopping one stops what
 * needs it first (dependentsOf), and an apply deploys what a service needs before it. Only the services picked count:
 * a variable reference (`${{db.URL}}`) orders deploys and draws an arrow, but never starts or stops anything.
 *
 * A list cannot close a loop (dependencyProblems), as a loop has no start order. The functions here still end on one,
 * as a graph read from settings someone stored is not checked.
 */

/** A service as the graph needs it: its slug and the slugs it depends on. */
export interface DependencyNode {
  slug: string
  dependsOn: readonly string[]
}

/** Each service's slug → the slugs of the services of the graph it depends on (itself and unknown ones left out). */
export type DependencyGraph = ReadonlyMap<string, readonly string[]>

export function dependencyGraph(nodes: Iterable<DependencyNode>): DependencyGraph {
  const list = [...nodes]
  const slugs = new Set(list.map((n) => n.slug))
  const out = new Map<string, string[]>()
  for (const n of list)
    out.set(
      n.slug,
      [...new Set(n.dependsOn)].filter((d) => d !== n.slug && slugs.has(d)),
    )
  return out
}

/** Post-order from `start` along `next`: every node after the ones it leads to; `start` itself left out. */
function postOrder(start: string, next: (slug: string) => readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set([start])
  const visit = (slug: string) => {
    for (const n of next(slug)) {
      if (seen.has(n)) continue
      seen.add(n)
      visit(n)
      out.push(n)
    }
  }
  visit(start)
  return out
}

/**
 * The services `slug` needs, directly or through others, in start order: each one after the ones it needs. Without
 * `slug` itself.
 */
export function dependenciesOf(graph: DependencyGraph, slug: string): string[] {
  return postOrder(slug, (s) => graph.get(s) ?? [])
}

/**
 * The services that need `slug`, directly or through others, in stop order: each one before the ones it needs.
 * Without `slug` itself.
 */
export function dependentsOf(graph: DependencyGraph, slug: string): string[] {
  const needs = new Map<string, string[]>()
  for (const [from, deps] of graph)
    for (const to of deps) {
      const list = needs.get(to)
      if (list) list.push(from)
      else needs.set(to, [from])
    }
  return postOrder(slug, (s) => needs.get(s) ?? [])
}

/** The services that need `slug` directly. */
export function directDependents(graph: DependencyGraph, slug: string): string[] {
  return [...graph].filter(([, deps]) => deps.includes(slug)).map(([s]) => s)
}

/**
 * The shortest way from `from` to `to` along what each service depends on, both ends included (`['web', 'db']` when
 * web depends on db), or null when `from` does not need `to`.
 */
export function dependencyPath(graph: DependencyGraph, from: string, to: string): string[] | null {
  const parent = new Map<string, string>()
  const seen = new Set([from])
  const queue = [from]
  for (let s = queue.shift(); s !== undefined; s = queue.shift())
    for (const n of graph.get(s) ?? []) {
      if (seen.has(n)) continue
      seen.add(n)
      parent.set(n, s)
      if (n === to) {
        const path = [to]
        for (let p = parent.get(to); p !== undefined; p = parent.get(p)) path.unshift(p)
        return path
      }
      queue.push(n)
    }
  return null
}

/**
 * The loop that `slug` depending on `dep` would close, as the services it goes through (`['web', 'db', 'web']`), or
 * null when there is none. Whatever `slug` depends on now is left out: the loop is one of `dep`'s.
 */
export function dependencyLoop(graph: DependencyGraph, slug: string, dep: string): string[] | null {
  if (dep === slug) return [slug, slug]
  const back = dependencyPath(graph, dep, slug)
  return back ? [slug, ...back] : null
}

/**
 * What is wrong with `dependsOn`, the list of service `slug`, among `slugs` (the project's services) and `graph`
 * (what every other service depends on): itself, a service that is not one of the project's, or a loop. One message
 * per problem, naming the service.
 */
export function dependencyProblems(
  slug: string,
  dependsOn: readonly string[],
  slugs: ReadonlySet<string>,
  graph: DependencyGraph,
): string[] {
  const out: string[] = []
  // the graph with this service's list as given, so a loop through it is found from either end
  const others = new Map(graph)
  others.set(
    slug,
    dependsOn.filter((d) => d !== slug && slugs.has(d)),
  )
  for (const dep of new Set(dependsOn)) {
    if (dep === slug) out.push('A service cannot depend on itself')
    else if (!slugs.has(dep)) out.push(`Depends on ${dep}, which is not a service of this project`)
    else {
      const back = dependencyPath(others, dep, slug)
      if (back) out.push(`Depends on ${dep}, which needs ${slug}: ${[slug, ...back].join(' → ')} is a loop`)
    }
  }
  return out
}
