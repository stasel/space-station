import { IN_PROGRESS_DEPLOYMENT, type ServiceSpec } from '@space-station/shared'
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
import { dockerErrorMessage, isConflict, isNotFound } from '#/docker/client.ts'
import { baseLabels, isOurs, LABEL } from '#/docker/labels.ts'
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
 * Creates a labelled bridge network unless it exists. Refuses to adopt a same-named network the panel did not
 * create. A names network is internal: it has no gateway, so it never carries a container's outside traffic.
 */
export async function ensureNetwork(
  app: App,
  name: string,
  extraLabels: Record<string, string> = {},
): Promise<void> {
  if (await hasOwnNetwork(app, name)) return
  const { docker } = app.docker.get()
  try {
    await docker.createNetwork({
      Name: name,
      Driver: 'bridge',
      Attachable: true,
      Internal: isNamesNetwork(name),
      CheckDuplicate: true,
      Labels: { ...baseLabels(app.instanceId, 'network'), [LABEL.network]: name, ...extraLabels },
    })
  } catch (err) {
    // Deployments of one project run side by side, so two of them can both find its network missing: the one whose
    // create comes second gets a conflict, and uses the network the other one made.
    if (!isConflict(err) || !(await hasOwnNetwork(app, name))) throw err
  }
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
 * Whether the project's volume exists. Throws when a same-named volume exists that this panel did not create for
 * that project and volume (e.g. a docker compose volume, which is named the same way), or when containers the panel
 * does not run for the project use it: the panel never mounts, and so never later deletes, someone else's data.
 */
async function hasOwnVolume(app: App, projectSlug: string, volume: string): Promise<boolean> {
  const { docker } = app.docker.get()
  const name = volumeName(projectSlug, volume)
  let labels: Record<string, string> | undefined
  try {
    const info = (await docker.getVolume(name).inspect()) as { Labels?: Record<string, string> | null }
    labels = info.Labels ?? undefined
  } catch (err) {
    if (isNotFound(err)) return false
    throw err
  }
  if (
    !isOurs(labels, app.instanceId) ||
    labels?.[LABEL.project] !== projectSlug ||
    labels[LABEL.volume] !== volume
  )
    throw new Error(
      `A Docker volume named ${name} already exists and was not created by this Space station. Rename the volume in the service settings, or remove the existing volume.`,
    )
  // the project's own services may share a volume, and the panel's backup probes read it
  const users = await docker.listContainers({ all: true, filters: { volume: [name] } })
  const foreign = users.filter(
    (c) =>
      !isOurs(c.Labels, app.instanceId) ||
      (c.Labels[LABEL.project] !== projectSlug && c.Labels[LABEL.role] !== 'probe'),
  )
  if (foreign.length) {
    const names = foreign.map((c) => c.Names?.[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12)).join(', ')
    throw new Error(
      `The Docker volume ${name} is used by containers Space station does not run for this project (${names}). Rename the volume in the service settings, or remove those containers.`,
    )
  }
  return true
}

/** Creates the project's labelled volume unless it exists; true when it was created now. */
export async function ensureVolume(app: App, projectSlug: string, volume: string): Promise<boolean> {
  if (await hasOwnVolume(app, projectSlug, volume)) return false
  const { docker } = app.docker.get()
  await docker.createVolume({
    Name: volumeName(projectSlug, volume),
    Labels: { ...baseLabels(app.instanceId, 'volume'), [LABEL.project]: projectSlug, [LABEL.volume]: volume },
  })
  // Docker hands back an existing volume of that name instead of failing (one made in the meantime by a deploy of a
  // sibling service, or by someone else), so check again whose it is
  if (!(await hasOwnVolume(app, projectSlug, volume)))
    throw new Error(`The Docker volume ${volumeName(projectSlug, volume)} is missing after it was created`)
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
    if (await ensureVolume(app, projectSlug, m.volume))
      log(`Created volume ${volumeName(projectSlug, m.volume)}`)
  }
}

/** What syncNames changed, and what it could not change (`<network>: <reason>`). */
export interface NamesSync {
  joined: string[]
  left: string[]
  failed: string[]
}

/**
 * Puts a service container on exactly the names networks it should be on: those of its service (namesNetworksFor)
 * when it is the active container, none (`active` null) otherwise. It joins with the private names as aliases and
 * GwPriority NAMES_PRIORITY, creating a missing names network, and leaves names networks only. A stopped container
 * gets the change when it starts. Never throws: a container it cannot put on a names network still has the names
 * on the project and shared networks, where they answer as before the names networks existed.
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
