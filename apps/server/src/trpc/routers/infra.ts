import {
  idSchema,
  imageRefSchema,
  type NetworkSettings,
  networkSettingsSchema,
  normalizeImageRef,
  SLUG_RE,
  SUBNET_MAX_PREFIX,
  SUBNET_MIN_PREFIX,
  slugSchema,
} from '@space-station/shared'
import { TRPCError } from '@trpc/server'
import type Docker from 'dockerode'
import { z } from 'zod'
import { type App, DockerUnavailableError } from '#/app.ts'
import { channel } from '#/bus.ts'
import { sharedNamesNetwork, sharedNetwork } from '#/core/naming.ts'
import { type ResourceUse, type Usage, UsageUnknownError, usage, volumeUsers } from '#/core/usage.ts'
import { listVolumes } from '#/core/volume-list.ts'
import { volumeSizes } from '#/core/volume-sizes.ts'
import { checkedStorage, hostDataDir, StorageError, volumeFolders } from '#/core/volume-storage.ts'
import { audit } from '#/db/audit.ts'
import { dockerErrorMessage, isNotFound } from '#/docker/client.ts'
import { HUB_SEARCH_LIMIT, HubError, listHubTags, searchHub } from '#/docker/hub.ts'
import { isOurs } from '#/docker/labels.ts'
import { BackupRefusedError, backupFilename, prepareVolumeBackup } from '#/docker/volume-backup.ts'
import { DeployError } from '#/engine/engine.ts'
import { beginImageWork, markImageUsed, trackPulledImage } from '#/engine/image-tracking.ts'
import { type ImageInfo, type PullLayer, pullOrLocal } from '#/engine/images.ts'
import { containersUsing, VolumeRefusedError } from '#/engine/infra.ts'
import { withNetworkLocks } from '#/engine/locks.ts'
import {
  forgetNetworkRecreate,
  RecreateError,
  recreateNetwork,
  recreatePreview,
} from '#/engine/network-recreate.ts'
import {
  bareReport,
  checkNetworkProblems,
  createSharedNetwork,
  listDockerNetworks,
  NetworkSettingsError,
  type NetworkTarget,
  parseNetworkSettings,
  reportContext,
  reportFor,
  SAVES,
  saveNetworkSettings,
  suggestBlock,
} from '#/engine/networks.ts'
import { createBackupToken } from '#/http/backup-download.ts'
import { fail, protectedProcedure, router } from '../init.ts'

/**
 * A service that uses a network or a volume as the pages and messages name it: `project/service`, with what sets its
 * use apart: `(current deployment)` when only its current deployment still uses it, `(host folder)` when it mounts a
 * volume's folder as a host folder.
 */
function useName(u: ResourceUse): string {
  const marks = [
    u.hostFolder ? 'host folder' : '',
    u.via === 'deployment' ? 'current deployment' : '',
  ].filter(Boolean)
  return marks.length ? `${u.label} (${marks.join(', ')})` : u.label
}

/** usage(), with a service whose settings or current deployment cannot be read (strict) refused in its words. */
function readUsage(app: App, strict: boolean): Usage {
  try {
    return usage(app, { strict })
  } catch (err) {
    if (err instanceof UsageUnknownError) fail(err.message)
    throw err
  }
}

/**
 * The services that use each shared network (core/usage.ts), as the pages and messages name them (useName). Strict
 * before a removal: a service whose settings or current deployment cannot be read may use it, so that fails.
 */
function usedBy(app: App, strict = false): { nets: Map<string, string[]> } {
  const found = readUsage(app, strict)
  return { nets: new Map([...found.networks].map(([key, uses]) => [key, uses.map(useName)])) }
}

/** Runs a network settings change, turning a refusal into the API's error with its message and code. */
async function settingsCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof NetworkSettingsError) fail(err.message, err.code)
    throw err
  }
}

/** Runs a network recreate or its preview, turning a refusal into the API's error with its message and code. */
async function recreateCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof RecreateError) fail(err.message, err.code)
    throw err
  }
}

