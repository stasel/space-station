import { type DeploymentStatus, formatBytes, IN_PROGRESS_DEPLOYMENT } from '@space-station/shared'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { builtImageRepo } from '#/core/naming.ts'
import { IN_PROGRESS_SQL } from '#/core/records.ts'
import { audit } from '#/db/audit.ts'
import { dockerErrorMessage, isConflict, isNotFound, shortId } from '#/docker/client.ts'
import { canonicalRef } from '#/docker/hub.ts'
import { isOurs, LABEL } from '#/docker/labels.ts'
import { helperInUse } from '#/docker/volume-backup.ts'
import { buildRunning, tryBuildSlot } from '#/github/build.ts'
import { ServicesBusyError } from './engine.ts'
import { imageWorkRunning, unrecordedSecretNames } from './image-tracking.ts'
import { withNetworkLocks } from './locks.ts'
import { dockerNamesOf, pairedNetwork, pairOf } from './networks.ts'

/**
 * The cleanup: one pass, shared by the automatic run (runAutomaticCleanup) and the System page's button
 * (cleanUpNow), and a preview of it (cleanupPreview). What it may remove, and only after checking each again right
 * before the removal:
 * - images Space station pulled itself (`tracked_images`, engine/image-tracking.ts) that nothing uses and no
 *   deployment may still need (protectedImages): by the tag it pulled, by id when untagged, never forced. The
 *   automatic pass waits until nothing has used one for a week; the button removes it at once (the admin asked);
 * - images it built that no deployment uses, and stopped helper containers left behind (findLeftovers);
 * - project and shared networks of this install whose project or record is gone (orphan networks);
 * and, on the button only, images deployed before tracking began ('backfill'), plus two options the admin ticks,
 * which reach beyond Space station's own objects: the whole Docker host's build cache, and its untagged images.
 *
 * Every other removal checks `isOurs(labels, instanceId)`; the exceptions are here: the pulled images, and the two
 * options. Never volumes, never a forced removal, never Docker's image, network or volume prune endpoints (they
 * remove whatever is unused, the user's objects too). A 409 from Docker means the object is kept, silently.
 */

/** A stopped helper or a built image younger than this may still be in use (a download, a deploy that just built). */
const LEFTOVER_AGE_MS = 10 * 60_000

/** How long a pulled image must have gone unused before the automatic pass removes it (the button does not wait). */
export const PULLED_UNUSED_MS = 7 * 24 * 3_600_000

/** A network younger than this may belong to a project being created or deployed for the first time. */
const ORPHAN_NETWORK_AGE_MS = 3_600_000

/** Repository prefix of the images the panel builds: `<prefix>/<project>-<service>`. */
const BUILT_REPO_PREFIX = builtImageRepo('p', 's').slice(0, -'p-s'.length)

interface LeftoverImage {
  id: string
  tags: string[]
  size: number
  createdAt: number
  /** project/service it was built for, or null when that service is gone. */
  service: string | null
}

interface LeftoverContainer {
  id: string
  name: string
  state: string
  createdAt: number
  /** The volume a download helper mounts, if it is one. */
  volume: string | null
}

/** What `listImages` and `listContainers({ all: true })` answered. */
interface Listed {
  images: Docker.ImageInfo[]
  containers: Docker.ContainerInfo[]
}

/**
 * What the panel can clean up, among this install's own objects only (space-station.instance, re-checked with isOurs):
 * - images it built that no deployment uses (the active one, or one that still has its container) or is deploying;
 * - stopped helper containers (probes, volume download helpers) left behind.
 * Never volumes (the Volumes page deletes those, with their checks), and never pulled images (they carry no panel
 * labels: the pass below handles those it tracked). Filtered here, from the lists the survey already has.
 */
