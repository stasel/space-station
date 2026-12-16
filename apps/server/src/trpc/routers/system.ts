import { statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { formatBytes } from '@space-station/shared'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import type { App } from '#/app.ts'
import { volumeSizes } from '#/core/volume-sizes.ts'
import { audit, listAudit } from '#/db/audit.ts'
import { BackupRunningError, listBackups, manualBackup, NIGHTLY_KEEP } from '#/db/migrate.ts'
import { dockerErrorMessage, isConflict } from '#/docker/client.ts'
import { hostResources } from '#/docker/host.ts'
import { instanceFilter, isOurs, LABEL } from '#/docker/labels.ts'
import {
  CleanupRunningError,
  cleanUpNow,
  cleanupPreview,
  DaemonCleanupOffError,
  findLeftovers,
  protectedImages,
  removeLeftoverContainer,
  removeLeftoverImage,
  single,
} from '#/engine/cleanup.ts'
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

  /**
   * What "Clean up now" (`cleanupRun`) would remove, with sizes: images Space station pulled that nothing has used for
   * a week, images deployed before it tracked its pulls that nothing uses or needs, its unused built images, stopped
   * helper containers and networks whose project or record is gone; and the two options that reach the whole Docker
   * host (its build cache, its untagged images), each with why it is unavailable when it is. Nothing is removed
   * (engine/cleanup.ts).
   */
  cleanupPreview: protectedProcedure.query(({ ctx }) => cleanupPreview(ctx.app)),

  /**
   * Removes what `cleanupPreview` lists, each checked again first, plus the options ticked: the build cache, and the
   * untagged images by the ids the preview showed. Refused (FORBIDDEN) before asking Docker anything when those
   * options are switched off for this Space station, and (CONFLICT) while another cleanup runs. Those two options and
   * the images Space station pulled itself are the only removals of objects without its labels (isOurs).
   */
  cleanupRun: protectedProcedure
    .input(
      z.object({
        buildCache: z.boolean().default(false),
        untagged: z.array(z.string().min(1).max(200)).max(5000).default([]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await cleanUpNow(ctx.app, input, { actor: ctx.user.username, ip: ctx.ip })
      } catch (err) {
        if (err instanceof CleanupRunningError)
          throw new TRPCError({ code: 'CONFLICT', message: err.message, cause: err })
        if (err instanceof DaemonCleanupOffError)
          throw new TRPCError({ code: 'FORBIDDEN', message: err.message, cause: err })
        throw err
      }
    }),

  /**
   * A dry run of `cleanup`: this install's leftover images and helper containers, without the images the cleanup
   * keeps for a rollback (protectedImages). Nothing is removed. The System page uses `cleanupPreview` now.
   */
  leftovers: protectedProcedure.query(async ({ ctx }) => {
    const found = await findLeftovers(ctx.app)
    const keep = protectedImages(ctx.app).ids
    return { ...found, images: found.images.filter((i) => !keep.has(i.id)) }
  }),

  /**
   * Removes leftovers the admin confirmed from the `leftovers` list. Each one is checked again first: only those that
   * are still leftovers now, and that no rollback may need (protectedImages), are removed. One cleanup at a time with
   * `cleanupRun` and the automatic pass (CONFLICT meanwhile). The System page uses `cleanupRun` now.
   */
  cleanup: protectedProcedure
    .input(
      z.object({
        images: z.array(z.string().min(1).max(200)).max(1000),
        containers: z.array(z.string().min(1).max(200)).max(1000),
      }),
    )
    .mutation(({ ctx, input }) =>
      single(ctx.app, () => removeLeftovers(ctx.app, input, ctx)).catch((err: unknown) => {
        if (err instanceof CleanupRunningError)
          throw new TRPCError({ code: 'CONFLICT', message: err.message, cause: err })
        throw err
      }),
    ),
})

/** The `system.cleanup` procedure's removals, run as the one cleanup of this server (single). */
async function removeLeftovers(
  app: App,
  input: { images: string[]; containers: string[] },
  ctx: { user: { username: string }; ip?: string },
) {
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
  // the previous version of a service, or a rollback's target, stays (as with cleanupRun)
  const keep = protectedImages(app).ids
  for (const img of now.images.filter((i) => wantImages.has(i.id) && !keep.has(i.id)))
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
  app.bus.change({ kind: 'cleanup' })
  return { images, containers, freed, kept, skipped }
}
