/**
 * Who uses each shared network, each project network and each volume, as data: per network and per volume, one entry
 * per service with the reason it is listed. The Networks and Volumes pages show these services (and a network's
 * members, engine/networks.ts, start from them), and deleting a network or a volume is refused while anyone is
 * listed. It lives apart from those routes so that the other questions about the
 * same thing share one answer: whether a volume that services of several projects mount can go, what deleting a
 * project with its services and volumes leaves behind, and which services are members of a network.
 *
 * It reads what Space station's records say: each service's applied settings, its staged changes and its current
 * deployment. Which containers Docker really has on a network or mounting a volume (one started by hand, a stopped
 * one of an earlier deployment) is another question, answered by containersUsing and containersBinding in
 * engine/infra.ts; a removal asks both.
 *
 * A volume is a folder of the server, so a service can also mount it, or a folder in it, as a host folder (the host
 * folder field offers any folder of the server): volumeUsers lists those services with the ones that mount the volume.
 */
import { cleanAbsPath, isInFolder, type ServiceSpec } from '@space-station/shared'
import type { App } from '#/app.ts'
import { liveDeployment } from './domains.ts'
import { type MountResolver, mountResolver } from './env.ts'
import { listAllServices, type Service } from './records.ts'

/**
 * Why a service is listed: the first of these that holds.
 * - `applied`: its applied settings use it, the ones its deploys run. Their deploy may still be queued, running or
 *   have failed, so its container may not use it yet.
 * - `staged`: its applied settings leave it out and its staged changes, not applied yet, add it. Its current
 *   deployment may still use it too, when the applied settings dropped it but no deploy without it has gone live.
 *   A staged delete keeps the staged changes (undoing it brings them back), so they are listed then too, as
 *   `leaving`: the apply that deletes the service drops them unapplied.
 * - `deployment`: only its current deployment still uses it. Its settings dropped it, but no deploy without it has
 *   gone live (one is queued or running, or it failed), so its container keeps it until one does. The pages and
 *   messages say "(current deployment)".
 */
export type UsageVia = 'applied' | 'staged' | 'deployment'

/** One service that uses a network or a volume. */
export interface ResourceUse {
  serviceId: string
  projectId: string
  projectSlug: string
  serviceSlug: string
  /** `project/service`, as the pages and messages name the service. */
  label: string
  via: UsageVia
  /**
   * The service stops using it once its project's staged changes are applied: the settings its next deploy runs
   * (its staged changes, else its applied settings) leave it out, or the service is staged for deletion and nothing
   * of it runs afterwards. Always true for `deployment`; for `applied`, when a staged edit or a staged delete
   * detaches it; for `staged`, only when the service is staged for deletion, so a service on its way out never
   * reads as joining. Like RouteUse's `removing`, for hostnames.
   */
  leaving: boolean
  /**
   * For a volume (volumeUsers): the service mounts the volume's folder, or a folder in it, as a host folder rather
   * than the volume. Its files are the volume's all the same.
   */
  hostFolder?: true
}

export interface Usage {
  /** By shared network slug, as settings name it: `data` for the Docker network `s-data`. */
  networks: Map<string, ResourceUse[]>
  /**
   * By project id: the services on the project's own network (`p-<project>`), those in bridge mode, which every one
   * is unless it uses the host's network.
   */
  projectNetworks: Map<string, ResourceUse[]>
  /**
   * By volume name, as mounts name them (`data`; the Docker volume is volumeName(`data`)). Volumes are server-wide,
   * so services of several projects can be listed for one.
   */
  volumes: Map<string, ResourceUse[]>
  /** By the path of a host folder (bind) mount's source, as Docker cleans it (cleanAbsPath): what volumeUsers reads. */
  hostFolders: Map<string, ResourceUse[]>
}

/**
 * Strict mode only: the settings or the current deployment of a service cannot be read, so it may use what is about
 * to be removed. The message names the service; routers pass it on to the user.
 */
export class UsageUnknownError extends Error {
  override name = 'UsageUnknownError'
}

const networksOf = (spec: ServiceSpec | null): string[] => spec?.networking.shared ?? []
/** The project network is a bridge-mode service's: networksFor puts it on `p-<project>`. */
const onProjectNetwork = (spec: ServiceSpec | null): boolean => spec?.networking.mode === 'bridge'

/**
 * The volumes a service was deployed with, by the names Docker has: those of its applied settings (their references
 * resolved with what is applied) and of its current deployment (as resolved when it was queued). A mount only staged
 * never held data.
 */
export function deployedVolumes(app: App, s: Service, resolve: MountResolver = mountResolver(app)): string[] {
  let live: ServiceSpec | null = null
  try {
    live = liveDeployment(app, s)?.spec ?? null
  } catch {
    // an unreadable deployment: its applied settings say what it mounts
  }
  return [...new Set([...mountedVolumes(resolve(s, s.spec, false)), ...mountedVolumes(live)])]
}

/** The volumes a spec mounts, by name. */
export const mountedVolumes = (spec: ServiceSpec | null): string[] =>
  (spec?.mounts ?? []).flatMap((m) => (m.type === 'volume' ? [m.volume] : []))

