import {
  defaultSpec,
  envKeySchema,
  httpRouteSchema,
  iconColorSchema,
  idSchema,
  MAX_PORTS,
  MAX_ROUTES,
  mountSchema,
  portMappingSchema,
  type ServiceSpec,
  sameSpec,
  serviceSpecSchema,
  slugify,
  slugSchema,
  sourceSchema,
  specSectionSchema,
  VARIABLE_VALUE_MAX,
} from '@space-station/shared'
import { z } from 'zod'
import type { App } from '#/app.ts'
import {
  getDeployment,
  getProject,
  getService,
  insertService,
  listServices,
  type Project,
  type Service,
  saveDraft,
} from '#/core/records.ts'
import { newServiceSlugProblem } from '#/core/slugs.ts'
import { audit } from '#/db/audit.ts'
import { ApplyError, rollbackTo } from '#/engine/apply.ts'
import { cascadePlan, startWithDependencies, stopWithDependents } from '#/engine/dependencies.ts'
import { DeployError } from '#/engine/engine.ts'
import { serviceAddresses } from '#/engine/networks.ts'
import { whyDown } from '#/engine/why-down.ts'
import { fail, notFound, protectedProcedure, router } from '../init.ts'
import { requireProject, requireService, serviceDetail } from '../views.ts'

/** Validates a full spec and turns zod issues into one readable error. */
function validateSpec(app: App, spec: ServiceSpec): ServiceSpec {
  const r = serviceSpecSchema.safeParse(spec)
  if (!r.success) fail(r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n'))
  const domainIds = new Set(app.db.all<{ id: string }>('SELECT id FROM domains').map((d) => d.id))
  for (const route of r.data.routes)
    if (!domainIds.has(route.domainId)) fail('Unknown domain. Add it on the Domains page first.')
  return r.data
}

/** Stores the edit as the service's draft; an edit back to the applied spec (in any order) leaves nothing staged. */
function stage(app: App, serviceId: string, applied: ServiceSpec | null, next: ServiceSpec): void {
  saveDraft(app, serviceId, applied && sameSpec(applied, next) ? null : next)
}

/**
 * A variable of a new service, as the New service dialog's editor holds it. `buildArg` is stored as variables.upsert
 * stores it; the dialog sends it only for a GitHub source, as an image is never built.
 */
const initialVariable = z.object({
  key: envKeySchema,
  value: z.string().max(VARIABLE_VALUE_MAX),
  secret: z.boolean().default(false),
  buildArg: z.boolean().default(false),
})

/** A place on the project canvas: any finite number, kept within reach of the view. */
const canvasCoordinate = z
  .number()
  .finite()
  .transform((n) => Math.min(100_000, Math.max(-100_000, n)))

/** How far a duplicate's card sits from the original's, down and right, so both stay in sight. */
const DUPLICATE_OFFSET = 40

/** A service staged for deletion is frozen: no setting changes and no new deployments until that is settled. */
function notStagedForDeletion(svc: Service): void {
  if (svc.pendingDelete) fail('This service is staged for deletion')
}

/** Its delete runs already (an apply, or the project's): a step that takes it back would not hold. */
function notBeingDeleted(app: App, svc: Service): void {
  if (app.engine.deleting(svc.id)) fail('This service is being deleted')
}

/** Refuses a slug a new service of the project cannot have (core/slugs.ts). */
function checkNewSlug(app: App, project: Project, slug: string): void {
  const problem = newServiceSlugProblem(app, project, slug)
  if (problem) fail(problem)
}

/** An audit entry for a staging step on a service, named `<project>/<service>` as `service.stage_create`'s is. */
function auditService(
  ctx: { app: App; user: { username: string }; ip: string },
  svc: Service,
  action: string,
  detail?: string,
): void {
  const project = getProject(ctx.app, svc.projectId)
  audit(ctx.app.db, {
    actor: ctx.user.username,
    action,
    target: project ? `${project.slug}/${svc.slug}` : svc.slug,
    detail,
    ip: ctx.ip,
  })
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof DeployError) fail(err.message, 'PRECONDITION_FAILED')
    throw err
  }
}

