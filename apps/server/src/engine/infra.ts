import { existsSync, mkdirSync } from 'node:fs'
import { IN_PROGRESS_DEPLOYMENT, isInFolder, type ServiceSpec } from '@space-station/shared'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import {
  EDGE_NETWORK,
  INTERNAL_NETWORK,
  isNamesNetwork,
  projectNamesNetwork,
  projectNetwork,
  sharedNamesNetwork,
  volumeName,
} from '#/core/naming.ts'
import type { DeploymentRow, Project } from '#/core/records.ts'
import { mountedVolumes } from '#/core/usage.ts'
import {
  boundElsewhereProblem,
  checkedStorage,
  type DockerVolumeInfo,
  desktopPath,
  foreignVolumeProblem,
  hostDataDir,
  hostVolumeDir,
  isBoundTo,
  isOwnVolume,
  StorageError,
  volumeDir,
} from '#/core/volume-storage.ts'
import { dockerErrorMessage, isConflict, isNotFound } from '#/docker/client.ts'
import { baseLabels, isOurs, LABEL } from '#/docker/labels.ts'
import { withNetworkLocks, withVolumeLocks } from './locks.ts'
import { createSettingsFor, type NetworkCreateSettings, pairedNetwork, settingsLabels } from './networks.ts'
import { NAMES_PRIORITY, namesNetworksFor, networksFor } from './spec-to-container.ts'

/** Whether the panel's network exists. Throws when a same-named network exists that the panel did not create. */
async function hasOwnNetwork(app: App, name: string): Promise<boolean> {
  const { docker } = app.docker.get()
  try {
    const info = (await docker.getNetwork(name).inspect()) as { Labels?: Record<string, string> }
    if (!isOurs(info.Labels, app.instanceId))
      throw new Error(
        `A Docker network named ${name} already exists and was not created by this Space station. Rename or remove it.`,
      )
    return true
  } catch (err) {
    if (isNotFound(err)) return false
    throw err
  }
}

/**
 * Docker's create options for a network of Space station: a labelled, attachable bridge, internal when it is a names
 * network or its settings say so, with IPAM only when a subnet is set. ensureNetwork and a recreate
 * (engine/network-recreate.ts) both create networks with it, so a recreated network is made as a deploy makes one.
 */
export function networkCreateOptions(
  name: string,
  settings: Pick<NetworkCreateSettings, 'ipam' | 'internal'>,
  labels: Record<string, string>,
): Docker.NetworkCreateOptions {
  return {
    Name: name,
    Driver: 'bridge',
    Attachable: true,
    Internal: isNamesNetwork(name) || settings.internal,
    CheckDuplicate: true,
    ...(settings.ipam ? { IPAM: { Driver: 'default', Config: [settings.ipam] } } : {}),
    Labels: labels,
  }
}

/**
 * Creates a labelled bridge network unless it exists. Refuses to adopt a same-named network the panel did not
 * create. A names network is internal: Docker gives its containers no route out through it, so it never carries a
 * container's outside traffic; a shared network is internal too when its settings say so. The addresses come from the
 * network's settings (createSettingsFor in engine/networks.ts): Docker's IPAM options are passed only when a subnet is
 * set, so a network without settings is created as before they existed, with addresses Docker picks. A network that
 * exists is used as it is, whatever its settings say now: only recreating it changes its addresses. Nor does a
 * network get new addresses while the other network of its pair keeps old ones.
 *
 * It holds the locks (withNetworkLocks) of the network and of the other network of its pair from the check to the
 * create, so a change of the settings never lands in between (the network is created either with the settings before
 * it or with those after), and the other network is not created meanwhile.
 */
export async function ensureNetwork(
  app: App,
  name: string,
  extraLabels: Record<string, string> = {},
): Promise<void> {
  const pair = pairedNetwork(name)
  await withNetworkLocks(pair ? [name, pair] : [name], async () => {
    if (await hasOwnNetwork(app, name)) return
    const settings = await createSettingsFor(app, name)
    const { docker } = app.docker.get()
    try {
      await docker.createNetwork(
        networkCreateOptions(
          name,
          settings,
          settingsLabels(
            { ...baseLabels(app.instanceId, 'network'), [LABEL.network]: name, ...extraLabels },
            settings.ipam,
          ),
        ),
      )
    } catch (err) {
      // the lock keeps this process's deploys apart; one made since the check is used when it is ours (hasOwnNetwork
      // refuses a same-named network someone else made)
      if (isConflict(err) && (await hasOwnNetwork(app, name))) return
      // Docker refuses addresses another network has: say where they are set
      if (settings.ipam)
        throw new Error(
          `Cannot create the network ${name} with the addresses ${settings.ipam.Subnet}: ${dockerErrorMessage(err)}. Change the subnet in ${name.startsWith('p-') ? "the project's settings" : 'its settings on the Networks page'}.`,
          { cause: err },
        )
      throw err
    }
  })
}

