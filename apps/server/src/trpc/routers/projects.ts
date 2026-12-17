import { posix } from 'node:path'
import {
  idSchema,
  type NetworkSettings,
  projectNetworkSettingsSchema,
  RESERVED_PROJECT_SLUGS,
  slugify,
  slugSchema,
} from '@space-station/shared'
import { z } from 'zod'
import { domainNames } from '#/core/env.ts'
import { getProjectBySlug, listServices, type ProjectRow, toProject } from '#/core/records.ts'
import { serviceReferences } from '#/core/references.ts'
import { hostDataDir, VOLUMES_FOLDER } from '#/core/volume-storage.ts'
import { audit } from '#/db/audit.ts'
import { derivedRedeploys, stagedSummary } from '#/engine/apply.ts'
import { exportCompose } from '#/engine/compose.ts'
import {
  NetworkSettingsError,
  type NetworkTarget,
  reportContext,
  reportFor,
  saveNetworkSettings,
  storedNetworkSettings,
} from '#/engine/networks.ts'
import { deleteProject, ProjectDeleteError, projectDeletePreview } from '#/engine/projects.ts'
import { serviceUpdate } from '#/engine/updates.ts'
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
      const states = services.map((s) => app.engine.status(s))
      const statuses = states.map((s) => s.status)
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
        /** Services with an update within their tag (engine/updates.ts): the project card's arrow. */
        updates: services.filter((s, i) => serviceUpdate(app, s, states[i]?.active ?? null)?.available)
          .length,
        // a service redeployed for its resolved variables alone (a referenced service was rolled back) is staged too
        staged:
          services.filter((s) => s.draft || s.pendingDelete).length +
          (project.sharedDraft ? 1 : 0) +
          derivedRedeploys(app, project, services, domains).size,
        // the slug seeds an Auto colour, as on the service cards, so an icon looks the same on both pages
        icons: services
          .slice(0, 6)
          .map((s) => ({ id: s.id, slug: s.slug, name: s.name, icon: s.icon, iconColor: s.iconColor })),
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
        iconColor: s.iconColor,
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
      services: services.map((s) =>
        serviceCard(app, s, project, { redeployStaged: redeploys.has(s.id), services }),
      ),
      /** The canvas's arrows: which service references which (core/references.ts). */
      references: serviceReferences(project, services),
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
      const changed = [
        input.name !== project.name
          ? `name ${JSON.stringify(project.name)} → ${JSON.stringify(input.name)}`
          : '',
        input.description !== project.description ? 'description' : '',
      ].filter(Boolean)
      if (changed.length)
        audit(ctx.app.db, {
          actor: ctx.user.username,
          action: 'project.update',
          target: project.slug,
          detail: changed.join('; '),
          ip: ctx.ip,
        })
      ctx.app.bus.change({ kind: 'projects' })
      return { ok: true }
    }),

  /**
   * The project network's settings report (engine/networks.ts reportFor): its subnet and gateway with the halves
   * (`p-<project>` and `p-<project>_names`), whether Docker's networks match them, and the members: the services on
   * it with their addresses, and containers on it that are no member's. What is wrong with settings is
   * networks.check's.
   */
  network: protectedProcedure.input(z.object({ id: idSchema })).query(async ({ ctx, input }) => {
    const { app } = ctx
    const project = requireProject(app, input.id)
    const target: NetworkTarget = { kind: 'project', id: project.id, slug: project.slug }
    let settings: NetworkSettings | null
    try {
      settings = storedNetworkSettings(app, target)
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
    if (!settings) notFound('Project')
    return reportFor(app, target, settings, await reportContext(app, [target]))
  }),

  /**
   * Saves the project network's subnet and gateway (engine/networks.ts saveNetworkSettings): checked against their
   * rules, Docker's networks, other networks' settings and the LAN IP, under the project's lock. They take effect when
   * Docker creates the project's networks; when those exist the `outcome` is `pending`: Docker keeps their addresses
   * until they are recreated, and deploys go on using them. Audited as `project.network`.
   */
  setNetwork: protectedProcedure
    .input(z.object({ id: idSchema, settings: projectNetworkSettingsSchema }))
    .mutation(async ({ ctx, input }) => {
      const project = requireProject(ctx.app, input.id)
      try {
        return await saveNetworkSettings(
          ctx.app,
          { kind: 'project', id: project.id, slug: project.slug },
          input.settings,
          { actor: ctx.user.username, ip: ctx.ip },
        )
      } catch (err) {
        if (err instanceof NetworkSettingsError) fail(err.message, err.code)
        throw err
      }
    }),

  /** The project's deployed services as a docker-compose.yml. Including secret values is audited like a reveal. */
  exportCompose: protectedProcedure
    .input(z.object({ id: idSchema, includeSecrets: z.boolean().default(false) }))
    .mutation(async ({ ctx, input }) => {
      const project = requireProject(ctx.app, input.id)
      // the volumes' folders as the server has them, for the file's comments; without Docker, a general hint
      const host = await hostDataDir(ctx.app).catch(() => null)
      const result = exportCompose(ctx.app, project, {
        includeSecrets: input.includeSecrets,
        volumesFolder: host && posix.join(host.path, VOLUMES_FOLDER),
      })
      audit(ctx.app.db, {
        actor: ctx.user.username,
        action: 'project.export',
        target: project.slug,
        detail: input.includeSecrets ? 'docker-compose.yml with secret values' : 'docker-compose.yml',
        ip: ctx.ip,
      })
      return result
    }),

  /**
   * What deleting the project would remove (engine/projects.ts projectDeletePreview): its services, which of them are
   * busy, and the volumes "Also delete its volumes" would remove or keep, and why. For the delete dialog.
   */
  deletePreview: protectedProcedure
    .input(z.object({ id: idSchema }))
    .query(({ ctx, input }) => projectDeletePreview(ctx.app, requireProject(ctx.app, input.id))),

  /**
   * Deletes the project, typed to confirm with its slug (engine/projects.ts deleteProject): with `deleteServices`, its
   * services first (at once, not staged), and with `withVolumes` the volumes they were deployed with that no service
   * of another project uses; then its row and its Docker networks. Without `deleteServices`, a project that has
   * services is refused, as before.
   */
  delete: protectedProcedure
    .input(
      z.object({
        id: idSchema,
        deleteServices: z.boolean().default(false),
        withVolumes: z.boolean().default(false),
        confirm: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = requireProject(ctx.app, input.id)
      try {
        const result = await deleteProject(ctx.app, project.id, {
          deleteServices: input.deleteServices,
          withVolumes: input.withVolumes,
          confirm: input.confirm,
          actor: ctx.user.username,
          ip: ctx.ip,
        })
        return { ok: true, ...result }
      } catch (err) {
        if (err instanceof ProjectDeleteError) fail(err.message, err.code)
        throw err
      }
    }),
})