/** The host folders a spec mounts, by their cleaned path. */
const hostFoldersOf = (spec: ServiceSpec | null): string[] =>
  (spec?.mounts ?? []).flatMap((m) => (m.type === 'bind' ? [cleanAbsPath(m.source)] : []))

/**
 * Every service that uses each shared network, project network and volume, in the order services were created. The
 * lists of a network or volume nobody uses are missing, not empty.
 *
 * `strict`, before a removal: a service whose applied settings or current deployment cannot be read throws
 * UsageUnknownError, since it may be a user. Otherwise such a service is left out (unreadable settings, see
 * listAllServices) or listed by its settings alone (an unreadable deployment), so one broken row cannot break the
 * pages.
 */
export function usage(app: App, opts: { strict?: boolean } = {}): Usage {
  const strict = opts.strict ?? false
  let services: Service[]
  try {
    services = listAllServices(app, { strict })
  } catch (err) {
    throw new UsageUnknownError(err instanceof Error ? err.message : String(err), { cause: err })
  }
  // mounts whose volume names or paths have references are told by what they resolve to (projects are read then)
  const resolve = mountResolver(app)
  // slugs only: reading the whole project would open its shared variables, which nothing here needs
  const projectSlugs = new Map(
    app.db.all<{ id: string; slug: string }>('SELECT id, slug FROM projects').map((p) => [p.id, p.slug]),
  )
  const found: Usage = {
    networks: new Map(),
    projectNetworks: new Map(),
    volumes: new Map(),
    hostFolders: new Map(),
  }
  for (const s of services) {
    const projectSlug = projectSlugs.get(s.projectId)
    if (projectSlug === undefined) continue
    const label = `${projectSlug}/${s.slug}`
    let live: ServiceSpec | null = null
    try {
      live = liveDeployment(app, s)?.spec ?? null
    } catch {
      if (strict)
        throw new UsageUnknownError(
          `The current deployment of ${label} cannot be read, so Space station cannot tell what it uses`,
        )
    }
    // what runs once the staged changes are applied: nothing after a staged delete, whose apply drops the draft
    const next = s.pendingDelete ? null : resolve(s, s.draft ?? s.spec, true)
    // the live deployment's are as it resolved them when queued (deploymentSpec)
    const appliedSpec = resolve(s, s.spec, false)
    const draftSpec = resolve(s, s.draft, true)
    const kinds: [Map<string, ResourceUse[]>, (spec: ServiceSpec | null) => string[]][] = [
      [found.networks, networksOf],
      [found.projectNetworks, (spec) => (onProjectNetwork(spec) ? [s.projectId] : [])],
      [found.volumes, mountedVolumes],
      [found.hostFolders, hostFoldersOf],
    ]
    for (const [map, of] of kinds) {
      const applied = new Set(of(appliedSpec))
      const staged = new Set(of(draftSpec))
      const current = new Set(of(live))
      const after = new Set(of(next))
      for (const key of new Set([...applied, ...staged, ...current])) {
        const use: ResourceUse = {
          serviceId: s.id,
          projectId: s.projectId,
          projectSlug,
          serviceSlug: s.slug,
          label,
          via: applied.has(key) ? 'applied' : staged.has(key) ? 'staged' : 'deployment',
          leaving: !after.has(key),
        }
        const list = map.get(key)
        if (list) list.push(use)
        else map.set(key, [use])
      }
    }
  }
  return found
}

/**
 * The services that use a volume: those that mount it, then those with a host folder mount of its folder or of a
 * folder inside it (marked `hostFolder`), each service once. `folders` are the paths of the volume's folder
 * (volumeFolders in core/volume-storage.ts); none when Space station cannot tell where Docker sees it.
 */
export function volumeUsers(
  u: Pick<Usage, 'volumes' | 'hostFolders'>,
  volume: string,
  folders: readonly string[],
): ResourceUse[] {
  const out = [...(u.volumes.get(volume) ?? [])]
  const listed = new Set(out.map((use) => use.serviceId))
  for (const [path, uses] of u.hostFolders) {
    if (!folders.some((f) => isInFolder(path, f))) continue
    for (const use of uses) {
      if (listed.has(use.serviceId)) continue
      listed.add(use.serviceId)
      out.push({ ...use, hostFolder: true })
    }
  }
  return out
}

/** A user of a volume as the messages name it: `shop/db`, `shop/files (host folder)`. */
export const volumeUserLabel = (u: ResourceUse): string =>
  u.hostFolder ? `${u.label} (host folder)` : u.label

/**
 * Why a volume that a delete with volumes would remove must stay, in the words deleteService and the project delete
 * report it in (`used by blog/pg`), or null when nothing keeps it. `users` is volumeUsers of usage(app, { strict: true
 * }) without the services being deleted (null: a service's settings could not be read, so it may use the volume).
 */
export function volumeKeptBecause(users: readonly ResourceUse[] | null): string | null {
  if (!users) return "another service's settings cannot be read"
  return users.length ? `used by ${users.map(volumeUserLabel).join(', ')}` : null
}