/**
 * Removes the networks of a deleted project (its project and names networks), so a later project with the same slug
 * starts from new ones. Only networks this install created for the project, and only while no container is on them,
 * not even a stopped one: it would fail to start without them. Shared networks belong to their own records. Never
 * throws: a network it cannot or may not remove is logged and kept.
 */
export async function removeProjectNetworks(app: App, project: Pick<Project, 'slug'>): Promise<void> {
  let docker: Docker
  try {
    docker = app.docker.get().docker
  } catch (err) {
    app.log.warn({ err, project: project.slug }, 'kept the networks of the deleted project')
    return
  }
  for (const name of [projectNetwork(project.slug), projectNamesNetwork(project.slug)]) {
    try {
      const net = docker.getNetwork(name)
      const info = (await net.inspect()) as {
        Labels?: Record<string, string> | null
        Containers?: Record<string, unknown> | null
      }
      if (!isOurs(info.Labels, app.instanceId) || info.Labels?.[LABEL.project] !== project.slug) {
        app.log.warn({ network: name }, 'kept a network Space station did not create for this project')
        continue
      }
      // Containers lists running ones only; the filter also finds those that are stopped or never started
      const attached =
        Object.keys(info.Containers ?? {}).length ||
        (await docker.listContainers({ all: true, filters: { network: [name] } })).length
      if (attached) {
        app.log.warn({ network: name }, 'kept the network of the deleted project: containers are on it')
        continue
      }
      await net.remove()
    } catch (err) {
      if (!isNotFound(err))
        app.log.warn({ err, network: name }, 'cannot remove the network of the deleted project')
    }
  }
}

/** `project/service` of a service, or its id once it is gone. */
export function serviceLabel(app: App, serviceId: string): string {
  const row = app.db.get<{ p: string; s: string }>(
    'SELECT p.slug AS p, s.slug AS s FROM services s JOIN projects p ON p.id = s.project_id WHERE s.id = :id',
    { id: serviceId },
  )
  return row ? `${row.p}/${row.s}` : serviceId
}

/**
 * The deployment of a service container of this install when it is one of the service's earlier deployments, stopped
 * and kept by retention: nothing starts it again (a rollback creates a new container). Otherwise why it must keep
 * what it uses: the current container of its service (stopped or not), a deployment in progress, or one the database
 * does not know (after a restore of an older database it may be what serves the service now).
 */
export function retainedContainer(
  app: App,
  serviceId: string,
  containerId: string,
  name = containerId.slice(0, 12),
): DeploymentRow | string {
  const who = serviceLabel(app, serviceId)
  const d = app.db.get<DeploymentRow>(
    'SELECT * FROM deployments WHERE service_id = :s AND container_id = :c ORDER BY seq DESC LIMIT 1',
    { s: serviceId, c: containerId },
  )
  if (!d) return `the container ${name} of ${who}, of a deployment Space station does not know`
  const active = app.db.get<{ a: string | null }>(
    'SELECT active_deployment_id AS a FROM services WHERE id = :s',
    {
      s: serviceId,
    },
  )?.a
  if (d.id === active || d.status === 'active')
    return `the current container of ${who} (deployment #${d.seq})`
  if (IN_PROGRESS_DEPLOYMENT.has(d.status)) return `deployment #${d.seq} of ${who}, which is in progress`
  return d
}

/** A container of an earlier deployment of a service (see retainedContainer). */
export interface RetainedContainer {
  serviceId: string
  containerId: string
  deployment: DeploymentRow
}