export const servicesRouter = router({
  get: protectedProcedure.input(z.object({ id: idSchema })).query(({ ctx, input }) => {
    const svc = requireService(ctx.app, input.id)
    const project = requireProject(ctx.app, svc.projectId)
    return serviceDetail(ctx.app, svc, project)
  }),

  /** `get` by the slugs. Only tests use it (e2e/home-parity.spec.ts, test/docker/deploy.test.ts). */
  bySlug: protectedProcedure
    .input(z.object({ project: z.string(), service: z.string() }))
    .query(({ ctx, input }) => {
      const row = ctx.app.db.get<{ id: string }>(
        'SELECT s.id FROM services s JOIN projects p ON p.id = s.project_id WHERE p.slug = :p AND s.slug = :s',
        { p: input.project, s: input.service },
      )
      if (!row) notFound('Service')
      const svc = requireService(ctx.app, row.id)
      return serviceDetail(ctx.app, svc, requireProject(ctx.app, svc.projectId))
    }),

  /**
   * The addresses of the service's container on its project's network and its shared networks, each with its
   * private-names address (engine/networks.ts serviceAddresses): `{ unavailable, networks }`. `networks` is empty
   * without a container and in host network mode; when Docker cannot be asked, `unavailable` says why instead of an
   * error, so the sheet shows the rest. Only reads Docker.
   */
  addresses: protectedProcedure
    .input(z.object({ id: idSchema }))
    .query(({ ctx, input }) => serviceAddresses(ctx.app, requireService(ctx.app, input.id))),

  /**
   * What the General tab says of a service that is down, below the sentence that is in the service itself: Docker's
   * error, the last lines of its log or of its health check, all masked, its restart policy and its memory limit
   * (engine/why-down.ts). Null when Docker or the container is not there to ask, never an error. Only reads Docker.
   */
  whyDown: protectedProcedure
    .input(z.object({ id: idSchema }))
    .query(({ ctx, input }) => whyDown(ctx.app, requireService(ctx.app, input.id))),

  /** Stages a new service. Nothing runs until the change is applied. */
  create: protectedProcedure
    .input(
      z.object({
        projectId: idSchema,
        name: z.string().trim().min(1).max(64),
        slug: slugSchema.optional(),
        icon: z.string().max(64).default(''),
        iconColor: iconColorSchema.default(''),
        source: sourceSchema,
        ports: z.array(portMappingSchema).max(MAX_PORTS).default([]),
        routes: z.array(httpRouteSchema).max(MAX_ROUTES).default([]),
        mounts: z.array(mountSchema).max(64).default([]),
        variables: z.array(initialVariable).max(500).default([]),
      }),
    )
    .mutation(({ ctx, input }) => {
      const { app } = ctx
      const project = requireProject(app, input.projectId)
      const slug = input.slug ?? slugify(input.name)
      checkNewSlug(app, project, slug)
      const spec = validateSpec(app, {
        ...defaultSpec(input.source),
        ports: input.ports,
        routes: input.routes,
        mounts: input.mounts,
        variables: Object.fromEntries(
          input.variables.map((v) => [v.key, { value: v.value, secret: v.secret, buildArg: v.buildArg }]),
        ),
      })
      const position =
        app.db.get<{ n: number }>(
          'SELECT COALESCE(MAX(position), 0) + 1 AS n FROM services WHERE project_id = :p',
          { p: project.id },
        )?.n ?? 1
      const id = insertService(app, {
        projectId: project.id,
        slug,
        name: input.name,
        icon: input.icon,
        iconColor: input.iconColor,
        position,
        canvas: null,
        draft: spec,
      })
      audit(app.db, {
        actor: ctx.user.username,
        action: 'service.stage_create',
        target: `${project.slug}/${slug}`,
        ip: ctx.ip,
      })
      app.bus.change({ kind: 'project', projectId: project.id })
      return { id, slug }
    }),

  /**
   * Stages a new service with another one's settings: what its sheet shows (its staged settings, else its applied
   * ones), variables and their secret values included, so a service never deployed can be copied too. Made here, as
   * the browser never gets secret values. Port mappings and HTTP addresses are copied as they are: the review's
   * checks say which ones the original still holds. `volumes` renames the volumes the copy mounts (old name → new
   * name): the Duplicate dialog gives each one a new empty volume, named by the client as the New service dialog
   * names them; a volume left out is shared with the original, files and all. Its icon and icon colour are the
   * original's.
   *
   * `projectId` puts the copy in another project, as a new service there: every name made from the project and
   * the slug is the copy's own (container, private name, project network), and its references resolve in that
   * project, which the target's review checks. Its card goes last there, placed by the page; in the same project it
   * goes right after the original's. The original is left as it is: there is no move, which would change every name
   * the original runs under. Audited (`service.stage_duplicate`, by the copy's name, from which service).
   */
  duplicate: protectedProcedure
    .input(
      z.object({
        id: idSchema,
        name: z.string().trim().min(1).max(64),
        slug: slugSchema.optional(),
        volumes: z.record(slugSchema, slugSchema).default({}),
        projectId: idSchema.optional(),
      }),
    )
    .mutation(({ ctx, input }) => {
      const { app } = ctx
      const src = requireService(app, input.id)
      const from = requireProject(app, src.projectId)
      const project = input.projectId ? requireProject(app, input.projectId) : from
      const elsewhere = project.id !== from.id
      const base = src.draft ?? src.spec
      if (!base)
        fail(
          src.draftError
            ? `The staged settings of ${src.slug} cannot be read: ${src.draftError}`
            : 'The service has no settings yet',
        )
      const slug = input.slug ?? slugify(input.name)
      checkNewSlug(app, project, slug)
      const mounted = new Set(base.mounts.flatMap((m) => (m.type === 'volume' ? [m.volume] : [])))
      for (const v of Object.keys(input.volumes))
        if (!mounted.has(v)) fail(`${src.slug} does not mount a volume called ${v}`)
      // what it depends on goes by slug: in another project, only the services of those names there
      const there = elsewhere ? new Set(listServices(app, project.id).map((s) => s.slug)) : null
      const spec = validateSpec(app, {
        ...base,
        dependsOn: there ? base.dependsOn.filter((d) => there.has(d)) : base.dependsOn,
        mounts: base.mounts.map((m) =>
          m.type === 'volume' && Object.hasOwn(input.volumes, m.volume)
            ? { ...m, volume: input.volumes[m.volume] as string }
            : m,
        ),
      })
      const id = app.db.tx(() => {
        // on the canvas, a little below and right of the original, when it has a place there; on another project's
        // canvas the page places it
        const near = !elsewhere && src.canvas
        const id = insertService(app, {
          projectId: project.id,
          slug,
          name: input.name,
          icon: src.icon,
          iconColor: src.iconColor,
          // numbered below, with the others
          position: 0,
          canvas: near ? { x: near.x + DUPLICATE_OFFSET, y: near.y + DUPLICATE_OFFSET } : null,
          draft: spec,
        })
        // the project's services are numbered again in their order (positions may tie: the page orders those by
        // creation), the copy put right after the original, or last in another project
        const order = app.db
          .all<{ id: string }>(
            'SELECT id FROM services WHERE project_id = :p AND id != :id ORDER BY position, created_at',
            { p: project.id, id },
          )
          .map((r) => r.id)
        order.splice(elsewhere ? order.length : order.indexOf(src.id) + 1, 0, id)
        for (const [i, sid] of order.entries())
          app.db.run('UPDATE services SET position = :pos WHERE id = :id', { pos: i + 1, id: sid })
        return id
      })
      audit(app.db, {
        actor: ctx.user.username,
        action: 'service.stage_duplicate',
        target: `${project.slug}/${slug}`,
        detail: `from ${elsewhere ? `${from.slug}/` : ''}${src.slug}`,
        ip: ctx.ip,
      })
      app.bus.change({ kind: 'project', projectId: project.id })
      return { id, slug, projectSlug: project.slug }
    }),

  /**
   * Moves cards on the project canvas: one dragged, or every card at once (Arrange). Saved at once, not staged: where
   * a card sits changes nothing that runs. Not audited for the same reason, like the zoom and pan the browser keeps.
   */
  layout: protectedProcedure
    .input(
      z.object({
        projectId: idSchema,
        positions: z
          .array(z.object({ id: idSchema, x: canvasCoordinate, y: canvasCoordinate }))
          .min(1)
          .max(500),
      }),
    )
    .mutation(({ ctx, input }) => {
      const { app } = ctx
      const project = requireProject(app, input.projectId)
      const ids = new Set(
        app.db
          .all<{ id: string }>('SELECT id FROM services WHERE project_id = :p', { p: project.id })
          .map((r) => r.id),
      )
      for (const p of input.positions) if (!ids.has(p.id)) notFound('Service')
      app.db.tx(() => {
        for (const p of input.positions)
          app.db.run('UPDATE services SET canvas_x = :x, canvas_y = :y WHERE id = :id', p)
      })
      app.bus.change({ kind: 'project', projectId: project.id })
      return { ok: true }
    }),

  /** Stages a change to one settings section. */
  update: protectedProcedure
    .input(z.object({ id: idSchema, change: specSectionSchema }))
    .mutation(({ ctx, input }) => {
      const { app } = ctx
      const svc = requireService(app, input.id)
      notStagedForDeletion(svc)
      const base = svc.draft ?? svc.spec
      if (!base) fail('The service has no settings yet')
      const next = validateSpec(app, { ...base, [input.change.section]: input.change.value } as ServiceSpec)
      stage(app, svc.id, svc.spec, next)
      app.bus.change({ kind: 'service', projectId: svc.projectId, serviceId: svc.id })
      return { ok: true }
    }),

  /**
   * Name, icon and icon colour are cosmetic and change immediately, without staging. Audited (`service.rename`, saying
   * what changed), as they change what every page shows; a save that changes nothing writes and audits nothing.
   */
  rename: protectedProcedure
    .input(
      z.object({
        id: idSchema,
        name: z.string().trim().min(1).max(64),
        icon: z.string().max(64).optional(),
        iconColor: iconColorSchema.optional(),
      }),
    )
    .mutation(({ ctx, input }) => {
      const { app } = ctx
      const svc = requireService(app, input.id)
      const icon = input.icon ?? svc.icon
      const iconColor = input.iconColor ?? svc.iconColor
      const changes = [
        ...(input.name !== svc.name
          ? [`name ${JSON.stringify(svc.name)} → ${JSON.stringify(input.name)}`]
          : []),
        ...(icon !== svc.icon ? [`icon ${svc.icon || 'none'} → ${icon || 'none'}`] : []),
        ...(iconColor !== svc.iconColor
          ? [`colour ${svc.iconColor || 'auto'} → ${iconColor || 'auto'}`]
          : []),
      ]
      if (changes.length === 0) return { ok: true }
      app.db.run(
        'UPDATE services SET name = :n, icon = :i, icon_color = :c, updated_at = :t WHERE id = :id',
        {
          n: input.name,
          i: icon,
          c: iconColor,
          t: Date.now(),
          id: svc.id,
        },
      )
      audit(app.db, {
        actor: ctx.user.username,
        action: 'service.rename',
        target: `${requireProject(app, svc.projectId).slug}/${svc.slug}`,
        detail: changes.join('; '),
        ip: ctx.ip,
      })
      app.bus.change({ kind: 'service', projectId: svc.projectId, serviceId: svc.id })
      return { ok: true }
    }),

  /**
   * Throws away a service's staged settings and staged deletion; a service never deployed has nothing else, and goes.
   * Audited, as staging and taking back a deletion are, and as the review's other discards are (all of a project's
   * staged changes, its staged shared variables): nothing brings back what was staged. A settings edit (`update`) is
   * not audited; the apply's entry lists what it deploys.
   */
  discard: protectedProcedure.input(z.object({ id: idSchema })).mutation(({ ctx, input }) => {
    const svc = requireService(ctx.app, input.id)
    notBeingDeleted(ctx.app, svc)
    if (svc.spec === null) ctx.app.db.run('DELETE FROM services WHERE id = :id', { id: svc.id })
    else ctx.app.db.run('UPDATE services SET draft = NULL, pending_delete = 0 WHERE id = :id', { id: svc.id })
    auditService(ctx, svc, svc.spec === null ? 'service.remove' : 'service.discard')
    ctx.app.bus.change({ kind: 'project', projectId: svc.projectId })
    return { removed: svc.spec === null }
  }),

  /** Stages a service's deletion, typed to confirm; one never deployed goes at once. */
  stageDelete: protectedProcedure
    .input(z.object({ id: idSchema, withVolumes: z.boolean().default(false), confirm: z.string() }))
    .mutation(({ ctx, input }) => {
      const svc = requireService(ctx.app, input.id)
      if (input.confirm !== svc.slug) fail(`Type ${svc.slug} to confirm`)
      notBeingDeleted(ctx.app, svc)
      if (svc.spec === null) {
        ctx.app.db.run('DELETE FROM services WHERE id = :id', { id: svc.id })
        auditService(ctx, svc, 'service.remove')
      } else {
        ctx.app.db.run('UPDATE services SET pending_delete = :v, updated_at = :t WHERE id = :id', {
          v: input.withVolumes ? 2 : 1,
          t: Date.now(),
          id: svc.id,
        })
        auditService(ctx, svc, 'service.stage_delete', input.withVolumes ? 'with its volumes' : undefined)
      }
      ctx.app.bus.change({ kind: 'project', projectId: svc.projectId })
      return { ok: true }
    }),

  /**
   * Takes back a staged deletion (Keep service), also while an apply that deletes the service has not come to it yet;
   * refused once its delete runs.
   */
  unstageDelete: protectedProcedure.input(z.object({ id: idSchema })).mutation(({ ctx, input }) => {
    const svc = requireService(ctx.app, input.id)
    notBeingDeleted(ctx.app, svc)
    ctx.app.db.run('UPDATE services SET pending_delete = 0 WHERE id = :id', { id: svc.id })
    auditService(ctx, svc, 'service.unstage_delete')
    ctx.app.bus.change({ kind: 'project', projectId: svc.projectId })
    return { ok: true }
  }),

  /**
   * The other services Start or Stop of this one acts on, in order (engine/dependencies.ts): the stopped services it
   * depends on, which start first, or the running services that depend on it, which stop first. The dialogs that ask
   * before a start or stop name them.
   */
  cascade: protectedProcedure
    .input(z.object({ id: idSchema, action: z.enum(['start', 'stop']) }))
    .query(({ ctx, input }) => {
      requireService(ctx.app, input.id)
      return cascadePlan(ctx.app, input.id, input.action).map((s) => ({
        id: s.id,
        slug: s.slug,
        name: s.name,
      }))
    }),

  /** Starts the service, after the stopped services it depends on. */
  start: protectedProcedure.input(z.object({ id: idSchema })).mutation(({ ctx, input }) =>
    guarded(async () => {
      await startWithDependencies(ctx.app, input.id, ctx.user.username)
      return { ok: true }
    }),
  ),

  /** Stops the service, after the running services that depend on it. */
  stop: protectedProcedure.input(z.object({ id: idSchema })).mutation(({ ctx, input }) =>
    guarded(async () => {
      await stopWithDependents(ctx.app, input.id, ctx.user.username)
      return { ok: true }
    }),
  ),

  restart: protectedProcedure.input(z.object({ id: idSchema })).mutation(({ ctx, input }) =>
    guarded(async () => {
      await ctx.app.engine.restart(input.id, ctx.user.username)
      return { ok: true }
    }),
  ),

  /** Same settings, fresh image pull (or the branch's newest commit). */
  redeploy: protectedProcedure.input(z.object({ id: idSchema })).mutation(({ ctx, input }) => {
    const svc = requireService(ctx.app, input.id)
    if (!svc.spec) fail('Apply the service first')
    notStagedForDeletion(svc)
    const id = ctx.app.engine.enqueue(svc.id, { trigger: 'redeploy', actor: ctx.user.username })
    return { deploymentId: id }
  }),

  /**
   * Compares the running container with its deployment now (the reconciler does every minute). `checked` is false
   * while the service is busy: a deploy or action in flight changes its container anyway.
   */
  checkDrift: protectedProcedure.input(z.object({ id: idSchema })).mutation(async ({ ctx, input }) => {
    const svc = requireService(ctx.app, input.id)
    const checked = await ctx.app.engine.drift.check(svc.id)
    const active = getService(ctx.app, svc.id)?.activeDeploymentId
    return { checked, drift: ctx.app.engine.drift.get(svc.id, active) }
  }),

  /** GitHub sources: build and deploy one commit, without pinning it in the settings. */
  deployCommit: protectedProcedure
    .input(z.object({ id: idSchema, sha: z.string().regex(/^[0-9a-f]{40}$/, 'Use the full commit SHA') }))
    .mutation(({ ctx, input }) => {
      const svc = requireService(ctx.app, input.id)
      if (!svc.spec) fail('Apply the service first')
      notStagedForDeletion(svc)
      if (svc.spec.source.type !== 'github') fail('Only services built from GitHub have commits')
      const id = ctx.app.engine.enqueue(svc.id, {
        trigger: 'commit',
        commit: input.sha,
        actor: ctx.user.username,
      })
      return { deploymentId: id }
    }),

  /**
   * Deploys an earlier deployment's exact snapshot and makes its settings current again. Refused with what an apply
   * of those settings would be refused for (a hostname or host port another service took since, a deleted network).
   */
  rollback: protectedProcedure
    .input(z.object({ deploymentId: idSchema }))
    .mutation(async ({ ctx, input }) => {
      const { app } = ctx
      const from = getDeployment(app, input.deploymentId) ?? notFound('Deployment')
      const svc = requireService(app, from.service_id)
      notStagedForDeletion(svc)
      if (svc.draft) fail('Discard or apply the staged changes of this service first')
      try {
        return { deploymentId: await rollbackTo(app, from, ctx.user.username) }
      } catch (err) {
        if (err instanceof ApplyError) fail(err.problems.join('\n'), 'PRECONDITION_FAILED')
        throw err
      }
    }),
})
