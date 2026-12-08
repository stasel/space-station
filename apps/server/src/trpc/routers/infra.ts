import { idSchema, normalizeImageRef, type ServiceSpec, slugSchema } from '@space-station/shared'
import { z } from 'zod'
import type { App } from '#/app.ts'
import { liveDeployment } from '#/core/domains.ts'
import { sharedNamesNetwork, sharedNetwork, volumeName } from '#/core/naming.ts'
import { getProject, listAllServices, type Service } from '#/core/records.ts'
import { audit } from '#/db/audit.ts'
import { dockerErrorMessage, isNotFound } from '#/docker/client.ts'
import { HubError, listHubTags } from '#/docker/hub.ts'
import { instanceFilter, isOurs, LABEL } from '#/docker/labels.ts'
import {
  BackupRefusedError,
  backupFilename,
  prepareVolumeBackup,
  removeStaleHelpers,
} from '#/docker/volume-backup.ts'
import { DeployError } from '#/engine/engine.ts'
import { ensureImage, inspectImage } from '#/engine/images.ts'
import { containersUsing } from '#/engine/infra.ts'
import { createBackupToken } from '#/http/backup-download.ts'
import { newId } from '#/ids.ts'
import { fail, protectedProcedure, router } from '../init.ts'

/**
 * Which services use each shared network / volume: in their applied or staged settings, or in their current
 * deployment (after a failed deploy of settings without it, its container still uses it). Strict before a removal: a
 * service whose settings cannot be read may use it, so that fails instead.
 */
function usage(app: App, strict = false) {
  const nets = new Map<string, string[]>()
  const vols = new Map<string, string[]>()
  let services: Service[]
  try {
    services = listAllServices(app, { strict })
  } catch (err) {
    fail((err as Error).message)
  }
  const add = (map: Map<string, string[]>, key: string, label: string) =>
    map.set(key, [...new Set([...(map.get(key) ?? []), label])])
  for (const s of services) {
    const project = getProject(app, s.projectId)
    if (!project) continue
    const label = `${project.slug}/${s.slug}`
    let live: ServiceSpec | null = null
    try {
      live = liveDeployment(app, s)?.spec ?? null
    } catch {
      if (strict)
        fail(`The current deployment of ${label} cannot be read, so Space station cannot tell what it uses`)
    }
    const listed = { nets: new Set<string>(), vols: new Set<string>() }
    for (const spec of [s.spec, s.draft, live]) {
      if (!spec) continue
      const who = spec === live ? `${label} (current deployment)` : label
      for (const n of spec.networking.shared) {
        if (spec === live && listed.nets.has(n)) continue
        listed.nets.add(n)
        add(nets, n, who)
      }
      for (const m of spec.mounts) {
        if (m.type !== 'volume') continue
        const name = volumeName(project.slug, m.volume)
        if (spec === live && listed.vols.has(name)) continue
        listed.vols.add(name)
        add(vols, name, who)
      }
    }
  }
  return { nets, vols }
}