/**
 * The containers (stopped ones too) that use a volume or are on a network, sorted out: those of services' earlier
 * deployments (`retained`), and what each of the others is (`blocking`): the current container of a service, a
 * deployment in progress or unknown, or a container the panel did not create for a service. Docker refuses to delete
 * a volume any container references; it deletes a network stopped containers are on, and they cannot start again.
 * The panel's probe helpers are left out (removeStaleHelpers takes care of them).
 */
export async function containersUsing(
  app: App,
  docker: Docker,
  filter: { volume: string } | { network: string },
): Promise<{ blocking: string[]; retained: RetainedContainer[] }> {
  const list = await docker.listContainers({
    all: true,
    filters: 'volume' in filter ? { volume: [filter.volume] } : { network: [filter.network] },
  })
  return sortOut(app, list)
}

/**
 * The containers (stopped ones too) with a host folder (bind) mount of one of `folders` or of anything inside one,
 * sorted out as containersUsing does: a volume's folder is a folder of the server, which the host folder field offers
 * like any other, and Docker's volume filter matches a bind mount by its exact source only, never one of a folder
 * inside. `folders` as Docker sees them (volumeFolders); Docker Desktop's /host_mnt prefix is taken off the sources.
 * A stopped container of a service's earlier deployment is `retained`, not blocking: nothing starts it again (a
 * rollback creates a new container), so a folder that goes from under it harms nothing.
 */
export async function containersBinding(
  app: App,
  docker: Docker,
  folders: readonly string[],
): Promise<{ blocking: string[]; retained: RetainedContainer[] }> {
  const inside = (source: string) => folders.some((f) => isInFolder(desktopPath(source), f))
  const list = await docker.listContainers({ all: true })
  return sortOut(
    app,
    list.filter((c) => (c.Mounts ?? []).some((m) => m.Type === 'bind' && !!m.Source && inside(m.Source))),
  )
}

/** containersUsing's sorting out of the containers found. */
function sortOut(
  app: App,
  list: Docker.ContainerInfo[],
): { blocking: string[]; retained: RetainedContainer[] } {
  const blocking: string[] = []
  const retained: RetainedContainer[] = []
  for (const c of list) {
    const name = c.Names?.[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12)
    const ours = isOurs(c.Labels, app.instanceId)
    if (ours && c.Labels[LABEL.role] === 'probe') continue
    const serviceId = c.Labels?.[LABEL.serviceId]
    if (!ours || c.Labels[LABEL.role] !== 'service' || !serviceId) {
      blocking.push(`the container ${name}, which Space station did not create for a service`)
      continue
    }
    const r = retainedContainer(app, serviceId, c.Id, name)
    if (typeof r === 'string') blocking.push(r)
    else retained.push({ serviceId, containerId: c.Id, deployment: r })
  }
  return { blocking, retained }
}

/**
 * A volume Space station cannot use or delete as it is: not its own, pointing at another folder, used by strangers,
 * or (for a delete) being downloaded. `reason` says why in a few words, for the list of volumes a service delete kept
 * ("kept data (not created by Space station)").
 */
export class VolumeRefusedError extends Error {
  override name = 'VolumeRefusedError'
  readonly reason: string

  constructor(message: string, reason: string) {
    super(message)
    this.reason = reason
  }
}

/**
 * Whether the volume's Docker volume exists, as this install made it: labelled by it for that volume, and a `local`
 * volume bound to the volume's folder (`device`). Throws VolumeRefusedError for a same-named volume this install did
 * not create (another install with the same prefix, someone's own), for one of its own that points at another folder
 * (the data folder moved, say: mounting it would show other files than the folder Space station shows), and while
 * containers other than Space station's service containers use it: Space station never mounts, and so never later
 * deletes, someone else's data. Services of any project may share a volume; Space station's own helpers (backups, the
 * storage check) bind-mount its folder rather than the Docker volume, so none of them is among its users. The Volumes
 * page shows the first two refusals beforehand, with the same messages (core/volume-list.ts: `taken`, `elsewhere`).
 */
