/**
 * The rules for the slug of a new project or a new service, which names its containers, networks and DNS names and
 * never changes. projects.create, services.create, services.duplicate and an import (import/plan.ts) share them.
 */
import { RESERVED_PROJECT_SLUGS, RESERVED_SERVICE_SLUGS, slugSchema } from '@space-station/shared'
import type { App } from '#/app.ts'
import { getProjectBySlug } from './records.ts'

const NOT_A_SLUG = 'Choose a slug: lowercase letters, digits and dashes'

/** Why a new project cannot have this slug: not a slug, reserved, or another project's. Null when it can. */
export function newProjectSlugProblem(app: App, slug: string): string | null {
  if (!slugSchema.safeParse(slug).success) return NOT_A_SLUG
  if (RESERVED_PROJECT_SLUGS.has(slug)) return `"${slug}" is reserved; choose another slug`
  if (getProjectBySlug(app, slug)) return `A project with the slug "${slug}" already exists`
  return null
}

/** A service's slug and its project, as newServiceSlugProblem compares them. */
export interface TakenSlug {
  slug: string
  projectId: string
  projectSlug: string
}

/**
 * The slugs of every service on the server, oldest first. Read as they are, not through core/records.ts, which would
 * decrypt every variable and leave out a service whose settings cannot be read: its slug is taken all the same.
 */
export function takenSlugs(app: App): TakenSlug[] {
  return app.db.all<TakenSlug>(
    `SELECT s.slug, s.project_id AS projectId, p.slug AS projectSlug
     FROM services s JOIN projects p ON p.id = s.project_id ORDER BY s.created_at`,
  )
}

/**
 * Why a new service of the project cannot have this slug: not a slug, reserved for a variable scope, taken in the
 * project, or giving the same container names (`<project>-<service>-<n>`) as a service of another project. `id` is
 * null for a project an import is about to create, which has no services yet. `taken`: the server's slugs, for a
 * caller that checks many (an import).
 */
export function newServiceSlugProblem(
  app: App,
  project: { id: string | null; slug: string },
  slug: string,
  taken: readonly TakenSlug[] = takenSlugs(app),
): string | null {
  if (!slugSchema.safeParse(slug).success) return NOT_A_SLUG
  if (RESERVED_SERVICE_SLUGS.has(slug))
    return `"${slug}" is reserved: \${{${slug}.KEY}} means a ${slug === 'global' ? 'server-wide' : 'shared'} variable. Choose another slug.`
  if (taken.some((s) => s.projectId === project.id && s.slug === slug))
    return `This project already has a service called "${slug}"`
  const prefix = `${project.slug}-${slug}`
  const clash = taken.find((s) => s.projectId !== project.id && `${s.projectSlug}-${s.slug}` === prefix)
  return clash
    ? `"${slug}" would clash with service ${clash.slug} of project ${clash.projectSlug} (both named ${prefix}-…). Pick another slug.`
    : null
}