/** The network a recreate is about: a project's own (`id` of the project) or a shared one (`id` of the network). */
function networkTarget(app: App, input: { kind: 'project' | 'shared'; id: string }): NetworkTarget {
  const row =
    input.kind === 'project'
      ? app.db.get<{ slug: string }>('SELECT slug FROM projects WHERE id = :id', { id: input.id })
      : app.db.get<{ slug: string }>('SELECT slug FROM networks WHERE id = :id', { id: input.id })
  if (!row) fail(input.kind === 'project' ? 'Project not found' : 'Network not found', 'NOT_FOUND')
  return { kind: input.kind, id: input.id, slug: row.slug }
}

/** What networks.check and networks.suggest take: the network being edited, or a shared one not created yet. */
const formTarget = {
  kind: z.enum(['project', 'shared']),
  id: idSchema.optional(),
  slug: z.string().max(64).optional(),
}

/**
 * The network a form edits (formTarget): with `id`, an existing one, by its slug now; else a shared network not
 * created yet, by the slug typed so far when it is one.
 */
function formNetwork(
  app: App,
  input: { kind: 'project' | 'shared'; id?: string; slug?: string },
): { kind: 'project' | 'shared'; id?: string; slug?: string } {
  if (input.id) return networkTarget(app, { kind: input.kind, id: input.id })
  return { kind: input.kind, slug: input.slug && SLUG_RE.test(input.slug) ? input.slug : undefined }
}