async function hasOwnVolume(app: App, volume: string, device: string): Promise<boolean> {
  const { docker } = app.docker.get()
  const name = volumeName(volume)
  let info: DockerVolumeInfo
  try {
    info = await docker.getVolume(name).inspect()
  } catch (err) {
    if (isNotFound(err)) return false
    throw err
  }
  if (!isOwnVolume(info, app.instanceId, volume))
    throw new VolumeRefusedError(foreignVolumeProblem(name), 'not created by Space station')
  if (!isBoundTo(info, device))
    throw new VolumeRefusedError(boundElsewhereProblem(name, info, device), 'bound to another folder')
  const users = await docker.listContainers({ all: true, filters: { volume: [name] } })
  const foreign = users.filter((c) => !isOurs(c.Labels, app.instanceId) || c.Labels[LABEL.role] !== 'service')
  if (foreign.length) {
    const names = foreign.map((c) => c.Names?.[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12)).join(', ')
    throw new VolumeRefusedError(
      `The Docker volume ${name} is used by containers Space station did not create (${names}). Use another volume name, or remove those containers.`,
      'used by containers Space station did not create',
    )
  }
  return true
}

/**
 * Makes sure a volume exists, bound to its folder `<data dir>/volumes/<volume>`; true when its Docker volume was
 * created now. A new one gets its folder (left empty, so Docker copies the image's files in when a container first
 * mounts it; an existing folder is adopted with what is in it), then a `local` Docker volume bound to the folder as
 * Docker sees it. Creating one needs the storage check to pass (checkedStorage), so a volume never binds to a path that
 * is not the folder Space station shows. An existing volume whose folder is gone is refused rather than given an empty
 * one: a database would start over without its data, e.g. while the disk with the data folder is not mounted. The
 * message says to put the files back or create the folder empty (which starts it over). Under the volume's lock
 * (withVolumeLocks), so a delete of it (Engine.removeVolume) is either done or not begun.
 */
export function ensureVolume(app: App, volume: string): Promise<boolean> {
  return withVolumeLocks([volume], () => ensureVolumeHeld(app, volume))
}

/**
 * A deploy's container create (`create`), under the locks of the volumes its spec mounts, after making sure once more
 * that each is there (ensureVolume, which the infrastructure step ran before): a volume deleted since (a delete with
 * volumes of another service that used it, which found this service not using it yet) is made again, empty, rather
 * than left for Docker to make as a plain volume of that name without a folder, which Space station would then
 * refuse as not its own. A delete waits until the container exists, and then finds it using the volume.
 */
export async function withServiceVolumes<T>(
  app: App,
  spec: ServiceSpec,
  log: (line: string) => void,
  create: () => Promise<T>,
): Promise<T> {
  const volumes = [...new Set(mountedVolumes(spec))]
  return withVolumeLocks(volumes, async () => {
    for (const volume of volumes)
      if (await ensureVolumeHeld(app, volume))
        log(`Created volume ${volume} (folder ${hostVolumeDir((await hostDataDir(app)).path, volume)})`)
    return create()
  })
}

/** ensureVolume for a caller that holds the volume's lock. */
async function ensureVolumeHeld(app: App, volume: string): Promise<boolean> {
  const dir = volumeDir(app, volume)
  const device = hostVolumeDir((await hostDataDir(app)).path, volume)
  if (await hasOwnVolume(app, volume, device)) {
    // named as the server has it: that is where the files go back. An empty folder is enough to start over: Docker
    // copies the image's files into it on the next mount
    if (!existsSync(dir))
      throw new VolumeRefusedError(
        `The folder of volume ${volume} (${device}) is missing. Put its files back, or create it empty to start the volume over.`,
        'its folder is missing',
      )
    return false
  }
  const storage = await checkedStorage(app)
  if (storage.error) throw new StorageError(storage.error)
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  const { docker } = app.docker.get()
  await docker.createVolume({
    Name: volumeName(volume),
    Driver: 'local',
    DriverOpts: { type: 'none', o: 'bind', device },
    Labels: { ...baseLabels(app.instanceId, 'volume'), [LABEL.volume]: volume },
  })
  // Docker hands back an existing volume of that name instead of failing (one made in the meantime by a deploy of
  // another service, or by someone else), so check again whose it is and where it points
  if (!(await hasOwnVolume(app, volume, device)))
    throw new Error(`The Docker volume ${volumeName(volume)} is missing after it was created`)
  return true
}