export const networksRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => {
    const { app } = ctx
    const rows = app.db.all<{ id: string; slug: string; description: string; created_at: number }>(
      'SELECT * FROM networks ORDER BY slug',
    )
    const { nets } = usage(app)
    const existing = new Set<string>()
    const conn = app.docker.conn
    if (conn)
      for (const n of await conn.docker.listNetworks({ filters: instanceFilter(app.instanceId) }))
        existing.add(n.Name)
    return rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      dockerName: sharedNetwork(r.slug),
      description: r.description,
      createdAt: r.created_at,
      services: nets.get(r.slug) ?? [],
      created: existing.has(sharedNetwork(r.slug)),
    }))
  }),

  create: protectedProcedure
    .input(z.object({ slug: slugSchema, description: z.string().max(300).default('') }))
    .mutation(({ ctx, input }) => {
      if (ctx.app.db.get('SELECT 1 FROM networks WHERE slug = :s', { s: input.slug }))
        fail(`Network ${input.slug} already exists`)
      ctx.app.db.run('INSERT INTO networks (id, slug, description, created_at) VALUES (:id, :s, :d, :t)', {
        id: newId(),
        s: input.slug,
        d: input.description,
        t: Date.now(),
      })
      audit(ctx.app.db, {
        actor: ctx.user.username,
        action: 'network.create',
        target: input.slug,
        ip: ctx.ip,
      })
      ctx.app.bus.change({ kind: 'networks' })
      return { ok: true }
    }),

  delete: protectedProcedure.input(z.object({ id: idSchema })).mutation(async ({ ctx, input }) => {
    const { app } = ctx
    const row = app.db.get<{ slug: string }>('SELECT slug FROM networks WHERE id = :id', { id: input.id })
    if (!row) fail('Network not found')
    const users = usage(app, true).nets.get(row.slug) ?? []
    if (users.length) fail(`Detach it first from: ${users.join(', ')}`)
    const conn = app.docker.conn
    if (conn) {
      // the network and the one that carries its private DNS names (see sharedNamesNetwork), when they are ours
      const ours: string[] = []
      for (const name of [sharedNetwork(row.slug), sharedNamesNetwork(row.slug)]) {
        try {
          const info = (await conn.docker.getNetwork(name).inspect()) as { Labels?: Record<string, string> }
          if (isOurs(info.Labels, app.instanceId)) ours.push(name)
        } catch (err) {
          if (!isNotFound(err)) fail(dockerErrorMessage(err))
        }
      }
      // Docker removes a network stopped containers are on, and they cannot start again: refused while the current
      // container of a service is on it, stopped or not. Containers of earlier deployments never start again.
      const blocking = new Set<string>()
      for (const name of ours) {
        try {
          for (const b of (await containersUsing(app, conn.docker, { network: name })).blocking)
            blocking.add(b)
        } catch (err) {
          fail(dockerErrorMessage(err))
        }
      }
      if (blocking.size) fail(`Still in use by ${[...blocking].join('; ')}`)
      for (const name of ours) {
        try {
          await conn.docker.getNetwork(name).remove()
        } catch (err) {
          if (!isNotFound(err)) fail(dockerErrorMessage(err))
        }
      }
    }
    app.db.run('DELETE FROM networks WHERE id = :id', { id: input.id })
    audit(app.db, { actor: ctx.user.username, action: 'network.delete', target: row.slug, ip: ctx.ip })
    app.bus.change({ kind: 'networks' })
    return { ok: true }
  }),
})