export const networksRouter = router({
  /**
   * The shared networks, each with the services that use it (as names, `services`, for the delete check's words),
   * whether its Docker network exists (`created`), and its settings report (engine/networks.ts reportFor): the
   * settings and their halves, whether Docker's networks match them (`state`), the members with their addresses, and
   * the containers on it that are no member's (`others`). What is wrong with settings is networks.check's: the form
   * asks it as the user types.
   */
  list: protectedProcedure.query(async ({ ctx }) => {
    const { app } = ctx
    const rows = app.db.all<{
      id: string
      slug: string
      description: string
      settings: string
      created_at: number
    }>('SELECT * FROM networks ORDER BY slug')
    const { nets } = usedBy(app)
    const targets: NetworkTarget[] = rows.map((r) => ({ kind: 'shared', id: r.id, slug: r.slug }))
    const context = await reportContext(app, targets)
    return rows.map((r, i) => {
      const target = targets[i] as NetworkTarget
      let settings: NetworkSettings = {}
      let unreadable: string | null = null
      try {
        settings = parseNetworkSettings(r.settings, 'shared', `the shared network ${r.slug}`)
      } catch (err) {
        unreadable = err instanceof Error ? err.message : String(err)
      }
      const report = reportFor(app, target, settings, context)
      return {
        id: r.id,
        slug: r.slug,
        dockerName: sharedNetwork(r.slug),
        description: r.description,
        createdAt: r.created_at,
        services: nets.get(r.slug) ?? [],
        created: !!report.state.docker.network?.ours,
        unreadable,
        ...report,
      }
    })
  }),

  /**
   * Every project's own network (`p-<project>` and its names twin), by project name, with its settings report as
   * projects.network gives it for one, all from one list of Docker's networks and one of their containers
   * (reportContext). A project whose settings cannot be read, or whose report cannot be made, still has its row:
   * `unreadable` says why, with Docker's side compared with no settings and no members (bareReport); null otherwise.
   */
  projects: protectedProcedure.query(async ({ ctx }) => {
    const { app } = ctx
    const rows = app.db.all<{ id: string; slug: string; name: string; network: string }>(
      'SELECT id, slug, name, network FROM projects ORDER BY name COLLATE NOCASE',
    )
    const targets: NetworkTarget[] = rows.map((r) => ({ kind: 'project', id: r.id, slug: r.slug }))
    const context = await reportContext(app, targets)
    const message = (err: unknown) => (err instanceof Error ? err.message : String(err))
    return rows.map((r, i) => {
      const target = targets[i] as NetworkTarget
      const row = { id: r.id, slug: r.slug, name: r.name }
      try {
        const settings = parseNetworkSettings(r.network, 'project', `the project ${r.slug}`)
        return { ...row, unreadable: null as string | null, ...reportFor(app, target, settings, context) }
      } catch (err) {
        return { ...row, unreadable: message(err) as string | null, ...bareReport(app, target, context) }
      }
    })
  }),

  /**
   * A shared network's record, with address settings when given (checked as networks.update checks them). Its Docker
   * networks come with the first deploy of a service that uses it.
   */
  create: protectedProcedure
    .input(
      z.object({
        slug: slugSchema,
        description: z.string().max(300).default(''),
        settings: networkSettingsSchema.default({}),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const result = await settingsCall(() =>
        createSharedNetwork(ctx.app, input, { actor: ctx.user.username, ip: ctx.ip }),
      )
      return { ok: true, ...result }
    }),

  /**
   * Changes a shared network's description and, when given, its address settings (engine/networks.ts
   * saveNetworkSettings: checked, saved under the locks of the projects that use it). Saved settings take effect when
   * Docker creates the networks; while they exist, the answer's `outcome` is `pending` and Docker keeps their
   * addresses. Nothing is recreated.
   */
  update: protectedProcedure
    .input(
      z.object({
        id: idSchema,
        description: z.string().max(300).optional(),
        settings: networkSettingsSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { app } = ctx
      const row = app.db.get<{ slug: string; description: string }>(
        'SELECT slug, description FROM networks WHERE id = :id',
        { id: input.id },
      )
      if (!row) fail('Network not found', 'NOT_FOUND')
      // the settings first: a refused change leaves the description as it was too
      const saved = input.settings
        ? await settingsCall(() =>
            saveNetworkSettings(app, { kind: 'shared', id: input.id, slug: row.slug }, input.settings ?? {}, {
              actor: ctx.user.username,
              ip: ctx.ip,
            }),
          )
        : null
      if (input.description !== undefined && input.description !== row.description) {
        app.db.run('UPDATE networks SET description = :d WHERE id = :id', {
          d: input.description,
          id: input.id,
        })
        audit(app.db, {
          actor: ctx.user.username,
          action: 'network.update',
          target: row.slug,
          detail: 'description',
          ip: ctx.ip,
        })
        app.bus.change({ kind: 'networks' })
      }
      return { ok: true, saved }
    }),

  /**
   * What is wrong with network settings being typed, before they are saved (engine/networks.ts
   * checkNetworkProblems): their own rules, overlaps with Docker's networks and other networks' settings, the server's
   * LAN IP. `id` names the network being edited (a project's for `project`, a shared network's for `shared`), whose
   * own settings and Docker networks are no overlap; `slug` a shared network not created yet.
   */
  check: protectedProcedure
    .input(z.object({ ...formTarget, settings: networkSettingsSchema }))
    .query(async ({ ctx, input }) => {
      const { app } = ctx
      const target = formNetwork(app, input)
      const docker = input.settings.subnet?.trim() ? await listDockerNetworks(app) : { networks: [] }
      return checkNetworkProblems(app, target, input.settings, docker)
    }),

  /**
   * A free block for the network a form edits (engine/networks.ts suggestBlock): the first of `prefix` from 10.20.0.0
   * up that is clear of Docker's address pools, the /16 around the server's LAN IP and everything networks.check
   * would say about it. `kind`, `id` and `slug` as networks.check takes them. A mutation: each press asks Docker
   * again. Refused, with the reason as the message, when Docker cannot be asked or no block of that size is free.
   */
  suggest: protectedProcedure
    .input(
      z.object({
        ...formTarget,
        prefix: z.number().int().min(SUBNET_MIN_PREFIX).max(SUBNET_MAX_PREFIX).default(24),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const target = formNetwork(ctx.app, input)
      return { subnet: await settingsCall(() => suggestBlock(ctx.app, target, input.prefix)) }
    }),

  /**
   * What recreating a network pair with its stored settings would do (engine/network-recreate.ts recreatePreview),
   * for the confirm dialog: the containers it takes off the networks and puts back, with their addresses now, and why
   * it would be refused now (a container Space station did not create, a busy service, a paused or restarting
   * container, problems with the settings, nothing to recreate). `kind` and `id` name a project's network or a shared
   * one, as in networks.check.
   */
  recreatePreview: protectedProcedure
    .input(z.object({ kind: z.enum(['project', 'shared']), id: idSchema }))
    .query(async ({ ctx, input }) =>
      recreateCall(() => recreatePreview(ctx.app, networkTarget(ctx.app, input))),
    ),

  /**
   * Recreates a network and its private names network with the stored settings and reconnects their containers in
   * place, nothing restarted (engine/network-recreate.ts recreateNetwork): the confirmed action for a network whose
   * state reads "differs from Docker". Refused with the reasons the preview gives; when Docker refuses the new
   * networks, they are put back as they were and the error says why. Audited as `network.recreate`.
   */
  recreate: protectedProcedure
    .input(z.object({ kind: z.enum(['project', 'shared']), id: idSchema }))
    .mutation(async ({ ctx, input }) => {
      const result = await recreateCall(() =>
        recreateNetwork(ctx.app, networkTarget(ctx.app, input), { actor: ctx.user.username, ip: ctx.ip }),
      )
      return { ok: true, ...result }
    }),

  /**
   * Deletes a shared network that no service uses, with its Docker networks when they are this install's. Under the
   * network locks of both and the settings key, as a save and a recreate take them: a recreate running waits until the
   * delete is done (and then finds the network gone), or the delete waits until the recreate is.
   */
  delete: protectedProcedure.input(z.object({ id: idSchema })).mutation(async ({ ctx, input }) => {
    const { app } = ctx
    const found = app.db.get<{ slug: string }>('SELECT slug FROM networks WHERE id = :id', { id: input.id })
    if (!found) fail('Network not found')
    const { slug } = found
    await withNetworkLocks([sharedNetwork(slug), sharedNamesNetwork(slug), SAVES], async () => {
      if (!app.db.get('SELECT 1 AS x FROM networks WHERE id = :id', { id: input.id }))
        fail('Network not found')
      const users = usedBy(app, true).nets.get(slug) ?? []
      if (users.length) fail(`Detach it first from: ${users.join(', ')}`)
      const conn = app.docker.conn
      if (conn) {
        // the network and the one that carries its private DNS names (see sharedNamesNetwork), when they are ours
        const ours: string[] = []
        for (const name of [sharedNetwork(slug), sharedNamesNetwork(slug)]) {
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
      // a recreate of it that did not finish must not create its networks again at the next start
      forgetNetworkRecreate(app, sharedNetwork(slug))
    })
    audit(app.db, { actor: ctx.user.username, action: 'network.delete', target: slug, ip: ctx.ip })
    app.bus.change({ kind: 'networks' })
    return { ok: true }
  }),
})

export const volumesRouter = router({
  /**
   * The server's volumes, by the name mounts use (core/volume-list.ts): each with its state (ready, pending,
   * folder-only, missing-folder, elsewhere, taken) and what to fix, its folder and whether it is there, its Docker
   * volume's name, and the services that use it, with their project and service slugs for links, and whether each is
   * applied, staged or leaving.
   */
  list: protectedProcedure.query(({ ctx }) => {
    // with Docker gone, say so instead of its bare connection error (PRECONDITION_FAILED)
    ctx.app.docker.requireReachable()
    return listVolumes(ctx.app)
  }),

  /**
   * How much disk each volume's folder takes, by volume name (core/volume-sizes.ts): measured in this process within
   * 10 s and kept for a minute. A size that is not `complete` is a lower bound, and says why; a volume without a folder
   * has none. Loaded apart from the list, which it never holds up.
   */
  sizes: protectedProcedure.query(({ ctx }) => volumeSizes(ctx.app)),

  /**
   * Where volumes are stored, for the page's "Stored in" line and its banner: the volumes folder as Docker sees it and
   * as Space station does, how the data folder's path for Docker was found, and the storage check's answer (null, or
   * what is wrong and what to fix). A passed check is kept for the process, so no helper container starts per page
   * load once it passed; a failed one is checked again on each call.
   */
  storage: protectedProcedure.query(async ({ ctx }) => {
    const { app } = ctx
    // a check without Docker would blame the folder: say Docker is unavailable instead (PRECONDITION_FAILED)
    app.docker.requireReachable()
    const [check, host] = await Promise.all([checkedStorage(app), hostDataDir(app).catch(() => null)])
    return {
      folder: check.hostRoot,
      ownFolder: check.root,
      from: host?.from ?? null,
      error: check.error,
    }
  }),

  /**
   * Deletes a volume: its Docker volume and its folder (Engine.removeVolume), or its folder alone when it has no
   * Docker volume, by the volume's name, as mounts and the Volumes page name it; `confirm` is that name typed again.
   * Refused while a service of any project uses it, or may (its settings cannot be read), the volume or its folder (or
   * a folder in it) as a host folder (volumeUsers, the users the Volumes page lists), while any container mounts its
   * folder as a host folder, while a download of it runs, and when a Docker volume of that name is not this install's.
   * When the Docker volume is gone but its folder could not be removed, the delete is still recorded and `folderError`
   * says why; a file in the folder's place is never removed, and `folderNote` says it was left.
   */
  delete: protectedProcedure
    .input(z.object({ volume: slugSchema, confirm: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { app } = ctx
      const { volume } = input
      if (input.confirm !== volume) fail(`Type ${volume} to confirm`)
      // where Docker sees its folder, for the services with a host folder mount of it: unknown, the delete is refused
      // anyway (Engine.removeVolume cannot tell which containers mount it)
      const host = await hostDataDir(app).catch(() => null)
      const folders = host ? volumeFolders(app, host, volume) : []
      /** Why it stays: the services that use it, asked before anything is removed and once more right before. */
      const users = () => {
        const using = volumeUsers(readUsage(app, true), volume, folders).map(useName)
        return using.length ? `Detach it first from: ${using.join(', ')}` : null
      }
      const inUse = users()
      if (inUse) fail(inUse)
      let result: Awaited<ReturnType<typeof app.engine.removeVolume>>
      try {
        result = await app.engine.removeVolume(volume, { keep: users })
      } catch (err) {
        if (err instanceof TRPCError) throw err
        if (err instanceof DeployError || err instanceof VolumeRefusedError || err instanceof StorageError)
          fail(err.message)
        fail(dockerErrorMessage(err))
      }
      if (!result.removed) fail(`Volume ${volume} not found`, 'NOT_FOUND')
      audit(app.db, {
        actor: ctx.user.username,
        action: 'volume.delete',
        target: volume,
        detail: [
          result.released
            ? `removed ${result.released} stopped container(s) of earlier deployments that mounted it`
            : '',
          result.folderError ? `its folder was not removed: ${result.folderError}` : '',
          result.folderNote ?? '',
        ]
          .filter(Boolean)
          .join('; '),
        ip: ctx.ip,
      })
      app.bus.change({ kind: 'volumes' })
      return {
        ok: true,
        folderError: result.folderError,
        ...(result.folderNote ? { folderNote: result.folderNote } : {}),
      }
    }),

  /**
   * A link to download a volume's folder as .tar.gz, by the volume's name (docker/volume-backup.ts), named
   * `<volume>-<UTC time>.tar.gz`: single-use, valid for 60 s, and only with the session that asked for it. The browser fetches
   * it with a plain GET (http/backup-download.ts), so the archive never passes through the page. Refused for a volume
   * without a folder (one a deploy has yet to create, or whose folder is gone) and while the storage check fails.
   */
  prepareBackup: protectedProcedure
    .input(z.object({ volume: slugSchema }))
    .mutation(async ({ ctx, input }) => {
      const { app } = ctx
      const { volume } = input
      try {
        await prepareVolumeBackup(app, volume)
      } catch (err) {
        if (err instanceof BackupRefusedError)
          fail(err.message, err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')
        throw err
      }
      const filename = backupFilename(volume)
      const token = createBackupToken(app, { tokenHash: ctx.user.tokenHash, volume, filename })
      audit(app.db, {
        actor: ctx.user.username,
        action: 'volume.backup',
        target: volume,
        detail: filename,
        ip: ctx.ip,
      })
      return { url: `/api/volumes/backup/${token}`, filename }
    }),
})

/** The most often a pull's progress goes to the browser: Docker reports every few kilobytes of every layer. */
export const PULL_PROGRESS_MS = 250

/** What the New service dialog pre-fills from: the image's exposed ports, volumes, health check and user. */
export interface PulledImageSummary {
  /** The reference as pulled, with :latest added when it had no tag. */
  ref: string
  id: string
  exposedPorts: ImageInfo['exposedPorts']
  volumes: string[]
  hasHealthcheck: boolean
  user: string
}

/**
 * One message of `images.pull`: the layers as Docker last reported them, or the end with the image and, when the
 * registry failed and Docker's own copy is used, the registry's message.
 */
export type PullUpdate =
  | { type: 'progress'; layers: PullLayer[] }
  | { type: 'done'; image: PulledImageSummary; fallback: string | null }

export const imagesRouter = router({
  /**
   * Pulls an image for the New service dialog, by the rule deploys follow (`pullOrLocal`): progress at most every
   * PULL_PROGRESS_MS, then what the dialog pre-fills from. A failed pull uses the local copy with a warning, and fails
   * ("Cannot pull <ref>: <reason>") only without one. Unsubscribing (Cancel pull, the dialog closes) stops the pull,
   * which then never falls back. A pull that fetched an image is recorded as one Space station made (`tracked_images`),
   * as a deploy's is: the cleanup removes the image once nothing has used it for a week, Clean up now once nothing
   * uses it.
   */
  pull: protectedProcedure.input(z.object({ ref: imageRefSchema })).subscription(async function* ({
    ctx,
    input,
    signal,
  }): AsyncGenerator<PullUpdate> {
    let docker: Docker
    try {
      docker = ctx.app.docker.get().docker
    } catch (err) {
      if (err instanceof DockerUnavailableError)
        fail(`Docker is unavailable: ${err.message}`, 'PRECONDITION_FAILED')
      throw err
    }
    const ref = normalizeImageRef(input.ref)
    // ends the pull when the browser unsubscribes, and when this stream ends for any other reason
    const abort = new AbortController()
    const stop = () => abort.abort()
    if (signal?.aborted) stop()
    signal?.addEventListener('abort', stop, { once: true })
    const ch = channel<PullLayer[]>(abort.signal)
    const layers = new Map<string, PullLayer>()
    let timer: ReturnType<typeof setTimeout> | undefined
    let sentAt = Number.NEGATIVE_INFINITY
    const send = () => {
      timer = undefined
      sentAt = Date.now()
      ch.push([...layers.values()])
    }
    const onLayer = (layer: PullLayer) => {
      layers.set(layer.id, layer)
      timer ??= setTimeout(send, Math.max(0, sentAt + PULL_PROGRESS_MS - Date.now()))
    }
    // the cleanup removes no image while this pull runs (it may tag one the cleanup saw as unused)
    const releasePull = beginImageWork()
    // settles either way: a pull that rejects after the browser left must not become an unhandled rejection
    const outcome = pullOrLocal(docker, ref, { onLayer, signal: abort.signal })
      .then(
        (pulled) => {
          // a pull that fetched an image, even one the browser no longer waits for, is an image the cleanup may
          // remove once unused; the local copy a failed pull fell back to, or one already up to date, never is
          if (pulled.fetched) trackPulledImage(ctx.app, pulled.info.id, ref)
          else if (pulled.fallback === null) markImageUsed(ctx.app, pulled.info.id)
          return { pulled }
        },
        (error: unknown) => ({ error }),
      )
      .finally(() => {
        releasePull()
        ch.close()
      })
    try {
      for await (const snapshot of ch.iterator) yield { type: 'progress', layers: snapshot }
      if (abort.signal.aborted) return
      const result = await outcome
      // the registry's message (PullError), or Docker's when it could not even say what it has
      if ('error' in result) fail(`Cannot pull ${ref}: ${dockerErrorMessage(result.error)}`)
      const { info, fallback } = result.pulled
      yield {
        type: 'done',
        image: {
          ref,
          id: info.id,
          exposedPorts: info.exposedPorts,
          volumes: info.volumes,
          hasHealthcheck: info.hasHealthcheck,
          user: info.user,
        },
        fallback,
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      abort.abort()
    }
  }),

  /**
   * Image suggestions for the New service dialog's image field. Docker Hub's search comes first, as only it gives
   * pull counts and it needs no Docker. When Docker Hub cannot answer (a HubError), the daemon's search answers
   * instead (`docker search`: stars only, so `pulls` is null). An empty answer from Docker Hub is an answer, and an
   * abort (the browser went away) ends the request without asking the daemon. When both fail there are no
   * suggestions: typing a name always works.
   */
  search: protectedProcedure
    .input(z.object({ term: z.string().trim().min(2).max(100) }))
    .query(async ({ ctx, input, signal }) => {
      try {
        return await searchHub(input.term, { signal, limit: HUB_SEARCH_LIMIT })
      } catch (err) {
        if (!(err instanceof HubError)) throw err
      }
      try {
        const { docker } = ctx.app.docker.get()
        const results = (await docker.searchImages({ term: input.term, limit: HUB_SEARCH_LIMIT })) as {
          name: string
          description: string
          star_count: number
          is_official: boolean
        }[]
        return results.map((r) => ({
          name: r.name,
          description: r.description,
          stars: r.star_count,
          pulls: null,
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