export async function ensureServiceInfra(
  app: App,
  projectSlug: string,
  serviceSlug: string,
  spec: ServiceSpec,
  log: (line: string) => void,
): Promise<void> {
  for (const net of networksFor(spec, projectSlug, serviceSlug).keys()) {
    await ensureNetwork(
      app,
      net,
      net === EDGE_NETWORK || net === INTERNAL_NETWORK ? {} : { [LABEL.project]: projectSlug },
    )
  }
  for (const m of spec.mounts) {
    if (m.type !== 'volume') continue
    if (await ensureVolume(app, m.volume))
      log(`Created volume ${m.volume} (folder ${hostVolumeDir((await hostDataDir(app)).path, m.volume)})`)
  }
}

/** What syncNames changed, and what it could not change (`<network>: <reason>`). */
export interface NamesSync {
  joined: string[]
  left: string[]
  failed: string[]
}

/** Whether the container is on the network of that name as Docker has it now (not on an earlier one of the name). */
async function onNetworkNow(docker: Docker, containerId: string, net: string): Promise<boolean> {
  try {
    const [c, n] = await Promise.all([
      docker.getContainer(containerId).inspect(),
      docker.getNetwork(net).inspect(),
    ])
    return !!n.Id && c.NetworkSettings?.Networks?.[net]?.NetworkID === n.Id
  } catch {
    return false
  }
}

/**
 * Puts a service container on exactly the names networks it should be on: those of its service (namesNetworksFor)
 * when it is the active container, none (`active` null) otherwise. It joins with the private names as aliases and
 * GwPriority NAMES_PRIORITY, creating a missing names network, and leaves names networks only. A stopped container
 * gets the change when it starts. Never throws: a container it cannot put on a names network still has its names on
 * the project and shared networks, where they still answer, only without the names networks' priority: during a
 * start-first deploy, the starting container answers for the same names there too.
 * The names network of a shared network the panel has no record of (no row on the Networks page: one deleted since
 * the spec was deployed, say) is neither made again nor joined, but reported, whichever deploy, update or startup
 * step asks.
 */
export async function syncNames(
  app: App,
  containerId: string,
  active: { spec: ServiceSpec; projectSlug: string; serviceSlug: string } | null,
): Promise<NamesSync> {
  const out: NamesSync = { joined: [], left: [], failed: [] }
  const desired = active
    ? namesNetworksFor(active.spec, active.projectSlug, active.serviceSlug)
    : new Map<string, string[]>()
  let deleted: Map<string, string>
  let docker: Docker
  let current: string[]
  try {
    const shared = active?.spec.networking.shared ?? []
    const known = new Set(
      shared.length ? app.db.all<{ slug: string }>('SELECT slug FROM networks').map((n) => n.slug) : [],
    )
    deleted = new Map(
      shared.filter((slug) => !known.has(slug)).map((slug) => [sharedNamesNetwork(slug), slug]),
    )
    docker = app.docker.get().docker
    current = Object.keys((await docker.getContainer(containerId).inspect()).NetworkSettings?.Networks ?? {})
  } catch (err) {
    // a container that is gone is on no network
    if (!isNotFound(err)) out.failed.push(`names networks: ${dockerErrorMessage(err)}`)
    return out
  }
  for (const [net, aliases] of desired) {
    if (current.includes(net)) continue
    const slug = deleted.get(net)
    if (slug !== undefined) {
      out.failed.push(`${net}: the shared network ${slug} no longer exists`)
      continue
    }
    try {
      await ensureNetwork(app, net, active ? { [LABEL.project]: active.projectSlug } : {})
      await docker.getNetwork(net).connect({
        Container: containerId,
        // dockerode's types predate GwPriority (API 1.48)
        EndpointConfig: { Aliases: aliases, GwPriority: NAMES_PRIORITY } as Docker.EndpointSettings,
      })
      out.joined.push(net)
    } catch (err) {
      // ensureNetwork waits while a network recreate holds the network's lock (engine/network-recreate.ts, at start
      // too): one that put the container back on it meanwhile, with its aliases, leaves nothing to do
      if (await onNetworkNow(docker, containerId, net)) continue
      out.failed.push(`${net}: ${dockerErrorMessage(err)}`)
    }
  }
  for (const net of current) {
    if (!isNamesNetwork(net) || desired.has(net)) continue
    try {
      await docker.getNetwork(net).disconnect({ Container: containerId, Force: false })
      out.left.push(net)
    } catch (err) {
      if (!isNotFound(err)) out.failed.push(`${net}: ${dockerErrorMessage(err)}`)
    }
  }
  return out
}
