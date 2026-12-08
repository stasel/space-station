import { idSchema, RESERVED_PROJECT_SLUGS, slugify, slugSchema } from '@space-station/shared'
import { z } from 'zod'
import { domainNames } from '#/core/env.ts'
import { getProjectBySlug, listServices, type ProjectRow, toProject } from '#/core/records.ts'
import { audit } from '#/db/audit.ts'
import { derivedRedeploys, stagedSummary } from '#/engine/apply.ts'
import { exportCompose } from '#/engine/compose.ts'
import { removeProjectNetworks } from '#/engine/infra.ts'
import { newId } from '#/ids.ts'
import { fail, notFound, protectedProcedure, router } from '../init.ts'
import { requireProject, serviceCard } from '../views.ts'

export const projectsRouter = router({
  list: protectedProcedure.query(({ ctx }) => {
    const { app } = ctx
    const rows = app.db.all<ProjectRow>('SELECT * FROM projects ORDER BY name COLLATE NOCASE')
    const domains = domainNames(app)
    return rows.map((r) => {
      const project = toProject(app, r)
      const services = listServices(app, project.id)
      const statuses = services.map((s) => app.engine.status(s).status)
      return {
        id: project.id,
        slug: project.slug,
        name: project.name,
        description: project.description,
        services: services.length,
        online: statuses.filter((s) => s === 'online').length,
        failing: statuses.filter((s) =>
          ['crashed', 'crashing', 'oom', 'failed', 'unhealthy', 'missing'].includes(s),
        ).length,
        // a service redeployed for its resolved variables alone (a referenced service was rolled back) is staged too
        staged:
          services.filter((s) => s.draft || s.pendingDelete).length +
          (project.sharedDraft ? 1 : 0) +
          derivedRedeploys(app, project, services, domains).size,
        icons: services.slice(0, 6).map((s) => ({ id: s.id, name: s.name, icon: s.icon })),
        createdAt: project.createdAt,
      }
    })
  }),

  /**
   * Every service of every project, for the command palette; in the order of the projects list and, within a
   * project, of its page. Here because live updates refetch the projects queries on every service change.
   */
  allServices: protectedProcedure.query(({ ctx }) => {
    const { app } = ctx
    const projects = app.db.all<Pick<ProjectRow, 'id' | 'slug' | 'name'>>(
      'SELECT id, slug, name FROM projects ORDER BY name COLLATE NOCASE',
    )
    return projects.flatMap((p) =>
      listServices(app, p.id).map((s) => ({
        id: s.id,
        slug: s.slug,
        name: s.name,
        icon: s.icon,
        status: app.engine.status(s).status,
        projectId: p.id,
        projectSlug: p.slug,
        projectName: p.name,
      })),
    )
  }),

  get: protectedProcedure.input(z.object({ slug: z.string() })).query(async ({ ctx, input }) => {
    const { app } = ctx
    const project = getProjectBySlug(app, input.slug) ?? notFound('Project')
    const services = listServices(app, project.id)
    const staged = await stagedSummary(app, project)
    const redeploys = new Set(staged.items.filter((i) => i.kind === 'redeploy').map((i) => i.serviceId))
    return {
      id: project.id,
      slug: project.slug,
      name: project.name,
      description: project.description,
      sharedCount: Object.keys(project.sharedDraft ?? project.shared).length,
      services: services.map((s) => serviceCard(app, s, project, { redeployStaged: redeploys.has(s.id) })),
      stagedCount: staged.count,
      stagedErrors: staged.errors.length + staged.items.reduce((n, i) => n + i.errors.length, 0),
    }
  }),

  create: protectedProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(64),
        slug: slugSchema.optional(),
        description: z.string().max(500).default(''),
      }),
    )
    .mutation(({ ctx, input }) => {
      const { app } = ctx
      const slug = input.slug ?? slugify(input.name)
      if (!slugSchema.safeParse(slug).success) fail('Choose a slug: lowercase letters, digits and dashes')
      if (RESERVED_PROJECT_SLUGS.has(slug)) fail(`"${slug}" is reserved; choose another slug`)
      if (getProjectBySlug(app, slug)) fail(`A project with the slug "${slug}" already exists`)
      const id = newId()
      const t = Date.now()
      app.db.run(
        `INSERT INTO projects (id, slug, name, description, created_at, updated_at) VALUES (:id, :slug, :name, :d, :t, :t)`,
        { id, slug, name: input.name, d: input.description, t },
      )
      audit(app.db, { actor: ctx.user.username, action: 'project.create', target: slug, ip: ctx.ip })
      app.bus.change({ kind: 'projects' })
      return { id, slug }
    }),

  update: protectedProcedure
    .input(
      z.object({ id: idSchema, name: z.string().trim().min(1).max(64), description: z.string().max(500) }),
    )
    .mutation(({ ctx, input }) => {
      const project = requireProject(ctx.app, input.id)
      ctx.app.db.run('UPDATE projects SET name = :n, description = :d, updated_at = :t WHERE id = :id', {
        n: input.name,
        d: input.description,
        t: Date.now(),
        id: project.id,
      })
      ctx.app.bus.change({ kind: 'projects' })
      return { ok: true }
    }),

  /** The project's deployed services as a docker-compose.yml. Including secret values is audited like a reveal. */
  exportCompose: protectedProcedure
    .input(z.object({ id: idSchema, includeSecrets: z.boolean().default(false) }))
    .mutation(({ ctx, input }) => {
      const project = requireProject(ctx.app, input.id)
      const result = exportCompose(ctx.app, project, { includeSecrets: input.includeSecrets })
      audit(ctx.app.db, {
        actor: ctx.user.username,
        action: 'project.export',
        target: project.slug,
        detail: input.includeSecrets ? 'docker-compose.yml with secret values' : 'docker-compose.yml',
        ip: ctx.ip,
      })
      return result
    }),

  /** Deletes an empty project, then its Docker networks (best-effort: a network that stays is logged). */
  delete: protectedProcedure.input(z.object({ id: idSchema })).mutation(async ({ ctx, input }) => {
    const project = requireProject(ctx.app, input.id)
    if (listServices(ctx.app, project.id).length > 0) fail('Delete the services of this project first')
    ctx.app.db.run('DELETE FROM projects WHERE id = :id', { id: project.id })
    audit(ctx.app.db, {
      actor: ctx.user.username,
      action: 'project.delete',
      target: project.slug,
      ip: ctx.ip,
    })
    ctx.app.bus.change({ kind: 'projects' })
    // awaited, so a project created again with the same slug right after never deploys onto a network on its way out
    await removeProjectNetworks(ctx.app, project)
    return { ok: true }
  }),
})
