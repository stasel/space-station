import { statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { formatBytes } from '@space-station/shared'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import type { App } from '#/app.ts'
import { builtImageRepo } from '#/core/naming.ts'
import { volumeSizes } from '#/core/volume-sizes.ts'
import { audit, listAudit } from '#/db/audit.ts'
import { BackupRunningError, listBackups, manualBackup, NIGHTLY_KEEP } from '#/db/migrate.ts'
import { dockerErrorMessage, isConflict, isNotFound } from '#/docker/client.ts'
import { hostResources } from '#/docker/host.ts'
import { instanceFilter, isOurs, LABEL } from '#/docker/labels.ts'
import { removeStaleHelpers } from '#/docker/volume-backup.ts'
import { run } from '#/security/spawn.ts'
import { protectedProcedure, router } from '../init.ts'

type Tool = 'dockerCli' | 'compose' | 'buildx' | 'git'

const firstVersion = (re: RegExp) => (out: string) => re.exec(out)?.[1] ?? null

/** How each tool reports its version. None of them needs the Docker daemon. */
const TOOLS: Record<Tool, { cmd: string; args: string[]; version: (stdout: string) => string | null }> = {
  dockerCli: { cmd: 'docker', args: ['--version'], version: firstVersion(/Docker version ([^,\s]+)/) },
  compose: {
    cmd: 'docker',
    args: ['compose', 'version', '--short'],
    version: firstVersion(/^\s*v?(\d+\.\d+\S*)/),
  },
  buildx: { cmd: 'docker', args: ['buildx', 'version'], version: firstVersion(/\sv?(\d+\.\d+\S*)/) },
  git: { cmd: 'git', args: ['--version'], version: firstVersion(/git version (\S+)/) },
}

/** Versions found so far. A failed detection is not kept: the next look tries again. */
const toolVersions = new Map<Tool, Promise<string | null>>()

function toolVersion(app: App, tool: Tool): Promise<string | null> {
  const cached = toolVersions.get(tool)
  if (cached) return cached
  const t = TOOLS[tool]
  // the docker CLI talks to the same endpoint as the panel, as builds do
  const env: Record<string, string> =
    t.cmd === 'docker' && app.cfg.dockerHost ? { DOCKER_HOST: app.cfg.dockerHost } : {}
  const p = run(t.cmd, t.args, { capture: true, timeoutMs: 5000, env })
    .then((r) => t.version(r.stdout))
    .catch(() => null)
  toolVersions.set(tool, p)
  void p.then((v) => {
    if (v === null && toolVersions.get(tool) === p) toolVersions.delete(tool)
  })
  return p
}

async function detectToolVersions(app: App): Promise<Record<Tool, string | null>> {
  const [dockerCli, compose, buildx, git] = await Promise.all(
    (['dockerCli', 'compose', 'buildx', 'git'] as const).map((t) => toolVersion(app, t)),
  )
  return { dockerCli: dockerCli ?? null, compose: compose ?? null, buildx: buildx ?? null, git: git ?? null }
}

/** A stopped helper or a built image younger than this may still be in use (a download, a deploy that just built). */
const LEFTOVER_AGE_MS = 10 * 60_000

/** Repository prefix of the images the panel builds: `<prefix>/<project>-<service>`. */
const BUILT_REPO_PREFIX = builtImageRepo('p', 's').slice(0, -'p-s'.length)

export interface LeftoverImage {
  id: string
  tags: string[]
  size: number
  createdAt: number
  /** project/service it was built for, or null when that service is gone. */
  service: string | null
}

export interface LeftoverContainer {
  id: string
  name: string
  state: string
  createdAt: number
  /** The volume a download helper mounts, if it is one. */
  volume: string | null
}

/**
 * What the panel can clean up, among this install's own objects only (space-station.instance, re-checked with isOurs):
 * - images it built that no deployment uses (the active one, or one that still has its container) or is deploying;
 * - stopped helper containers (probes, volume download helpers) left behind.
 * Never volumes (the Volumes page deletes those, with their checks), never pulled images (they carry no panel
 * labels), and never Docker's own prune endpoints, which remove whatever is unused, the user's objects too.
 */
async function findLeftovers(
  app: App,
): Promise<{ images: LeftoverImage[]; containers: LeftoverContainer[] }> {
  const { docker } = app.docker.get()
  const cutoff = Date.now() - LEFTOVER_AGE_MS
  const inUse = new Set<string>()
  for (const d of app.db.all<{ image_ref: string | null; image_id: string | null }>(
    `SELECT image_ref, image_id FROM deployments
     WHERE container_id IS NOT NULL OR status IN ('queued', 'building', 'deploying')
        OR id IN (SELECT active_deployment_id FROM services WHERE active_deployment_id IS NOT NULL)`,
  )) {
    if (d.image_ref) inUse.add(d.image_ref)
    if (d.image_id) inUse.add(d.image_id)
  }
  const busy = deployingServices(app)
  const names = new Map(
    app.db
      .all<{ id: string; slug: string; project: string }>(
        'SELECT s.id, s.slug, p.slug AS project FROM services s JOIN projects p ON p.id = s.project_id',
      )
      .map((s) => [s.id, `${s.project}/${s.slug}`]),
  )
  const images: LeftoverImage[] = []
  for (const img of await docker.listImages({
    filters: { label: [...instanceFilter(app.instanceId).label, `${LABEL.role}=image`] },
  })) {
    if (!isOurs(img.Labels, app.instanceId) || img.Labels[LABEL.role] !== 'image') continue
    const tags = (img.RepoTags ?? []).filter((t) => t && t !== '<none>:<none>')
    const serviceId = img.Labels[LABEL.serviceId] ?? ''
    if (
      inUse.has(img.Id) ||
      tags.some((t) => inUse.has(t)) ||
      // a tag the panel did not put there: someone uses the image on purpose
      tags.some((t) => !t.startsWith(BUILT_REPO_PREFIX)) ||
      busy.has(serviceId) ||
      img.Created * 1000 > cutoff
    )
      continue
    images.push({
      id: img.Id,
      tags,
      size: Math.max(0, img.Size ?? 0),
      createdAt: img.Created * 1000,
      service: names.get(serviceId) ?? null,
    })
  }
  const containers: LeftoverContainer[] = []
  for (const c of await docker.listContainers({
    all: true,
    filters: { label: [...instanceFilter(app.instanceId).label, `${LABEL.role}=probe`] },
  })) {
    if (!isOurs(c.Labels, app.instanceId) || c.Labels[LABEL.role] !== 'probe') continue
    if (!['created', 'exited', 'dead'].includes(c.State) || c.Created * 1000 > cutoff) continue
    containers.push({
      id: c.Id,
      name: (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, ''),
      state: c.State,
      createdAt: c.Created * 1000,
      volume: c.Labels[LABEL.volume] ?? null,
    })
  }
  return {
    images: images.sort((a, b) => a.createdAt - b.createdAt),
    containers: containers.sort((a, b) => a.createdAt - b.createdAt),
  }
}

/** Services with a deployment queued or running: a build may be about to reuse (tag) one of their images. */
function deployingServices(app: App): Set<string> {
  return new Set(
    app.db
      .all<{ service_id: string }>(
        `SELECT DISTINCT service_id FROM deployments WHERE status IN ('queued', 'building', 'deploying')`,
      )
      .map((r) => r.service_id),
  )
}

/** Removes one leftover image by its tags (by id when it has none), without force; false when Docker kept it. */
async function removeLeftoverImage(app: App, img: LeftoverImage): Promise<boolean> {
  const { docker } = app.docker.get()
  const info = await docker
    .getImage(img.id)
    .inspect()
    .catch((err) => {
      if (isNotFound(err)) return null
      throw err
    })
  if (!info) return true
  const labels = info.Config?.Labels
  if (!isOurs(labels, app.instanceId) || labels?.[LABEL.role] !== 'image') return false
  if (deployingServices(app).has(labels[LABEL.serviceId] ?? '')) return false
  // Docker deletes the image with its last tag, and refuses while any container (stopped too) uses it
  for (const ref of img.tags.length ? img.tags : [img.id])
    await docker
      .getImage(ref)
      .remove()
      .catch((err) => {
        if (!isNotFound(err)) throw err
      })
  return !(await docker
    .getImage(img.id)
    .inspect()
    .then(() => true)
    .catch(() => false))
}

/** Removes one stopped helper container, after checking again that it is ours and stopped. */
async function removeLeftoverContainer(app: App, c: LeftoverContainer): Promise<boolean> {
  const { docker } = app.docker.get()
  if (c.volume !== null) {
    // a download helper: removeStaleHelpers knows which ones a download of this process is still reading
    await removeStaleHelpers(app, docker, { volume: c.volume, minAgeSeconds: LEFTOVER_AGE_MS / 1000 })
  } else {
    const info = await docker
      .getContainer(c.id)
      .inspect()
      .catch((err) => {
        if (isNotFound(err)) return null
        throw err
      })
    if (!info) return true
    if (!isOurs(info.Config.Labels, app.instanceId) || info.Config.Labels[LABEL.role] !== 'probe')
      return false
    if (info.State.Running || info.State.Restarting || info.State.Paused) return false
    await docker
      .getContainer(c.id)
      .remove({ v: false })
      .catch((err) => {
        if (!isNotFound(err)) throw err
      })
  }
  return !(await docker
    .getContainer(c.id)
    .inspect()
    .then(() => true)
    .catch(() => false))
}

export const systemRouter = router({
  info: protectedProcedure.query(async ({ ctx }) => {
    const { app } = ctx
    const tools = await detectToolVersions(app)
    const conn = app.docker.conn
    let docker = null
    if (conn) {
      // the CPUs and memory as the review and the resource sliders see them (kept for a while); the rest fresh
      const [info, host] = await Promise.all([conn.docker.info(), hostResources(app)])
      const store = (info.DriverStatus as [string, string][] | undefined)?.find(
        ([k]) => k === 'driver-type',
      )?.[1]
      docker = {
        endpoint: conn.endpoint,
        ...conn.daemon,
        pinnedApiVersion: conn.apiVersion,
        storageDriver: String(info.Driver ?? ''),
        imageStore: store?.includes('snapshotter') ? 'containerd' : 'classic',
        cgroupVersion: String(info.CgroupVersion ?? ''),
        operatingSystem: String(info.OperatingSystem ?? ''),
        cpus: host?.cpus ?? Number(info.NCPU ?? 0),
        memory: host?.memoryBytes ?? Number(info.MemTotal ?? 0),
        containers: Number(info.Containers ?? 0),
        containersRunning: Number(info.ContainersRunning ?? 0),
        images: Number(info.Images ?? 0),
        name: String(info.Name ?? ''),
      }
    }
    return {
      version: app.version,
      startedAt: app.startedAt,
      instanceId: app.instanceId,
      node: process.version,
      dataDir: app.cfg.dataDir,
      dockerError: conn ? null : app.docker.error,
      docker,
      tools,
    }
  }),

  /**
   * The Docker host's CPUs and memory, `{ cpus, memoryBytes }`, or null while Docker cannot be asked: the resource
   * sliders of a service stop at them (features/limit-field.tsx). The 'system' change Docker connecting sends
   * refreshes it.
   */
  host: protectedProcedure.query(({ ctx }) => hostResources(ctx.app)),

  /**
   * Disk used on the Docker host (`docker system df`), with the folders of Space station's volumes added to Docker's
   * volumes: Docker leaves out volumes with mount options, as volumes bound to a folder are, so it counts none of them
   * (core/volume-sizes.ts measures the folders). Every other volume Docker sizes still counts. `volumesComplete` is
   * false when a folder could not be measured whole, or Docker could not size one of its volumes: `volumes` is then at
   * least that much.
   */
  diskUsage: protectedProcedure.query(async ({ ctx }) => {
    const { app } = ctx
    const { docker } = app.docker.get()
    const [df, managedContainers, folders] = await Promise.all([
      docker.df() as Promise<{
        LayersSize?: number
        Images?: { Size: number; Labels?: Record<string, string> | null }[]
        Containers?: { SizeRw?: number }[]
        Volumes?: { Name: string; UsageData?: { Size: number }; Labels?: Record<string, string> | null }[]
        BuildCache?: { Size: number }[]
      }>,
      docker.listContainers({ all: true, filters: instanceFilter(app.instanceId) }),
      volumeSizes(app),
    ])
    // this install's volumes are bound to their folders, measured above: were Docker ever to size one, its folder
    // would count twice
    const dockerVolumes = (df.Volumes ?? []).filter(
      (v) => !(isOurs(v.Labels ?? undefined, app.instanceId) && v.Labels?.[LABEL.role] === 'volume'),
    )
    const sizes = Object.values(folders)
    const volumeFolders = sizes.reduce((a, f) => a + (f.bytes ?? 0), 0)
    return {
      layers: df.LayersSize ?? 0,
      images: df.Images?.length ?? 0,
      containersSize: (df.Containers ?? []).reduce((a, c) => a + (c.SizeRw ?? 0), 0),
      // Docker gives -1 for a volume it could not size: counted as nothing, and the sum is then a lower bound
      volumes: dockerVolumes.reduce((a, v) => a + Math.max(0, v.UsageData?.Size ?? 0), 0) + volumeFolders,
      volumeFolders,
      volumesComplete:
        sizes.every((f) => f.complete) && dockerVolumes.every((v) => (v.UsageData?.Size ?? 0) >= 0),
      buildCache: (df.BuildCache ?? []).reduce((a, b) => a + (b.Size ?? 0), 0),
      managedContainers: managedContainers.length,
    }
  }),

  audit: protectedProcedure
    .input(
      z.object({ limit: z.number().int().min(1).max(500).default(100), before: z.number().int().optional() }),
    )
    .query(({ ctx, input }) => listAudit(ctx.app.db, input.limit, input.before)),

  /**
   * The database copies: nightly ones and those made on demand (the newest few of each are kept), and the ones made
   * before each migration.
   */
  backups: protectedProcedure.query(({ ctx }) => {
    const { app } = ctx
    const dir = join(app.cfg.dataDir, 'backups')
    const files = listBackups(dir)
    // a start after a restore keeps the copy made earlier that day without making one: that copy counts too
    const newest = files.find((f) => f.kind !== 'pre-migrate')?.at ?? 0
    return {
      dir,
      keep: NIGHTLY_KEEP,
      lastBackupAt: Math.max(app.settings.get('lastBackupAt') ?? 0, newest) || null,
      lastBackupError: app.settings.get('lastBackupError'),
      files,
    }
  }),

  /**
   * A copy of the database now (Back up now), next to the daily ones: it counts as the last backup, or records why it
   * failed, as the daily copy does. Refused (CONFLICT) while another copy on demand is being made.
   */
  backupNow: protectedProcedure.mutation(async ({ ctx }) => {
    const { app } = ctx
    let file: string
    try {
      file = await manualBackup(app.db.raw, join(app.cfg.dataDir, 'backups'))
    } catch (err) {
      if (err instanceof BackupRunningError) throw new TRPCError({ code: 'CONFLICT', message: err.message })
      const reason = (err as Error).message || String(err)
      app.settings.set('lastBackupError', reason)
      audit(app.db, {
        actor: ctx.user.username,
        action: 'system.backup',
        target: 'database',
        detail: `failed: ${reason}`,
        ip: ctx.ip,
      })
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: `The backup failed: ${reason}`,
        cause: err,
      })
    }
    app.settings.set('lastBackupAt', Date.now())
    app.settings.set('lastBackupError', null)
    const name = basename(file)
    const size = statSync(file).size
    audit(app.db, {
      actor: ctx.user.username,
      action: 'system.backup',
      target: 'database',
      detail: `${name} (${formatBytes(size)})`,
      ip: ctx.ip,
    })
    app.log.info({ file }, 'database backed up on demand')
    return { name, size }
  }),

  /** A dry run of `cleanup`: this install's leftover images and helper containers. Nothing is removed. */
  leftovers: protectedProcedure.query(async ({ ctx }) => findLeftovers(ctx.app)),

  /**
   * Removes leftovers the admin confirmed from the `leftovers` list. Each one is checked again first: only those that
   * are still leftovers now are removed.
   */
  cleanup: protectedProcedure
    .input(
      z.object({
        images: z.array(z.string().min(1).max(200)).max(1000),
        containers: z.array(z.string().min(1).max(200)).max(1000),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { app } = ctx
      const now = await findLeftovers(app)
      const wantImages = new Set(input.images)
      const wantContainers = new Set(input.containers)
      const removed: string[] = []
      const kept: string[] = []
      let images = 0
      let containers = 0
      let freed = 0
      const attempt = async (label: string, fn: () => Promise<boolean>) => {
        try {
          if (await fn()) {
            removed.push(label)
            return true
          }
          kept.push(`${label}: still in use`)
        } catch (err) {
          kept.push(`${label}: ${isConflict(err) ? 'still in use' : dockerErrorMessage(err)}`)
        }
        return false
      }
      for (const c of now.containers.filter((c) => wantContainers.has(c.id)))
        if (await attempt(c.name, () => removeLeftoverContainer(app, c))) containers++
      for (const img of now.images.filter((i) => wantImages.has(i.id)))
        if (await attempt(img.tags[0] ?? img.id.slice(7, 19), () => removeLeftoverImage(app, img))) {
          images++
          freed += img.size
        }
      // asked for but no longer leftovers (used meanwhile, or gone): left alone
      const skipped = wantImages.size + wantContainers.size - removed.length - kept.length
      if (removed.length || kept.length)
        audit(app.db, {
          actor: ctx.user.username,
          action: 'system.cleanup',
          detail: [
            `${images} image${images === 1 ? '' : 's'} (${formatBytes(freed)}), ${containers} container${containers === 1 ? '' : 's'}`,
            removed.slice(0, 20).join(', '),
            kept.length ? `kept ${kept.slice(0, 10).join('; ')}` : '',
          ]
            .filter(Boolean)
            .join(' · '),
          ip: ctx.ip,
        })
      return { images, containers, freed, kept, skipped }
    }),
})
