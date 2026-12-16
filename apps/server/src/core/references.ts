/**
 * The arrows of the project canvas: which service's variables name which other service (`${{db.URL}}`, directly or
 * through a shared variable). Each arrow goes from the service that references to the one it references.
 *
 * Two views are compared: the applied settings (what runs) and the staged ones (what the next deploy applies). An
 * arrow only the staged settings have is `staged`, drawn dashed; one the staged settings drop is left out, as the
 * card already shows its changes are staged. A service staged for deletion keeps the arrows it has now.
 */
import { referencedServices } from '@space-station/shared'
import type { Project, Service } from './records.ts'

export interface ServiceReference {
  /** The service whose variables reference. */
  from: string
  /** The service referenced. */
  to: string
  /** Only the staged settings reference it. */
  staged: boolean
}

const values = (vars: Record<string, { value: string }>): Record<string, string> => {
  // no prototype: a variable name is never mistaken for an Object.prototype member
  const out: Record<string, string> = Object.create(null)
  for (const [k, v] of Object.entries(vars)) out[k] = v.value
  return out
}

export function serviceReferences(project: Project, services: readonly Service[]): ServiceReference[] {
  const bySlug = new Map(services.map((s) => [s.slug, s.id]))
  const slugs = new Set(bySlug.keys())
  const applied = values(project.shared)
  const staged = values(project.sharedDraft ?? project.shared)
  const out: ServiceReference[] = []
  for (const s of services) {
    const now = s.spec
      ? referencedServices(s.slug, values(s.spec.variables), applied, slugs)
      : new Set<string>()
    const next = s.pendingDelete
      ? now
      : referencedServices(s.slug, values((s.draft ?? s.spec)?.variables ?? {}), staged, slugs)
    for (const slug of next) {
      const to = bySlug.get(slug)
      if (to) out.push({ from: s.id, to, staged: !now.has(slug) })
    }
  }
  return out
}