export const volumesRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => {
    const { app } = ctx
    const { docker } = app.docker.get()
    const { vols } = usage(app)
    const res = await docker.listVolumes({ filters: instanceFilter(app.instanceId) })
    const out = (res.Volumes ?? [])
      .filter((v) => v.Labels?.[LABEL.role] !== 'caddy')
      .map((v) => ({
        name: v.Name,
        project: v.Labels?.[LABEL.project] ?? '',
        volume: v.Labels?.[LABEL.volume] ?? '',
        createdAt: Date.parse((v as { CreatedAt?: string }).CreatedAt ?? '') || null,
        exists: true,
        services: vols.get(v.Name) ?? [],
      }))
    // volumes referenced by staged services that will be created on apply
    for (const [name, services] of vols)
      if (!out.some((v) => v.name === name))
        out.push({
          name,
          project: name.split('_')[0] ?? '',
          volume: name.split('_')[1] ?? '',
          createdAt: null,
          exists: false,
          services,
        })
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }),

  /** Sizes need `docker system df`, which can take a while on big hosts, so they load separately. */
  sizes: protectedProcedure.query(async ({ ctx }) => {
    const { docker } = ctx.app.docker.get()
    const df = (await docker.df()) as {
      Volumes?: { Name: string; UsageData?: { Size: number; RefCount: number } }[]
    }
    return Object.fromEntries(
      (df.Volumes ?? []).map((v) => [
        v.Name,
        { size: v.UsageData?.Size ?? -1, refs: v.UsageData?.RefCount ?? 0 },
      ]),
    )
  }),

  delete: protectedProcedure
    .input(z.object({ name: z.string(), confirm: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { app } = ctx
      if (input.confirm !== input.name) fail(`Type ${input.name} to confirm`)
      const users = usage(app, true).vols.get(input.name) ?? []
      if (users.length) fail(`Detach it first from: ${users.join(', ')}`)
      const { docker } = app.docker.get()
      const vol = docker.getVolume(input.name)
      const info = (await vol.inspect()) as { Labels?: Record<string, string> | null }
      if (!isOurs(info.Labels ?? undefined, app.instanceId))
        fail('This volume was not created by Space station')
      let released = 0
      try {
        // a download helper left behind by a restart would still pin the volume
        await removeStaleHelpers(app, docker, { minAgeSeconds: 0, volume: input.name })
        // and so would the stopped containers of earlier deployments that mounted it (retention keeps a few)
        released = await app.engine.releaseVolume(input.name)
        await vol.remove()
      } catch (err) {
        fail(err instanceof DeployError ? err.message : dockerErrorMessage(err))
      }
      audit(app.db, {
        actor: ctx.user.username,
        action: 'volume.delete',
        target: input.name,
        detail: released
          ? `removed ${released} stopped container(s) of earlier deployments that mounted it`
          : '',
        ip: ctx.ip,
      })
      app.bus.change({ kind: 'volumes' })
      return { ok: true }
    }),

  /**
   * A link to download the volume as .tar.gz: single-use, valid for 60 s, and only with this user's session. The
   * browser fetches it with a plain GET (http/backup-download.ts), so the archive never passes through the page.
   */
  prepareBackup: protectedProcedure
    .input(z.object({ name: z.string().min(1).max(255) }))
    .mutation(async ({ ctx, input }) => {
      const { app } = ctx
      try {
        await prepareVolumeBackup(app, input.name)
      } catch (err) {
        if (err instanceof BackupRefusedError)
          fail(err.message, err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')
        throw err
      }
      const filename = backupFilename(input.name)
      const token = createBackupToken(app, { userId: ctx.user.userId, volume: input.name, filename })
      audit(app.db, {
        actor: ctx.user.username,
        action: 'volume.backup',
        target: input.name,
        detail: filename,
        ip: ctx.ip,
      })
      return { url: `/api/volumes/backup/${token}`, filename }
    }),
})

export const imagesRouter = router({
  /** Pulls the image if needed and reports its exposed ports, volumes and health check, to pre-fill a new service. */
  inspect: protectedProcedure
    .input(z.object({ ref: z.string().min(1).max(512) }))
    .mutation(async ({ ctx, input }) => {
      const { docker } = ctx.app.docker.get()
      const ref = normalizeImageRef(input.ref)
      try {
        const info = (await inspectImage(docker, ref)) ?? (await ensureImage(docker, ref))
        return {
          ref,
          id: info.id,
          exposedPorts: info.exposedPorts,
          volumes: info.volumes,
          hasHealthcheck: info.hasHealthcheck,
          user: info.user,
        }
      } catch (err) {
        fail(`Cannot pull ${ref}: ${dockerErrorMessage(err)}`)
      }
    }),

  search: protectedProcedure
    .input(z.object({ term: z.string().trim().min(2).max(100) }))
    .query(async ({ ctx, input }) => {
      const { docker } = ctx.app.docker.get()
      try {
        const results = (await docker.searchImages({ term: input.term, limit: 12 })) as {
          name: string
          description: string
          star_count: number
          is_official: boolean
        }[]
        return results.map((r) => ({
          name: r.name,
          description: r.description,
          stars: r.star_count,
          official: r.is_official,
        }))
      } catch {
        return []
      }
    }),

  /**
   * The newest tags of a Docker Hub image, for the tag picker. Images of other registries, an unreachable Docker
   * Hub and unknown repositories fail with a message; the picker then takes a typed tag.
   */
  tags: protectedProcedure
    .input(z.object({ image: z.string().trim().min(1).max(255) }))
    .query(async ({ input, signal }) => {
      try {
        return { tags: await listHubTags(input.image, { signal }) }
      } catch (err) {
        if (err instanceof HubError) fail(err.message)
        throw err
      }
    }),
})
