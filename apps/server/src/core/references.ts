/**
 * The arrows of the project canvas: which service depends on which (`dependsOn`, the Depends on list), and which
 * service's variables, image name or mounts name which other service (`${{db.URL}}`, directly or through a shared
 * variable). One arrow per pair, from the service that depends or references to the other one, saying which of the
 * two it is: a dependency is drawn stronger than a reference.
 *
 * Two views are compared: the applied settings (what runs) and the staged ones (what the next deploy applies). An
 * arrow only the staged settings have is `staged`, drawn dashed, and so is one whose dependency only they have; one the
 * staged settings drop is left out, as the card already shows its changes are staged. A service staged for deletion
 * keeps the arrows it has now.
 */
import { referencedServices, type ServiceSpec, specTemplateTexts } from '@space-station/shared'
import type { Project, Service } from './records.ts'

export interface ServiceReference {
  /** The service that depends on or references the other one. */
  from: string
  /** The service it depends on or references. */
  to: string
  /** Only the staged settings link them, or only they make it a dependency. */
  staged: boolean
  /** `from` depends on `to` (with everything staged). */
  dependsOn: boolean
  /** `from`'s variables, image name or mounts name `to` (with everything staged). */
  references: boolean
}

const values = (vars: Record<string, { value: string }>): Record<string, string> => {
  // no prototype: a variable name is never mistaken for an Object.prototype member
  const out: Record<string, string> = Object.create(null)
  for (const [k, v] of Object.entries(vars)) out[k] = v.value
  return out
}

/**
 * The texts of a spec that can reference: its variables' values, and its image name and mounts with references, under
 * names no variable has ('@' is never in one).
 */
const referencing = (spec: ServiceSpec): Record<string, string> => {
  const out = values(spec.variables)
  for (const [i, t] of specTemplateTexts(spec).entries()) out[`@template${i}`] = t.text
  return out
}

export function serviceReferences(project: Project, services: readonly Service[]): ServiceReference[] {
  const bySlug = new Map(services.map((s) => [s.slug, s.id]))
  const slugs = new Set(bySlug.keys())
  const applied = values(project.shared)
  const staged = values(project.sharedDraft ?? project.shared)
  const out: ServiceReference[] = []
  for (const s of services) {
    const refsNow = s.spec
      ? referencedServices(s.slug, referencing(s.spec), applied, slugs)
      : new Set<string>()
    const depsNow = new Set(s.spec?.dependsOn ?? [])
    const nextSpec = s.pendingDelete ? s.spec : (s.draft ?? s.spec)
    const refsNext = s.pendingDelete
      ? refsNow
      : nextSpec
        ? referencedServices(s.slug, referencing(nextSpec), staged, slugs)
        : new Set<string>()
    const depsNext = new Set(nextSpec?.dependsOn ?? [])
    for (const slug of new Set([...depsNext, ...refsNext])) {
      const to = bySlug.get(slug)
      if (!to || to === s.id) continue
      const dependsOn = depsNext.has(slug)
      out.push({
        from: s.id,
        to,
        staged: !(refsNow.has(slug) || depsNow.has(slug)) || (dependsOn && !depsNow.has(slug)),
        dependsOn,
        references: refsNext.has(slug),
      })
    }
  }
  return out
}
