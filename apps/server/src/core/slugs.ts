/**
 * The rules for the slug of a new project or a new service, which names its containers, networks and DNS names and
 * never changes. projects.create, services.create, services.duplicate and an import (import/plan.ts) share them.
 */
import { RESERVED_PROJECT_SLUGS, RESERVED_SERVICE_SLUGS, slugSchema } from '@space-station/shared'
import type { App } from '#/app.ts'
import { getProject, getProjectBySlug, listAllServices, listServices } from './records.ts'

const NOT_A_SLUG = 'Choose a slug: lowercase letters, digits and dashes'

/** Why a new project cannot have this slug: not a slug, reserved, or another project's. Null when it can. */
export function newProjectSlugProblem(app: App, slug: string): string | null {
  if (!slugSchema.safeParse(slug).success) return NOT_A_SLUG
  if (RESERVED_PROJECT_SLUGS.has(slug)) return `"${slug}" is reserved; choose another slug`
  if (getProjectBySlug(app, slug)) return `A project with the slug "${slug}" already exists`
  return null
}

/**
 * Why a new service of the project cannot have this slug: not a slug, reserved for a variable scope, taken in the
 * project, or giving the same container names (`<project>-<service>-<n>`) as a service of another project. `id` is
 * null for a project an import is about to create, which has no services yet.
 */
export function newServiceSlugProblem(
  app: App,
  project: { id: string | null; slug: string },
  slug: string,
): string | null {
  if (!slugSchema.safeParse(slug).success) return NOT_A_SLUG
  if (RESERVED_SERVICE_SLUGS.has(slug))
    return `"${slug}" is reserved: \${{${slug}.KEY}} means a ${slug === 'global' ? 'server-wide' : 'shared'} variable. Choose another slug.`
  if (project.id && listServices(app, project.id).some((s) => s.slug === slug))
    return `This project already has a service called "${slug}"`
  const prefix = `${project.slug}-${slug}`
  for (const s of listAllServices(app)) {
    const p = getProject(app, s.projectId)
    if (p && p.id !== project.id && `${p.slug}-${s.slug}` === prefix)
      return `"${slug}" would clash with service ${s.slug} of project ${p.slug} (both named ${prefix}-…). Pick another slug.`
  }
  return null
}