function findLeftovers(
  app: App,
  listed: Listed,
): { images: LeftoverImage[]; containers: LeftoverContainer[] } {
  const cutoff = Date.now() - LEFTOVER_AGE_MS
  const inUse = new Set<string>()
  for (const d of app.db.all<{ image_ref: string | null; image_id: string | null }>(
    `SELECT image_ref, image_id FROM deployments
     WHERE container_id IS NOT NULL OR status IN (${IN_PROGRESS_SQL})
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
  for (const img of listed.images) {
    if (!isOurs(img.Labels, app.instanceId) || img.Labels[LABEL.role] !== 'image') continue
    const tags = cleanTags(img.RepoTags)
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
  for (const c of listed.containers) {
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
        `SELECT DISTINCT service_id FROM deployments WHERE status IN (${IN_PROGRESS_SQL})`,
      )
      .map((r) => r.service_id),
  )
}

/** Removes one leftover image by its tags (by id when it has none), without force; false when Docker kept it. */
async function removeLeftoverImage(app: App, img: LeftoverImage): Promise<boolean> {
  const { docker } = app.docker.get()
  const info = await inspectImage(docker, img.id)
  if (!info) return true
  const labels = info.Config?.Labels
  if (!isOurs(labels, app.instanceId) || labels?.[LABEL.role] !== 'image') return false
  if (deployingServices(app).has(labels[LABEL.serviceId] ?? '')) return false
  // Docker deletes the image with its last tag, and refuses while any container (stopped too) uses it
  for (const ref of img.tags.length ? img.tags : [img.id])
    if (!(await removeRefOf(docker, ref, img.id))) return false
  return !(await imageExists(docker, img.id))
}

/**
 * Removes one reference of an image (a tag, or its id) while it still names that image: a tag someone moved to
 * another image meanwhile is left alone (false). Docker has no removal on condition, so this is as close as it gets.
 */
async function removeRefOf(docker: Docker, ref: string, id: string): Promise<boolean> {
  const now = await inspectImage(docker, ref)
  if (!now) return true
  if (now.Id !== id) return false
  await docker
    .getImage(ref)
    .remove()
    .catch((err) => {
      if (!isNotFound(err)) throw err
    })
  return true
}

/**
 * Removes one stopped helper container, after checking again that it is ours and stopped, and, for a download
 * helper, that no download of this process is reading through it (helperInUse). Never forced.
 */
async function removeLeftoverContainer(app: App, c: LeftoverContainer): Promise<boolean> {
  const { docker } = app.docker.get()
  const info = await docker
    .getContainer(c.id)
    .inspect()
    .catch((err) => {
      if (isNotFound(err)) return null
      throw err
    })
  if (!info) return true
  if (!isOurs(info.Config.Labels, app.instanceId) || info.Config.Labels[LABEL.role] !== 'probe') return false
  if (info.State.Running || info.State.Restarting || info.State.Paused || helperInUse(info.Id)) return false
  await docker
    .getContainer(c.id)
    .remove({ v: false })
    .catch((err) => {
      if (!isNotFound(err)) throw err
    })
  return !(await docker
    .getContainer(c.id)
    .inspect()
    .then(() => true)
    .catch(() => false))
}

// ── which images must stay ──────────────────────────────────────────────────

/** Docker's tags of an image, without the `<none>:<none>` it lists for an untagged one. */
function cleanTags(tags: readonly string[] | null | undefined): string[] {
  return (tags ?? []).filter((t) => t && t !== '<none>:<none>')
}

/** An image any Space station built or labelled (its builds, the proxy's image): never one the cleanup pulled. */
function labelledBySpaceStation(labels: Record<string, string> | null | undefined): boolean {
  return Object.keys(labels ?? {}).some((k) => k.startsWith('space-station.'))
}

/**
 * Images no cleanup may remove, from the database: `ids` by image id, and `refs` the references of deployments in
 * progress that have not resolved their image yet (canonicalRef).
 * - any deployment that has its container, is in progress, or is the active one of its service;
 * - the target of a rollback in progress (`rollback_of`): its image is reused while Docker still has it;
 * - per service, the previous version: the newest superseded or removed deployment whose image differs from the
 *   active one's, so a redeploy of the same image does not leave the service without a version to roll back to;
 * - an image-source deployment without a repo digest: its image could not be pulled again.
 */
function protectedImages(app: App): { ids: Set<string>; refs: Set<string> } {
  const ids = new Set<string>()
  const refs = new Set<string>()
  for (const d of app.db.all<{
    image_id: string | null
    image_ref: string | null
    status: DeploymentStatus
  }>(
    `SELECT image_id, image_ref, status FROM deployments
     WHERE container_id IS NOT NULL OR status IN (${IN_PROGRESS_SQL})
        OR id IN (SELECT active_deployment_id FROM services WHERE active_deployment_id IS NOT NULL)
        OR id IN (SELECT rollback_of FROM deployments
                  WHERE rollback_of IS NOT NULL AND status IN (${IN_PROGRESS_SQL}))
        OR (image_id IS NOT NULL AND repo_digest IS NULL AND git_sha IS NULL)`,
  )) {
    if (d.image_id) ids.add(d.image_id)
    if (d.image_ref && IN_PROGRESS_DEPLOYMENT.has(d.status)) refs.add(canonicalRef(d.image_ref))
  }
  const active = new Map(
    app.db
      .all<{ id: string; image_id: string | null }>(
        'SELECT s.id, d.image_id FROM services s JOIN deployments d ON d.id = s.active_deployment_id',
      )
      .map((r) => [r.id, r.image_id]),
  )
  const seen = new Set<string>()
  for (const d of app.db.all<{ service_id: string; image_id: string }>(
    `SELECT service_id, image_id FROM deployments
     WHERE status IN ('superseded', 'removed') AND image_id IS NOT NULL ORDER BY service_id, seq DESC`,
  )) {
    if (seen.has(d.service_id) || d.image_id === active.get(d.service_id)) continue
    seen.add(d.service_id)
    ids.add(d.image_id)
  }
  return { ids, refs }
}

// ── the survey ──────────────────────────────────────────────────────────────

interface TrackedRow {
  image_id: string
  ref: string
  kind: 'pulled' | 'backfill'
  first_seen_at: number
  unused_since: number | null
  /** Its name as the settings have it, when that reaches a secret (migration 008). */
  written: string | null
}

/** An image the cleanup would remove: pulled or backfill (tracked_images), or built (findLeftovers). */
export interface CleanupImage {
  id: string
  /**
   * Its tags; empty when untagged. The name as the settings have it instead, when that reaches a secret: this goes to
   * the browser and the audit log.
   */
  tags: string[]
  size: number
  createdAt: number
  /**
   * How Space station came by it: pulled (removed by the button at once, automatically after a week unused),
   * deployed before tracking began ('backfill', on the button only), or built.
   */
  source: 'pulled' | 'backfill' | 'built'
  /** project/service a built image was built for, null when that service is gone or for other images. */
  service: string | null
  /** Since when nothing has used a pulled or backfill image (ms); null for a built one. */
  unusedSince: number | null
}

export interface OrphanNetwork {
  id: string
  name: string
  createdAt: number
}

interface Survey {
  /** Pulled images nothing uses or needs now; the automatic pass takes only those unused for over a week (dueNow). */
  pulled: CleanupImage[]
  /** Images deployed before tracking began, unused and unprotected now. */
  backfill: CleanupImage[]
  /** Those of the two whose name reaches a secret, by id: what Docker says about them can hold its value. */
  secretNames: Set<string>
  built: LeftoverImage[]
  containers: LeftoverContainer[]
  networks: OrphanNetwork[]
  /** Another Space station uses this Docker: its rollback images could look unused here. */
  otherInstance: boolean
  protectedIds: Set<string>
  /** Images a container (any state) was created from. */
  usedIds: Set<string>
  /** Every image tracked_images names. */
  trackedIds: Set<string>
  /** tracked_images bookkeeping: rows of images Docker no longer has, rows used now, rows unused from now on. */
  drop: string[]
  used: string[]
  unused: string[]
}

/** Looks at Docker and the database: what the cleanup would remove now. Changes nothing. */
async function survey(app: App): Promise<Survey> {
  const { docker } = app.docker.get()
  const now = Date.now()
  const [images, containers, networks] = await Promise.all([
    docker.listImages(),
    docker.listContainers({ all: true }),
    docker.listNetworks({ filters: { label: [`${LABEL.managed}=true`] } }),
  ])
  const otherInstance = [...containers, ...networks].some((o) => {
    const labels = o.Labels as Record<string, string> | null | undefined
    const instance = labels?.[LABEL.instance]
    return labels?.[LABEL.managed] === 'true' && !!instance && instance !== app.instanceId
  })
  const { ids: protectedIds, refs: protectedRefs } = protectedImages(app)
  const usedIds = new Set(containers.map((c) => c.ImageID))
  const byId = new Map(images.map((i) => [i.Id, i]))
  const rows = app.db.all<TrackedRow>('SELECT * FROM tracked_images')
  const pulled: CleanupImage[] = []
  const backfill: CleanupImage[] = []
  const secretNames = new Set<string>()
  const unrecorded = unrecordedSecretNames(app)
  const drop: string[] = []
  const used: string[] = []
  const unused: string[] = []
  for (const row of rows) {
    const img = byId.get(row.image_id)
    if (!img) {
      drop.push(row.image_id)
      continue
    }
    const tags = cleanTags(img.RepoTags)
    if (
      protectedIds.has(row.image_id) ||
      usedIds.has(row.image_id) ||
      [row.ref, ...tags].some((r) => protectedRefs.has(canonicalRef(r))) ||
      labelledBySpaceStation(img.Labels)
    ) {
      if (row.unused_since !== null) used.push(row.image_id)
      continue
    }
    if (row.unused_since === null) unused.push(row.image_id)
    const unusedSince = row.unused_since ?? now
    const secretName = row.written ?? unrecorded.get(row.image_id)
    if (secretName) secretNames.add(img.Id)
    const item: CleanupImage = {
      id: img.Id,
      tags: secretName && tags.length ? [secretName] : tags,
      size: Math.max(0, img.Size ?? 0),
      createdAt: img.Created * 1000,
      source: row.kind,
      service: null,
      unusedSince,
    }
    if (row.kind === 'backfill') backfill.push(item)
    else pulled.push(item)
  }
  const leftovers = findLeftovers(app, { images, containers })
  return {
    pulled,
    backfill,
    secretNames,
    // The previous version of a service built from GitHub is normally gone already: its image goes with its container
    // (engine.ts #removeInactive), and a rollback builds the commit again. One that is still here is left alone.
    built: leftovers.images.filter((i) => !protectedIds.has(i.id)),
    containers: leftovers.containers,
    networks: await orphanNetworks(app, docker, networks, now),
    otherInstance,
    protectedIds,
    usedIds,
    trackedIds: new Set(rows.map((r) => r.image_id)),
    drop,
    used,
    unused,
  }
}

/** Whether the automatic pass may remove a pulled image yet: nothing has used it for over a week. */
function dueNow(unusedSince: number | null, now = Date.now()): boolean {
  return unusedSince !== null && now - unusedSince > PULLED_UNUSED_MS
}

/** Writes the survey's tracked_images bookkeeping: unused_since is set once, and cleared while the image is used. */
function keepBooks(app: App, s: Survey): void {
  const now = Date.now()
  app.db.tx(() => {
    for (const id of s.drop) app.db.run('DELETE FROM tracked_images WHERE image_id = :id', { id })
    for (const id of s.used)
      app.db.run('UPDATE tracked_images SET unused_since = NULL WHERE image_id = :id', { id })
    for (const id of s.unused)
      app.db.run(
        'UPDATE tracked_images SET unused_since = :now WHERE image_id = :id AND unused_since IS NULL',
        { id, now },
      )
  })
}

// ── orphan networks ─────────────────────────────────────────────────────────

/**
 * Whether a network stays: an orphan is a network of this install that is a project or shared network (or the
 * `_names` twin of one; never the proxy's two) whose project or shared network record is gone, with no recreate of
 * its pair pending, no deployment in progress anywhere (one may be about to create it), and over an hour old.
 */
function keepNetwork(
  app: App,
  name: string,
  labels: Record<string, string> | null,
  created: number,
): boolean {
  if (!isOurs(labels, app.instanceId) || labels?.[LABEL.role] !== 'network') return true
  const pair = pairOf(name)
  if (!pair) return true
  const { kind, slug } = pair
  const record =
    kind === 'project'
      ? app.db.get('SELECT 1 AS x FROM projects WHERE slug = :slug', { slug })
      : app.db.get('SELECT 1 AS x FROM networks WHERE slug = :slug', { slug })
  if (record) return true
  const { network } = dockerNamesOf(pair)
  if (app.db.get('SELECT 1 AS x FROM network_recreates WHERE network = :network', { network })) return true
  if (app.db.get(`SELECT 1 AS x FROM deployments WHERE status IN (${IN_PROGRESS_SQL}) LIMIT 1`)) return true
  return !(Number.isFinite(created) && Date.now() - created > ORPHAN_NETWORK_AGE_MS)
}

async function orphanNetworks(
  app: App,
  docker: Docker,
  networks: Docker.NetworkInspectInfo[],
  now: number,
): Promise<OrphanNetwork[]> {
  const found: OrphanNetwork[] = []
  for (const n of networks) {
    const created = Date.parse(n.Created)
    if (keepNetwork(app, n.Name, n.Labels ?? null, created)) continue
    // Docker lists running containers only with a network: the filter also finds stopped ones, which could not
    // start again without it
    if ((await docker.listContainers({ all: true, filters: { network: [n.Name] } })).length) continue
    found.push({ id: n.Id, name: n.Name, createdAt: Number.isFinite(created) ? created : now })
  }
  return found.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Removes an orphan network after checking every condition again, holding the locks of the network and of the other
 * network of its pair (withNetworkLocks), so no deploy creates or joins either meanwhile.
 */
async function removeOrphanNetwork(app: App, n: OrphanNetwork): Promise<boolean> {
  const { docker } = app.docker.get()
  const pair = pairedNetwork(n.name)
  return withNetworkLocks(pair ? [n.name, pair] : [n.name], async () => {
    const net = docker.getNetwork(n.name)
    const info = (await net.inspect().catch((err) => {
      if (isNotFound(err)) return null
      throw err
    })) as {
      Id: string
      Created?: string
      Labels?: Record<string, string> | null
      Containers?: Record<string, unknown> | null
    } | null
    if (!info || info.Id !== n.id) return false
    if (keepNetwork(app, n.name, info.Labels ?? null, Date.parse(info.Created ?? ''))) return false
    if (Object.keys(info.Containers ?? {}).length) return false
    if ((await docker.listContainers({ all: true, filters: { network: [n.name] } })).length) return false
    return net.remove().then(
      () => true,
      (err) => {
        // gone meanwhile: nothing this run removed
        if (isNotFound(err)) return false
        throw err
      },
    )
  })
}

// ── tracked and untagged images ─────────────────────────────────────────────

async function inspectImage(docker: Docker, ref: string): Promise<Docker.ImageInspectInfo | null> {
  return docker
    .getImage(ref)
    .inspect()
    .catch((err) => {
      if (isNotFound(err)) return null
      throw err
    })
}

async function imageExists(docker: Docker, id: string): Promise<boolean> {
  return docker
    .getImage(id)
    .inspect()
    .then(() => true)
    .catch(() => false)
}

/** A container of any state, anyone's, was created from the image (Docker would refuse the removal anyway). */
async function hasContainer(docker: Docker, id: string): Promise<boolean> {
  return (await docker.listContainers({ all: true, filters: { ancestor: [id] } })).length > 0
}

/**
 * Removes an image tracked_images names, under Engine.exclusive for the services whose deployments used it (a busy one
 * makes it wait for the next run: ServicesBusyError). Checked again first: still the same image, still tracked and
 * unused (for over a week, unless `now` says the admin asked for it at once), not protected, no container, no pull or
 * deploy source step running. Removed by the tags Space station pulled it by (the image goes with its last tag), each
 * only while it still names this image; a tag someone else added keeps it. By id only when untagged.
 */
async function removeTrackedImage(app: App, img: CleanupImage, now: boolean): Promise<boolean> {
  const { docker } = app.docker.get()
  const services = app.db
    .all<{ service_id: string }>('SELECT DISTINCT service_id FROM deployments WHERE image_id = :id', {
      id: img.id,
    })
    .map((r) => r.service_id)
  return app.engine.exclusive(services, async () => {
    if (imageWorkRunning()) return false
    const row = app.db.get<TrackedRow>('SELECT * FROM tracked_images WHERE image_id = :id', { id: img.id })
    if (!row || row.kind !== img.source || row.unused_since === null) return false
    if (row.kind === 'pulled' && !now && !dueNow(row.unused_since)) return false
    const info = await inspectImage(docker, img.id)
    if (!info || info.Id !== img.id) return false
    const tags = cleanTags(info.RepoTags)
    const { ids, refs } = protectedImages(app)
    if (ids.has(img.id) || [row.ref, ...tags].some((r) => refs.has(canonicalRef(r)))) return false
    if (labelledBySpaceStation(info.Config?.Labels)) return false
    if (await hasContainer(docker, img.id)) return false
    const known = new Set(
      [
        row.ref,
        ...app.db
          .all<{ image_ref: string }>(
            'SELECT DISTINCT image_ref FROM deployments WHERE image_id = :id AND image_ref IS NOT NULL',
            { id: img.id },
          )
          .map((d) => d.image_ref),
      ].map(canonicalRef),
    )
    if (tags.some((t) => !known.has(canonicalRef(t)))) return false
    for (const ref of tags.length ? tags : [img.id]) {
      // a pull that started meanwhile may be about to use it
      if (imageWorkRunning()) return false
      // a tag moved to another image meanwhile (a pull outside Space station) names that one now
      if (!(await removeRefOf(docker, ref, img.id))) return false
    }
    if (await imageExists(docker, img.id)) return false
    app.db.run('DELETE FROM tracked_images WHERE image_id = :id', { id: img.id })
    return true
  })
}

export interface UntaggedImage {
  id: string
  size: number
  createdAt: number
}

/**
 * Docker's untagged ("dangling") images from other Docker work: none that a Space station labelled, tracked_images
 * names (the cleanup handles those), the database protects, or a container was created from. Images pulled by digest
 * that no container uses are untagged too, and so among them.
 */
async function untaggedImages(docker: Docker, s: Survey): Promise<UntaggedImage[]> {
  return (await docker.listImages({ filters: { dangling: ['true'] } }))
    .filter(
      (img) =>
        cleanTags(img.RepoTags).length === 0 &&
        !labelledBySpaceStation(img.Labels) &&
        !s.trackedIds.has(img.Id) &&
        !s.protectedIds.has(img.Id) &&
        !s.usedIds.has(img.Id),
    )
    .map((img) => ({ id: img.Id, size: Math.max(0, img.Size ?? 0), createdAt: img.Created * 1000 }))
    .sort((a, b) => a.createdAt - b.createdAt)
}

/** Removes one untagged image the admin confirmed, after checking again that it still is one nothing needs. */
async function removeUntaggedImage(app: App, id: string): Promise<boolean> {
  const { docker } = app.docker.get()
  if (imageWorkRunning()) return false
  const info = await inspectImage(docker, id)
  if (!info || info.Id !== id || cleanTags(info.RepoTags).length) return false
  if (labelledBySpaceStation(info.Config?.Labels)) return false
  if (protectedImages(app).ids.has(id)) return false
  if (app.db.get('SELECT 1 AS x FROM tracked_images WHERE image_id = :id', { id })) return false
  if (await hasContainer(docker, id)) return false
  if (imageWorkRunning()) return false
  const gone = await docker
    .getImage(id)
    .remove()
    .then(
      () => true,
      (err) => {
        if (isNotFound(err)) return false
        throw err
      },
    )
  return gone && !(await imageExists(docker, id))
}

// ── the build cache ─────────────────────────────────────────────────────────

/** Why the build cache cannot be emptied now, or null. */
function buildCacheBusy(app: App): string | null {
  const caddy = app.caddy.status()
  if (caddy.activity !== null && caddy.logKind === 'build') return 'The proxy is building its image'
  return null
}

interface BuildCacheUsage {
  BuildCache?: { Size?: number; InUse?: boolean; Shared?: boolean }[] | null
}

/**
 * What emptying the build cache frees at most: Docker's records that are neither in use nor shared. Asks for the
 * build cache alone: without a type Docker also walks every container's files and every volume of the host, which
 * takes seconds and more. dockerode's df drops its options, hence the request by hand.
 */
async function buildCacheSize(docker: Docker): Promise<number> {
  const df = await new Promise<BuildCacheUsage | null>((resolve, reject) =>
    docker.modem.dial(
      {
        path: '/system/df?',
        method: 'GET',
        options: { type: 'build-cache' },
        statusCodes: { 200: true, 500: 'server error' },
      },
      (err: unknown, data: unknown) => (err ? reject(err) : resolve(data as BuildCacheUsage | null)),
    ),
  )
  return (df?.BuildCache ?? []).reduce((a, b) => a + (b.InUse || b.Shared ? 0 : Math.max(0, b.Size ?? 0)), 0)
}

/**
 * Empties the Docker host's build cache (`docker builder prune --all`), holding the build slot so no build of this
 * install runs meanwhile; null when a build or the proxy's image build runs. dockerode's pruneBuilder drops its
 * options, hence the request by hand.
 */
async function pruneBuildCache(app: App): Promise<number | null> {
  const { docker } = app.docker.get()
  if (buildCacheBusy(app)) return null
  const run = tryBuildSlot(async () => {
    if (buildCacheBusy(app)) return null
    const res = await new Promise<{ SpaceReclaimed?: number } | null>((resolve, reject) =>
      docker.modem.dial(
        {
          path: '/build/prune?',
          method: 'POST',
          options: { all: true },
          statusCodes: { 200: true, 500: 'server error' },
        },
        (err: unknown, data: unknown) =>
          err ? reject(err) : resolve(data as { SpaceReclaimed?: number } | null),
      ),
    )
    return Math.max(0, res?.SpaceReclaimed ?? 0)
  })
  return run ? await run : null
}

// ── one run at a time ───────────────────────────────────────────────────────

/** A cleanup is running (the automatic one or the button's): the button answers CONFLICT. */
export class CleanupRunningError extends Error {
  override name = 'CleanupRunningError'
}

/** The button asked for the build cache or the untagged images on a server started with daemonCleanup: false. */
export class DaemonCleanupOffError extends Error {
  override name = 'DaemonCleanupOffError'
}

const runs = new WeakMap<App, Promise<unknown>>()

/**
 * Runs `fn` as the one cleanup of this server, or answers CleanupRunningError while another runs: the automatic pass
 * and the button never remove side by side.
 */
export function single<T>(app: App, fn: () => Promise<T>): Promise<T> {
  if (runs.has(app))
    return Promise.reject(new CleanupRunningError('A cleanup is running. Try again shortly.'))
  const p = fn().finally(() => runs.delete(app))
  runs.set(app, p)
  return p
}

/** Resolves once a cleanup in flight is done (at once when none runs), for a shutdown to wait for. */
export async function whenCleanupDone(app: App): Promise<void> {
  await runs.get(app)?.catch(() => {})
}

// ── the pass ────────────────────────────────────────────────────────────────

export interface CleanupOutcome {
  /** What was removed, by name. */
  removed: string[]
  /**
   * What Docker refused for another reason than being in use (that keeps it silently), with its message; without it for
   * an image whose name reaches a secret, as that message names the image.
   */
  kept: string[]
  images: number
  containers: number
  networks: number
  /** Bytes the removed images took (shared layers counted with each), plus what the build cache prune reclaimed. */
  freed: number
  /** What emptying the build cache reclaimed; null when not asked for or not possible now. */
  buildCache: number | null
}

interface Extras {
  /** Untagged images from other Docker work, by the ids the preview showed. */
  untagged: string[]
  buildCache: boolean
}

async function pass(app: App, extras: Extras | null): Promise<CleanupOutcome> {
  const s = await survey(app)
  keepBooks(app, s)
  const out: CleanupOutcome = {
    removed: [],
    kept: [],
    images: 0,
    containers: 0,
    networks: 0,
    freed: 0,
    buildCache: null,
  }
  /** Runs one removal; false when the object stays (in use, busy, changed meanwhile, or refused). */
  const attempt = async (
    label: string,
    fn: () => Promise<boolean>,
    why: (err: unknown) => string = dockerErrorMessage,
  ): Promise<boolean> => {
    try {
      if (!(await fn())) return false
      out.removed.push(label)
      return true
    } catch (err) {
      // in use (Docker's 409) or its services busy: kept until the next run, silently
      if (!isConflict(err) && !(err instanceof ServicesBusyError)) out.kept.push(`${label}: ${why(err)}`)
      return false
    }
  }
  const image = async (
    label: string,
    size: number,
    fn: () => Promise<boolean>,
    why?: (err: unknown) => string,
  ) => {
    if (await attempt(label, fn, why)) {
      out.images++
      out.freed += size
    }
  }

  for (const c of s.containers)
    if (await attempt(c.name, () => removeLeftoverContainer(app, c))) out.containers++
  for (const img of s.built)
    await image(img.tags[0] ?? shortId(img.id), img.size, async () =>
      protectedImages(app).ids.has(img.id) ? false : removeLeftoverImage(app, img),
    )
  // with another Space station on this Docker, an image only it still needs would look unused here. The button (extras
  // given) takes every pulled image nothing uses now; the automatic pass those unused for over a week
  if (!s.otherInstance)
    for (const img of extras ? [...s.pulled, ...s.backfill] : s.pulled.filter((i) => dueNow(i.unusedSince)))
      await image(
        img.tags[0] ?? shortId(img.id),
        img.size,
        () => removeTrackedImage(app, img, !!extras),
        // Docker's own message names the image
        s.secretNames.has(img.id) ? () => 'Docker did not remove it' : undefined,
      )
  for (const n of s.networks) if (await attempt(n.name, () => removeOrphanNetwork(app, n))) out.networks++

  if (extras?.untagged.length && s.otherInstance) out.kept.push(`Untagged images: ${OTHER_INSTANCE}`)
  else if (extras?.untagged.length) {
    const { docker } = app.docker.get()
    // only those the preview showed that are still untagged images of other work now
    const asked = new Set(extras.untagged)
    for (const img of (await untaggedImages(docker, s)).filter((i) => asked.has(i.id)))
      await image(shortId(img.id), img.size, () => removeUntaggedImage(app, img.id))
  }
  if (extras?.buildCache) {
    try {
      out.buildCache = await pruneBuildCache(app)
      if (out.buildCache === null) out.kept.push('Build cache: kept while a build runs')
      else {
        out.freed += out.buildCache
        out.removed.push('build cache')
      }
    } catch (err) {
      out.kept.push(`Build cache: ${dockerErrorMessage(err)}`)
    }
  }
  return out
}

function auditDetail(o: CleanupOutcome): string {
  const n = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
  return [
    `${n(o.images, 'image')}, ${n(o.containers, 'container')}, ${n(o.networks, 'network')}${o.buildCache !== null ? ', the build cache' : ''} (${formatBytes(o.freed)} freed)`,
    o.removed.slice(0, 20).join(', '),
    o.kept.length ? `kept ${o.kept.slice(0, 10).join('; ')}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

function changed(app: App, o: CleanupOutcome): void {
  app.bus.change({ kind: 'cleanup' })
  // the Networks page lists Space station's networks
  if (o.networks) app.bus.change({ kind: 'networks' })
}

/**
 * The button: removes what the automatic pass would, plus pulled images nothing uses now without the week's wait,
 * images deployed before tracking began that nothing uses or needs, and the options the admin ticked (the untagged
 * images by the ids the preview showed). Refuses those options before asking Docker anything on a server started with
 * daemonCleanup: false, and answers CleanupRunningError while another cleanup runs. Audited on every run, a run that
 * removed nothing included (it is the admin's action), with what was removed and the bytes freed.
 */
export async function cleanUpNow(
  app: App,
  extras: Extras,
  who: { actor: string; ip?: string },
): Promise<CleanupOutcome> {
  if (!app.daemonCleanup && (extras.buildCache || extras.untagged.length))
    throw new DaemonCleanupOffError(
      'The build cache and untagged images of the whole Docker host are not cleaned up from this Space station',
    )
  return single(app, async () => {
    const o = await pass(app, extras)
    audit(app.db, { actor: who.actor, action: 'system.cleanup', detail: auditDetail(o), ip: who.ip })
    changed(app, o)
    return o
  })
}

/**
 * One automatic pass (the schedule calls it): only Space station's own objects, never the build cache or untagged
 * images of other work. Records when it ran and what it freed; audited only when it removed something. Null without
 * Docker, while another cleanup runs, or when it failed (logged).
 */
export async function runAutomaticCleanup(app: App): Promise<CleanupOutcome | null> {
  if (!app.docker.conn) return null
  try {
    return await single(app, async () => {
      const o = await pass(app, null)
      app.settings.set('lastCleanup', { at: Date.now(), removed: o.removed.length, freed: o.freed })
      if (o.removed.length)
        audit(app.db, { actor: 'Space station', action: 'system.cleanup_auto', detail: auditDetail(o) })
      if (o.kept.length) app.log.warn({ kept: o.kept }, 'the automatic cleanup kept some objects')
      changed(app, o)
      return o
    })
  } catch (err) {
    if (err instanceof CleanupRunningError) return null
    app.log.warn({ err }, 'the automatic cleanup failed')
    return null
  }
}

// ── the schedule ────────────────────────────────────────────────────────────

/** The first automatic run waits this long after a start: the recovery and the proxy settle first. */
export const FIRST_CLEANUP_DELAY_MS = 10 * 60_000
/** Then the automatic cleanup runs once a day. */
export const CLEANUP_EVERY_MS = 24 * 3_600_000
/** A start this soon after the last run waits for the day to be up: restarts alone do not make it run more often. */
const RECENT_CLEANUP_MS = 20 * 3_600_000

export interface CleanupSchedule {
  /** Plans no further run, and resolves once a cleanup in flight (automatic or the button's) is done. */
  stop(): Promise<void>
}

/**
 * Runs the automatic cleanup 10 minutes after the start, unless the last run was under 20 hours ago (then a day after
 * that run), and daily from then on. The Automatic switch and Docker are read at each run, so switching it off, or
 * Docker being away, skips a run without changing the plan. One run at a time: the next is planned only once one is
 * done, and runAutomaticCleanup steps aside while the button's cleanup runs. The timers are unref'd, so they never
 * keep the process alive. bootstrap.ts starts it on servers only (not for a development start, test or smoke start).
 */
export function startCleanupSchedule(app: App): CleanupSchedule {
  let timer: NodeJS.Timeout | undefined
  let stopped = false
  let inFlight: Promise<unknown> = Promise.resolve()
  const plan = (ms: number) => {
    if (stopped) return
    timer = setTimeout(tick, ms)
    timer.unref()
  }
  const tick = () => {
    if (!app.settings.get('autoCleanup') || !app.docker.conn) return plan(CLEANUP_EVERY_MS)
    inFlight = runAutomaticCleanup(app).finally(() => plan(CLEANUP_EVERY_MS))
  }
  const last = app.settings.get('lastCleanup')?.at
  const since = last === undefined ? Number.POSITIVE_INFINITY : Date.now() - last
  // a clock set back makes the last run look recent: still at most a day's wait
  plan(
    since < RECENT_CLEANUP_MS
      ? Math.min(CLEANUP_EVERY_MS, Math.max(FIRST_CLEANUP_DELAY_MS, CLEANUP_EVERY_MS - since))
      : FIRST_CLEANUP_DELAY_MS,
  )
  return {
    async stop() {
      stopped = true
      clearTimeout(timer)
      // a pass left running would go on with a closed database
      await inFlight
      await whenCleanupDone(app)
    },
  }
}

// ── the preview ─────────────────────────────────────────────────────────────

export interface CleanupPreview {
  /**
   * Removed by the button; those with source 'built', and 'pulled' ones unused for over a week, by the automatic pass
   * as well.
   */
  images: CleanupImage[]
  containers: LeftoverContainer[]
  networks: OrphanNetwork[]
  /** What the images above take. */
  size: number
  /** Why pulled and backfill images are left alone (another Space station on this Docker), or null. */
  pulledImagesOff: string | null
  buildCache: {
    /** At most this much: Docker's build cache records that are neither in use nor shared. */
    size: number
    /** Why it cannot be emptied now, or at all from this Space station; null when it can. */
    unavailable: string | null
  }
  untagged: {
    images: UntaggedImage[]
    size: number
    unavailable: string | null
  }
  /** The last automatic run (settings `lastCleanup`); the button's runs are in the audit log only. */
  lastRun: { at: number; removed: number; freed: number } | null
  running: boolean
}

const OFF_HERE = 'Not available on this Space station'
const OTHER_INSTANCE =
  'Another Space station uses this Docker: images only it still needs would look unused here, so none are removed'

/** What the button would remove now, with sizes, and the two options. Removes nothing and changes nothing. */
export async function cleanupPreview(app: App): Promise<CleanupPreview> {
  const { docker } = app.docker.get()
  const s = await survey(app)
  const images: CleanupImage[] = [
    ...(s.otherInstance ? [] : [...s.pulled, ...s.backfill]),
    ...s.built.map(
      (b): CleanupImage => ({
        id: b.id,
        tags: b.tags,
        size: b.size,
        createdAt: b.createdAt,
        source: 'built',
        service: b.service,
        unusedSince: null,
      }),
    ),
  ]
  let buildCache: CleanupPreview['buildCache'] = { size: 0, unavailable: OFF_HERE }
  let untagged: CleanupPreview['untagged'] = { images: [], size: 0, unavailable: OFF_HERE }
  // a test or smoke start asks Docker nothing about the rest of the host
  if (app.daemonCleanup) {
    buildCache = {
      size: await buildCacheSize(docker),
      unavailable: buildCacheBusy(app) ?? (buildRunning() ? 'A build is running' : null),
    }
    if (s.otherInstance) untagged = { images: [], size: 0, unavailable: OTHER_INSTANCE }
    else {
      const list = await untaggedImages(docker, s)
      untagged = { images: list, size: list.reduce((a, i) => a + i.size, 0), unavailable: null }
    }
  }
  return {
    images,
    containers: s.containers,
    networks: s.networks,
    size: images.reduce((a, i) => a + i.size, 0),
    pulledImagesOff: s.otherInstance ? OTHER_INSTANCE : null,
    buildCache,
    untagged,
    lastRun: app.settings.get('lastCleanup'),
    running: runs.has(app),
  }
}
