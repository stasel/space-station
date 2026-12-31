/**
 * Recreating a network pair with its stored address settings. Docker cannot change the addresses of a network it
 * has, so a change saved once the networks exist stays pending (engine/networks.ts: the state reads "differs from
 * Docker") until the user confirms this. It takes every container off the network (`p-<project>`, `s-<network>`) and
 * its private-names twin (`…_names`), removes both, creates both again with the settings (networkSettingsFor: the
 * lower half of the block for the network, the upper half for the twin) and puts each container back with its
 * aliases, in place: no container is stopped, started or created, so their ids and start times stay. Each container
 * loses the networks for a moment and gets new addresses there; open connections over them drop. Docker moves its
 * port mappings to the new address (Docker Desktop's own forward on the Mac does not follow until the container
 * restarts: the Docker test checks the ports from Docker's side). A stopped container is reconnected too, so it
 * starts on the new networks. A recreate stops nothing, but a restart of the host or of Docker in the middle of one
 * does, and Docker cannot start a container again while a network of it is missing: once the networks are back, a
 * container that ran when the recreate began is started again when it is its service's active one and the service
 * should run (startAgain).
 *
 * The containers are reconnected as a deploy connects them (spec-to-container.ts): their aliases from networksFor
 * (the network) and namesNetworksFor (the twin) for the spec of their deployment, Docker's own list when that spec
 * does not name the network (a container of a service that left it); no endpoint priority on the network, the twin's
 * NAMES_PRIORITY on the twin. So the default route stays where it was: Docker picks it by priority, then by network
 * name, not by the order the networks were joined in.
 *
 * Locks, in the order engine/locks.ts gives: the project locks (the project of a project network; for a shared
 * network every project whose services use it or have a container on it), the locks of those services
 * (Engine.exclusive, refused at once while one is busy, rather than waiting behind a deploy), then the network locks of
 * both networks and the settings key, so no deploy, action, settings save or ensureNetwork crosses it. Nothing inside
 * calls ensureNetwork or syncNames, which take the network locks again.
 *
 * Refused, with nothing changed: when either network was not created by this install, when a container on either was
 * not (Space station never disconnects one), when a service on it is busy or a container of it is paused or
 * restarting, when the stored settings have errors (checkNetworkProblems: another network took the block since the
 * save, say), when a recreate of them is running, and when there is nothing to recreate (neither network exists yet,
 * or both match the settings). recreatePreview gives the same reasons beforehand, with the containers a recreate would
 * touch (those of a recreate that did not finish that are off the networks now included).
 *
 * A marker row (`network_recreates`, written before anything changes) holds what it takes to finish or undo the
 * recreate: both networks as Docker had them, what they are recreated with, and the containers with their aliases
 * and whether each ran.
 * When Docker refuses the new networks (another network took the block meanwhile) or a container cannot join them,
 * both are recreated as Docker had them and every container put back: the stored settings stay what the user asked
 * for, and the state reads "differs from Docker" again. When putting them back fails too (Docker went away), the
 * marker stays, set to go forward: resumeNetworkRecreates, at the next start, finishes it (as it finishes a recreate
 * that a stop cut short), or rolls it back when that fails, and Recreate network does the same now; both apply the
 * settings saved by then. The networks Space station creates carry the addresses they were given as labels
 * (settingsLabels), so settings that leave them to Docker again still differ from Docker. While a marker
 * nothing works on is left, the networks' report says so (unfinishedRecreate); while a run works on one, it says
 * "being recreated" (recreating, engine/networks.ts markRecreating) and a recreate is refused.
 */
import { type NetworkSettings, type SubnetHalves, settingsHalves } from '@space-station/shared'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { isNamesNetwork } from '#/core/naming.ts'
import { deploymentSpec, getDeployment, serviceLabel } from '#/core/records.ts'
import { usage } from '#/core/usage.ts'
import { audit } from '#/db/audit.ts'
import { dockerErrorMessage, isNotFound } from '#/docker/client.ts'
import { isOurs, LABEL } from '#/docker/labels.ts'
import { ServicesBusyError } from './engine.ts'
import { networkCreateOptions } from './infra.ts'
import { withNetworkLocks, withProjectLocks } from './locks.ts'
import {
  checkNetworkProblems,
  cleanCidr,
  type DockerNetworkInfo,
  dockerErrorText,
  dockerNamesOf,
  ipv4Config,
  isRecreating,
  listDockerNetworks,
  markRecreating,
  type NetworkState,
  type NetworkTarget,
  networkSettingsFor,
  networkState,
  pairedNetwork,
  SAVES,
  settingsLabels,
  storedNetworkSettings,
} from './networks.ts'
import { NAMES_PRIORITY, namesNetworksFor, networksFor } from './spec-to-container.ts'

/** A recreate refused or failed; the message says why (each reason on a line of its own) and what is left. */
export class RecreateError extends Error {
  override name = 'RecreateError'
  readonly code: 'BAD_REQUEST' | 'NOT_FOUND' | 'PRECONDITION_FAILED'

  constructor(message: string, code: RecreateError['code'] = 'BAD_REQUEST') {
    super(message)
    this.code = code
  }
}

/** A network as a recreate removes or creates it. */
export interface NetworkShape {
  name: string
  /** Docker's id of the network as it was, for one that existed before; null for one a recreate creates. */
  id: string | null
  ipam: { Subnet: string; Gateway?: string; IPRange?: string } | null
  internal: boolean
  labels: Record<string, string>
}

/** A container taken off the networks, with its aliases on each of the two it was on. */
export interface RecreatedContainer {
  id: string
  name: string
  networks: Record<string, string[]>
  /**
   * It ran when the recreate began (the first try of one that did not finish). Once the networks are back, such a
   * container that is stopped is started again when its service should run (startAgain): a restart of the host or of
   * Docker in the middle of a recreate stops it, and Docker cannot start it again while a network of it is missing.
   */
  running: boolean
}

type Phase = 'forward' | 'rollback'

/** A recreate in progress, as its marker row holds it. */
export interface RecreateMarker {
  /** The pair's network (`p-shop`); the twin is `<network>_names`. */
  network: string
  names: string
  /** forward: creating the new networks; rollback: putting the old ones back. */
  phase: Phase
  /** Both networks as Docker had them before the first attempt; one that did not exist is left out. */
  old: NetworkShape[]
  /** What they are recreated with: both, always. */
  new: NetworkShape[]
  containers: RecreatedContainer[]
  /** Who asked, for the audit entry of a recreate finished at the next start. */
  actor: string
  startedAt: number
}

// ── the marker ───────────────────────────────────────────────────────────────

interface MarkerRow {
  network: string
  phase: Phase
  old: string
  new: string
  containers: string
  actor: string
  started_at: number
}

function toMarker(r: MarkerRow): RecreateMarker {
  return {
    network: r.network,
    names: pairedNetwork(r.network) ?? `${r.network}_names`,
    phase: r.phase,
    old: JSON.parse(r.old) as NetworkShape[],
    new: JSON.parse(r.new) as NetworkShape[],
    containers: JSON.parse(r.containers) as RecreatedContainer[],
    actor: r.actor,
    startedAt: r.started_at,
  }
}

function readMarker(app: App, network: string): RecreateMarker | null {
  const row = app.db.get<MarkerRow>('SELECT * FROM network_recreates WHERE network = :n', { n: network })
  return row ? toMarker(row) : null
}

function writeMarker(app: App, m: RecreateMarker): void {
  app.db.run(
    `INSERT INTO network_recreates (network, phase, old, new, containers, actor, started_at)
     VALUES (:network, :phase, :old, :new, :containers, :actor, :t)
     ON CONFLICT (network) DO UPDATE SET phase = excluded.phase, old = excluded.old, new = excluded.new,
       containers = excluded.containers, actor = excluded.actor, started_at = excluded.started_at`,
    {
      network: m.network,
      phase: m.phase,
      old: JSON.stringify(m.old),
      new: JSON.stringify(m.new),
      containers: JSON.stringify(m.containers),
      actor: m.actor,
      t: m.startedAt,
    },
  )
}

const clearMarker = (app: App, network: string): void => {
  app.db.run('DELETE FROM network_recreates WHERE network = :n', { n: network })
}

/**
 * Drops the marker of a recreate that did not finish, for a network whose record is deleted (a shared network, a
 * project): its networks are removed or left alone with it, and the next start must not create them again.
 */
export function forgetNetworkRecreate(app: App, network: string): void {
  clearMarker(app, network)
}

// ── Docker's side ────────────────────────────────────────────────────────────

/** A network as Docker inspects it, the parts used here. */
type InspectedNetwork = DockerNetworkInfo & { Id: string }

async function inspectNetwork(docker: Docker, name: string): Promise<InspectedNetwork | null> {
  try {
    return (await docker.getNetwork(name).inspect()) as InspectedNetwork
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
}

/** The network as Docker has it, as a shape to create it again with. */
function shapeOf(name: string, info: InspectedNetwork): NetworkShape {
  const v4 = ipv4Config(info)
  const subnet = cleanCidr(v4?.Subnet)
  const ipRange = cleanCidr(v4?.IPRange)
  return {
    name,
    id: info.Id,
    ipam: subnet
      ? {
          Subnet: subnet,
          ...(v4?.Gateway ? { Gateway: v4.Gateway } : {}),
          ...(ipRange ? { IPRange: ipRange } : {}),
        }
      : null,
    internal: !!info.Internal,
    labels: { ...(info.Labels ?? {}) },
  }
}

/**
 * Whether a network Docker has is what `shape` asks for: any addresses, when it leaves them to Docker, but not those
 * earlier settings gave (the labels record them, settingsLabels), which networkState reports as differing too.
 */
function hasShape(info: DockerNetworkInfo, shape: NetworkShape): boolean {
  if (!!info.Internal !== (isNamesNetwork(shape.name) || shape.internal)) return false
  for (const label of [LABEL.subnet, LABEL.gateway])
    if ((info.Labels?.[label] ?? null) !== (shape.labels[label] ?? null)) return false
  const v4 = ipv4Config(info)
  if (!shape.ipam) return !cleanCidr(v4?.IPRange)
  return (
    cleanCidr(v4?.Subnet) === cleanCidr(shape.ipam.Subnet) &&
    (!shape.ipam.Gateway || v4?.Gateway === shape.ipam.Gateway) &&
    cleanCidr(v4?.IPRange) === cleanCidr(shape.ipam.IPRange)
  )
}

/** `10.20.0.0/25`, `Docker's choice internal`, `none` (it did not exist), for the audit log. */
const addressesText = (s: NetworkShape | undefined): string =>
  s
    ? `${s.ipam?.Subnet ?? "Docker's choice"}${s.internal && !isNamesNetwork(s.name) ? ' internal' : ''}`
    : 'none'

const containerName = (c: { Names?: string[]; Name?: string; Id: string }): string =>
  (c.Names?.[0] ?? c.Name ?? '').replace(/^\//, '') || c.Id.slice(0, 12)

/**
 * A container's aliases on `network`, as a deploy gives them: from networksFor or namesNetworksFor for the spec of
 * its deployment when that spec names the network, else the aliases Docker has for it (without the short id older
 * API versions list).
 */
function aliasesOn(app: App, info: Docker.ContainerInspectInfo, network: string): string[] {
  const labels = info.Config?.Labels ?? {}
  const project = labels[LABEL.project]
  const service = labels[LABEL.service]
  const d = labels[LABEL.role] === 'service' ? getDeployment(app, labels[LABEL.deployment] ?? '') : null
  if (d && project && service) {
    try {
      const spec = deploymentSpec(app, d)
      const nets = isNamesNetwork(network)
        ? namesNetworksFor(spec, project, service)
        : networksFor(spec, project, service)
      const aliases = nets.get(network)
      if (aliases) return aliases
    } catch {
      // an unreadable spec: Docker's own list below
    }
  }
  const own = info.Id.slice(0, 12)
  return ((info.NetworkSettings?.Networks?.[network]?.Aliases as string[] | null | undefined) ?? []).filter(
    (a) => a !== own,
  )
}

/** The container's entry in the marker: its aliases on each network of the pair it is on now. */
async function entryOf(
  app: App,
  docker: Docker,
  id: string,
  pair: readonly string[],
): Promise<RecreatedContainer | null> {
  let info: Docker.ContainerInspectInfo
  try {
    info = await docker.getContainer(id).inspect()
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
  const networks: Record<string, string[]> = {}
  for (const net of pair) if (info.NetworkSettings?.Networks?.[net]) networks[net] = aliasesOn(app, info, net)
  return { id: info.Id, name: containerName(info), networks, running: info.State?.Status === 'running' }
}

/**
 * Takes every container off `name`, forced (a stopped one too: Docker would remove the network from under it, and it
 * could not start again). Each must be this install's: one that is not stops the recreate. One of ours the marker
 * does not know yet (it joined since the plan) is added first, so it is put back too.
 */
async function emptyNetwork(
  app: App,
  docker: Docker,
  m: RecreateMarker,
  name: string,
  id: string,
): Promise<void> {
  const list = await docker.listContainers({ all: true, filters: { network: [name] } })
  for (const c of list) {
    if (!c.NetworkSettings?.Networks?.[name]) continue
    if (!isOurs(c.Labels, app.instanceId))
      throw new Error(
        `The container ${containerName(c)} joined ${name} and was not created by Space station, which never disconnects it`,
      )
    let entry = m.containers.find((x) => x.id === c.Id)
    if (!entry || !(name in entry.networks)) {
      const now = await entryOf(app, docker, c.Id, [m.network, m.names])
      if (now) {
        entry = entry ?? { ...now, networks: {} }
        if (!m.containers.includes(entry)) m.containers.push(entry)
        entry.networks = { ...now.networks, ...entry.networks }
        writeMarker(app, m)
      }
    }
    await docker
      .getNetwork(id)
      .disconnect({ Container: c.Id, Force: true })
      .catch((err) => {
        if (!isNotFound(err)) throw err
      })
  }
}

/**
 * Brings Docker's two networks to the marker's `new` shapes (forward) or `old` ones (rollback), from wherever a run
 * left them: a network that is not the one wanted is emptied and removed (going forward, the networks as they were
 * always are; going back, those as they were are kept), a missing one is created, and every container of the marker
 * that still exists is put back on the networks it was on, with its aliases. Going forward anything that fails throws,
 * so the caller rolls back. Going back, a container that cannot be put back is reported and the rest go on; when Docker
 * did not answer for one of them (a dropped connection, or it went away) this throws after the last, so the marker
 * stays and that container is put back later.
 */
async function converge(app: App, m: RecreateMarker, phase: Phase): Promise<string[]> {
  const { docker } = app.docker.get()
  const want = phase === 'forward' ? m.new : m.old
  const pair = [m.network, m.names]
  const live = new Map<string, string>()
  for (const name of pair) {
    const info = await inspectNetwork(docker, name)
    if (!info) continue
    if (!isOurs(info.Labels, app.instanceId))
      throw new Error(`${name} is a Docker network Space station did not create, which it never removes`)
    const target = want.find((n) => n.name === name)
    const oldId = m.old.find((n) => n.name === name)?.id
    const keep =
      !!target &&
      (phase === 'forward'
        ? info.Id !== oldId && hasShape(info, target)
        : info.Id === oldId || hasShape(info, target))
    if (keep) {
      live.set(name, info.Id)
      continue
    }
    await emptyNetwork(app, docker, m, name, info.Id)
    // by its id: never another network that took the name meanwhile
    await docker
      .getNetwork(info.Id)
      .remove()
      .catch((err) => {
        if (!isNotFound(err)) throw err
      })
  }
  for (const name of pair) {
    const target = want.find((n) => n.name === name)
    if (!target || live.has(name)) continue
    let created: Docker.Network
    try {
      created = await docker.createNetwork(networkCreateOptions(name, target, target.labels))
    } catch (err) {
      throw new Error(
        `Docker refused to create ${name}${target.ipam ? ` with the addresses ${target.ipam.Subnet}` : ''}: ${dockerErrorMessage(err)}`,
        { cause: err },
      )
    }
    live.set(name, created.id)
  }
  const failed: string[] = []
  /** Going back: the calls Docker did not answer. */
  const unanswered: Error[] = []
  const fail = (what: string, err: unknown) => {
    const e = new Error(`${what}: ${dockerErrorMessage(err)}`, { cause: err })
    if (phase === 'forward') throw e
    // only an answer from Docker has a statusCode; a lost connection has none
    if (typeof (err as { statusCode?: unknown } | null)?.statusCode !== 'number') unanswered.push(e)
    failed.push(e.message)
  }
  for (const c of m.containers) {
    let info: Docker.ContainerInspectInfo
    try {
      info = await docker.getContainer(c.id).inspect()
    } catch (err) {
      // removed meanwhile: nothing to put back
      if (!isNotFound(err)) fail(`Could not inspect ${c.name}`, err)
      continue
    }
    if (!isOurs(info.Config?.Labels, app.instanceId)) {
      failed.push(`${c.name}: not created by Space station`)
      continue
    }
    for (const [net, aliases] of Object.entries(c.networks)) {
      const id = live.get(net)
      // going back: a network that did not exist before has no containers to get back
      if (!id) continue
      const ep = info.NetworkSettings?.Networks?.[net]
      if (ep && (!ep.NetworkID || ep.NetworkID === id)) continue
      try {
        // a stopped container that still names the removed network: its entry is replaced
        if (ep?.NetworkID)
          await docker
            .getNetwork(ep.NetworkID)
            .disconnect({ Container: c.id, Force: true })
            .catch((err) => {
              if (!isNotFound(err)) throw err
            })
        await docker.getNetwork(id).connect({
          Container: c.id,
          // as spec-to-container.ts and syncNames connect them; dockerode's types predate GwPriority (API 1.48)
          EndpointConfig: (isNamesNetwork(net)
            ? { Aliases: aliases, GwPriority: NAMES_PRIORITY }
            : { Aliases: aliases }) as Docker.EndpointSettings,
        })
      } catch (err) {
        fail(`Could not connect ${c.name} to ${net}`, err)
      }
    }
  }
  // the first says enough: with Docker gone, every container's call fails the same way
  if (unanswered[0]) throw unanswered[0]
  return failed
}

/** How a run of the marker ended: applied, or put back as it was because of `error`. */
interface Driven {
  applied: boolean
  error: string | null
  /** Going back: containers that could not be put back. */
  failed: string[]
  /** startAgain: the containers started again, and those Docker would not start (`<name>: <why>`). */
  started: string[]
  notStarted: string[]
}

/** The words for startAgain's outcome in the audit log, or none when it started nothing. */
const startsDetail = (d: Pick<Driven, 'started' | 'notStarted'>): string[] => [
  d.started.length ? `started again ${d.started.join(', ')}` : '',
  d.notStarted.length ? `could not start ${d.notStarted.join(', ')}` : '',
]

/** Whether Docker still has the container; true when it cannot say, so that what went wrong is reported. */
const stillThere = (docker: Docker, id: string): Promise<boolean> =>
  docker
    .getContainer(id)
    .inspect()
    .then(
      () => true,
      (err) => !isNotFound(err),
    )

/**
 * Once the networks are back (the new ones, or the old ones put back): starts each container of the marker that ran
 * when the recreate began and is stopped now, when it is its service's active container and the service should run
 * (services.desired_state). A recreate itself stops nothing, but a restart of the host or of Docker in the middle of
 * one does, and Docker cannot start such a container again while a network of it is missing: it would stay stopped
 * after the networks are back. A plain start of the container as the deploy left it (its restart policy, its
 * settings), only of a container this install created; a service stopped since stays stopped, and a container that is
 * not its service's active one is never started. Never throws: what Docker refuses is reported in `notStarted`.
 */
async function startAgain(app: App, m: RecreateMarker): Promise<Pick<Driven, 'started' | 'notStarted'>> {
  const started: string[] = []
  const notStarted: string[] = []
  const wanted = m.containers.filter((c) => c.running)
  if (!wanted.length) return { started, notStarted }
  let docker: Docker
  try {
    docker = app.docker.get().docker
  } catch (err) {
    return { started, notStarted: wanted.map((c) => `${c.name}: ${dockerErrorText(err)}`) }
  }
  for (const c of wanted) {
    try {
      const container = docker.getContainer(c.id)
      const info = await container.inspect()
      const labels = info.Config?.Labels
      if (info.State?.Status !== 'exited' && info.State?.Status !== 'created') continue
      if (!isOurs(labels, app.instanceId) || labels?.[LABEL.role] !== 'service') continue
      const service = app.db.get<{ desired: string; active: string | null }>(
        `SELECT s.desired_state AS desired, d.container_id AS active FROM services s
         LEFT JOIN deployments d ON d.id = s.active_deployment_id WHERE s.id = :id`,
        { id: labels[LABEL.serviceId] ?? '' },
      )
      if (service?.desired !== 'running' || service.active !== info.Id) continue
      await container.start().catch(async (err) => {
        // started meanwhile (by Docker's restart policy, say)
        if ((err as { statusCode?: number }).statusCode === 304) return
        // its service's page says why it is down
        await app.engine.states.startRefused(info.Id, err)
        throw err
      })
      started.push(c.name)
      // the service's status, at once rather than with Docker's event
      await app.engine.states.inspect(info.Id).catch(() => null)
    } catch (err) {
      // removed meanwhile: nothing to start. A start is answered 404 too when another network of the container is gone
      if (isNotFound(err) && !(await stillThere(docker, c.id))) continue
      notStarted.push(`${c.name}: ${dockerErrorText(err)}`)
    }
  }
  if (notStarted.length)
    app.log.warn({ network: m.network, notStarted }, 'cannot start containers again after a network recreate')
  return { started, notStarted }
}

/** A recreate that could neither finish nor be put back: its marker stays for the next start. */
class StuckError extends Error {
  override name = 'StuckError'
}

/**
 * Runs the marker: forward (unless it is rolling back already), and back to the old networks when that fails. The
 * marker is cleared once either is done. While it goes back the marker says so, so a stop meanwhile goes on going back
 * at the next start. When going back fails too (Docker away, say), the marker stays, set to go forward again: the next
 * try, at the next start or Recreate network, first finishes what the user asked for, and goes back only if that fails
 * again. StuckError says both reasons.
 */
async function drive(app: App, m: RecreateMarker): Promise<Driven> {
  let error: string | null = null
  if (m.phase === 'forward') {
    let applied = false
    try {
      await converge(app, m, 'forward')
      applied = true
    } catch (err) {
      error = dockerErrorText(err)
      m.phase = 'rollback'
      writeMarker(app, m)
    }
    if (applied) {
      // before the marker goes: a stop meanwhile leaves it, and the next start converges again and starts them
      const starts = await startAgain(app, m)
      clearMarker(app, m.network)
      return { applied: true, error: null, failed: [], ...starts }
    }
  }
  try {
    const failed = await converge(app, m, 'rollback')
    const starts = await startAgain(app, m)
    clearMarker(app, m.network)
    return { applied: false, error, failed, ...starts }
  } catch (err) {
    m.phase = 'forward'
    try {
      writeMarker(app, m)
    } catch (dbErr) {
      app.log.error({ err: dbErr, network: m.network }, 'cannot keep the marker of a network recreate')
    }
    throw new StuckError(
      `${error ? `${error}. ` : ''}Putting the networks back as they were failed too: ${dockerErrorText(err)}`,
    )
  }
}

// ── planning ─────────────────────────────────────────────────────────────────

/** A container on the networks, for the confirm dialog: one a recreate takes off and puts back, unless not `ours`. */
export interface RecreatePreviewContainer {
  id: string
  name: string
  /**
   * Created by this install: a recreate takes it off the networks and puts it back. One that is not refuses the
   * recreate (Space station never disconnects it); the refusals name it.
   */
  ours: boolean
  /** `project/service` for a service's container, else null. */
  service: string | null
  projectSlug: string | null
  serviceSlug: string | null
  /** Docker's state: running, exited, created, paused… */
  state: string
  /**
   * Its addresses now, on the network and on the twin: null off them (a stopped container, or one a recreate that
   * did not finish left off them).
   */
  ip: string | null
  namesIp: string | null
}

/** What a recreate of the networks would do, and why it would be refused now. */
export interface RecreatePreview {
  dockerNames: { network: string; names: string }
  /** The settings the networks would be created with, and their halves. */
  settings: NetworkSettings
  halves: SubnetHalves | null
  state: NetworkState
  /**
   * The containers on the networks, and those of a recreate that did not finish that are off them now (it puts them
   * back too), by name.
   */
  containers: RecreatePreviewContainer[]
  /** Why a recreate would be refused now, one sentence each; empty when it can run. */
  refusals: string[]
  /** A recreate that did not finish: running one finishes it. */
  unfinished: boolean
}

interface Plan extends RecreatePreview {
  target: NetworkTarget
  /** The networks as Docker inspects them, null when missing. */
  infos: Record<string, InspectedNetwork | null>
  /**
   * The ids of the containers a recreate puts back: those on either network (all of them this install's when there
   * is no refusal), and those of the marker that still exist.
   */
  containerIds: string[]
  projectIds: string[]
  serviceIds: string[]
  marker: RecreateMarker | null
}

/** A container as plan() weighs it, from Docker's list (on the networks) or an inspect (a marker's, off them). */
interface Seen {
  id: string
  name: string
  labels: Record<string, string> | undefined
  state: string
  ip: string | null
  namesIp: string | null
}

const ipOn = (networks: Record<string, { IPAddress?: string }> | undefined, network: string): string | null =>
  networks?.[network]?.IPAddress || null

/**
 * Who a recreate touches and why it would be refused, as Docker and the records have it now. `held`: the services
 * whose locks the caller holds (Engine.exclusive marks them busy), which are not refused for that.
 */
async function plan(app: App, target: NetworkTarget, held?: ReadonlySet<string>): Promise<Plan> {
  const names = dockerNamesOf(target)
  const pair = [names.network, names.names]
  const refusals: string[] = []
  let settings: NetworkSettings | null
  try {
    settings = storedNetworkSettings(app, target)
  } catch (err) {
    settings = {}
    refusals.push(err instanceof Error ? err.message : String(err))
  }
  if (!settings)
    throw new RecreateError(
      target.kind === 'project' ? 'Project not found' : 'Network not found',
      'NOT_FOUND',
    )
  let docker: Docker
  try {
    docker = app.docker.get().docker
  } catch (err) {
    throw new RecreateError(dockerErrorText(err), 'PRECONDITION_FAILED')
  }
  const marker = readMarker(app, names.network)
  let infos: Record<string, InspectedNetwork | null>
  const seen: Seen[] = []
  try {
    infos = Object.fromEntries(
      await Promise.all(pair.map(async (n) => [n, await inspectNetwork(docker, n)] as const)),
    )
    const existing = pair.filter((n) => infos[n])
    const list = existing.length
      ? (await docker.listContainers({ all: true, filters: { network: existing } })).filter((c) =>
          existing.some((n) => c.NetworkSettings?.Networks?.[n]),
        )
      : []
    for (const c of list)
      seen.push({
        id: c.Id,
        name: containerName(c),
        labels: c.Labels,
        state: c.State,
        ip: ipOn(c.NetworkSettings?.Networks, names.network),
        namesIp: ipOn(c.NetworkSettings?.Networks, names.names),
      })
    // a recreate that did not finish puts back its containers that are off the networks now too (markerFor): they are
    // listed and weighed like the others. One that is gone has nothing to put back
    for (const m of marker?.containers ?? []) {
      if (seen.some((s) => s.id === m.id)) continue
      let info: Docker.ContainerInspectInfo
      try {
        info = await docker.getContainer(m.id).inspect()
      } catch (err) {
        if (isNotFound(err)) continue
        throw err
      }
      // never one of someone else's (converge leaves it alone too)
      if (!isOurs(info.Config?.Labels, app.instanceId)) continue
      seen.push({
        id: info.Id,
        name: containerName(info),
        labels: info.Config?.Labels,
        state: info.State?.Status ?? 'unknown',
        ip: null,
        namesIp: null,
      })
    }
  } catch (err) {
    throw new RecreateError(dockerErrorText(err), 'PRECONDITION_FAILED')
  }
  const dockerNetworks = await listDockerNetworks(app)
  const state = networkState(app, target, settings, dockerNetworks)

  // a run holds the marker from start to end: the networks are being replaced now, not left unfinished
  const running = isRecreating(app, names.network)
  if (running) refusals.push('These networks are being recreated now: wait until that is done')
  if (state.state === 'unknown') refusals.push(`Docker could not be asked: ${state.error}`)
  if (state.state === 'foreign')
    for (const d of state.differences) refusals.push(`${d}: Space station never removes it`)
  if (!marker && state.state === 'not-created')
    refusals.push(
      'Docker has neither network yet: the next deploy creates them with these settings, so there is nothing to recreate',
    )
  if (!marker && state.state === 'in-sync')
    refusals.push("Docker's networks already match these settings: there is nothing to recreate")
  for (const p of checkNetworkProblems(app, target, settings, dockerNetworks))
    if (p.level === 'error') refusals.push(p.message)

  const used = usage(app)
  const uses =
    (target.kind === 'project' ? used.projectNetworks.get(target.id) : used.networks.get(target.slug)) ?? []
  const serviceIds = new Set(uses.map((u) => u.serviceId))
  const projectIds = new Set(target.kind === 'project' ? [target.id] : uses.map((u) => u.projectId))
  const containers: RecreatePreviewContainer[] = []
  for (const c of seen) {
    const { name, labels } = c
    const ours = isOurs(labels, app.instanceId)
    const serviceId = ours && labels?.[LABEL.role] === 'service' ? labels[LABEL.serviceId] : undefined
    const label = serviceId ? serviceLabel(app, serviceId) : null
    const who = label ? `${name} (${label})` : name
    if (!ours)
      refusals.push(
        `The container ${name} is on the network and was not created by Space station, which never disconnects it: take it off the network outside Space station first`,
      )
    else if (c.state === 'paused') refusals.push(`The container ${who} is paused: unpause or stop it first`)
    else if (c.state === 'restarting')
      refusals.push(`The container ${who} is restarting: try again once it runs or has stopped`)
    else if (c.state === 'removing' || c.state === 'dead')
      refusals.push(`The container ${who} is being removed: try again once it is gone`)
    if (serviceId) {
      serviceIds.add(serviceId)
      const projectId = app.db.get<{ p: string }>('SELECT project_id AS p FROM services WHERE id = :id', {
        id: serviceId,
      })?.p
      if (projectId) projectIds.add(projectId)
    }
    containers.push({
      id: c.id,
      name,
      ours,
      service: label,
      projectSlug: ours ? (labels?.[LABEL.project] ?? null) : null,
      serviceSlug: serviceId ? (labels?.[LABEL.service] ?? null) : null,
      state: c.state,
      ip: c.ip,
      namesIp: c.namesIp,
    })
  }
  for (const id of [...serviceIds].sort())
    if (!held?.has(id) && app.engine.busy(id))
      refusals.push(`${serviceLabel(app, id)} is deploying or busy: try again once it is done`)
  containers.sort((a, b) => a.name.localeCompare(b.name))
  return {
    target,
    dockerNames: names,
    settings,
    halves: settingsHalves(settings),
    state,
    containers,
    refusals,
    unfinished: !!marker && !running,
    infos,
    containerIds: seen.map((c) => c.id),
    projectIds: [...projectIds].sort(),
    serviceIds: [...serviceIds].sort(),
    marker,
  }
}

/** What recreating the target's networks would touch, and why it would be refused now (see the top of this file). */
export async function recreatePreview(app: App, target: NetworkTarget): Promise<RecreatePreview> {
  const p = await plan(app, target)
  return {
    dockerNames: p.dockerNames,
    settings: p.settings,
    halves: p.halves,
    state: p.state,
    containers: p.containers,
    refusals: p.refusals,
    unfinished: p.unfinished,
  }
}

// ── recreating ───────────────────────────────────────────────────────────────

/** A recreate that went through. */
export interface RecreateResult {
  /** The containers taken off the networks and put back, by name. */
  containers: string[]
  /**
   * Finishing a recreate a restart cut short (startAgain): the containers started again, and those Docker would not
   * start (`<name>: <why>`), which stay stopped. Both empty for a recreate where nothing had stopped.
   */
  started: string[]
  notStarted: string[]
  /** The networks' state after it: in sync, unless the settings changed meanwhile. */
  state: NetworkState
}

/**
 * The marker for a plan: the networks as Docker has them and as the settings want them, and the containers with their
 * aliases. A marker left by a recreate that did not finish keeps its networks as they were before it, and the
 * networks each of its containers was on, those off them now included (plan lists them).
 */
async function markerFor(app: App, p: Plan, actor: string): Promise<RecreateMarker> {
  const { docker } = app.docker.get()
  const { network, names } = p.dockerNames
  const pair = [network, names]
  const old = p.marker
    ? p.marker.old
    : pair.flatMap((n) => {
        const info = p.infos[n]
        return info ? [shapeOf(n, info)] : []
      })
  /** Labels as the networks had them: the other network's, with its own name, for one that was missing. */
  const labelsFor = (name: string): Record<string, string> => {
    const own = p.infos[name]?.Labels ?? old.find((o) => o.name === name)?.labels
    if (own) return { ...own }
    const other = pair.find((n) => n !== name) ?? name
    const theirs = p.infos[other]?.Labels ?? old.find((o) => o.name === other)?.labels ?? {}
    return { ...theirs, [LABEL.network]: name }
  }
  const created: NetworkShape[] = pair.map((name) => createdShape(app, name, labelsFor(name)))
  const containers: RecreatedContainer[] = []
  for (const id of p.containerIds) {
    const entry = await entryOf(app, docker, id, pair)
    if (entry) containers.push(entry)
  }
  // the networks each was on before the recreate that did not finish, off which it may be now; one of its containers
  // that is gone since (not in containerIds) has nothing to put back
  for (const before of p.marker?.containers ?? []) {
    const now = containers.find((c) => c.id === before.id)
    if (!now) continue
    now.networks = { ...before.networks, ...now.networks }
    // stopped since by what cut that recreate short, not by the user: started again once this one is done
    now.running = now.running || before.running
  }
  return {
    network,
    names,
    phase: 'forward',
    old,
    new: created,
    containers,
    actor,
    startedAt: Date.now(),
  }
}

/**
 * A network as a recreate creates it: with the settings saved now (networkSettingsFor) and `labels`, which record the
 * addresses it is given (settingsLabels).
 */
function createdShape(app: App, name: string, labels: Record<string, string>): NetworkShape {
  const s = networkSettingsFor(app, name)
  return { name, id: null, ipam: s.ipam, internal: s.internal, labels: settingsLabels(labels, s.ipam) }
}

/** `p-shop 172.18.0.0/16 → 10.20.0.0/25; p-shop_names 172.19.0.0/16 → 10.20.0.128/25`, for the audit log. */
function describeChange(m: RecreateMarker): string {
  const shape = (list: NetworkShape[], name: string) => list.find((s) => s.name === name)
  return [m.network, m.names]
    .map((n) => `${n} ${addressesText(shape(m.old, n))} → ${addressesText(shape(m.new, n))}`)
    .join('; ')
}

/** The projects and services whose pages show the networks' addresses: told the addresses changed. */
function changed(app: App, projectIds: readonly string[], serviceIds: readonly string[]): void {
  app.bus.change({ kind: 'networks' })
  for (const projectId of projectIds) app.bus.change({ kind: 'project', projectId })
  for (const serviceId of serviceIds) {
    const projectId = app.db.get<{ p: string }>('SELECT project_id AS p FROM services WHERE id = :id', {
      id: serviceId,
    })?.p
    if (projectId) app.bus.change({ kind: 'service', projectId, serviceId })
  }
}

/**
 * Recreates the target's network and its twin with the stored settings and puts their containers back (see the top of
 * this file). Answers the containers put back and, when it finishes one a restart cut short, those started again and
 * those Docker would not start (startAgain). Throws RecreateError: refused (PRECONDITION_FAILED, each reason on a
 * line, nothing changed), or failed and put back as it was (BAD_REQUEST, Docker's reason, and what startAgain did),
 * or failed and not put back (the marker stays: the next start tries the recreate again, and so does Recreate
 * network). Audited as `network.recreate` (the networks before and after, the containers) or
 * `network.recreate_failed`.
 */
export async function recreateNetwork(
  app: App,
  target: NetworkTarget,
  who: { actor: string; ip?: string },
): Promise<RecreateResult> {
  const first = await plan(app, target)
  if (first.refusals.length) throw new RecreateError(first.refusals.join('\n'), 'PRECONDITION_FAILED')
  const { network, names } = first.dockerNames
  const held = new Set(first.serviceIds)
  return withProjectLocks(first.projectIds, async () => {
    try {
      return await app.engine.exclusive(first.serviceIds, () =>
        withNetworkLocks([network, names, SAVES], async () => {
          // again under the locks: a deploy may have ended, joined or left meanwhile
          const p = await plan(app, target, held)
          if (
            p.serviceIds.some((id) => !held.has(id)) ||
            p.projectIds.some((id) => !first.projectIds.includes(id))
          )
            throw new RecreateError(
              'The services on the network changed meanwhile: try again',
              'PRECONDITION_FAILED',
            )
          if (p.refusals.length) throw new RecreateError(p.refusals.join('\n'), 'PRECONDITION_FAILED')
          return run(app, p, who)
        }),
      )
    } catch (err) {
      if (err instanceof ServicesBusyError)
        throw new RecreateError(
          err.serviceIds
            .map((id) => `${serviceLabel(app, id)} is deploying or busy: try again once it is done`)
            .join('\n'),
          'PRECONDITION_FAILED',
        )
      throw err
    }
  })
}

/**
 * The recreate itself, under the locks, for a plan without refusals. Marked as running (markRecreating) from before its
 * marker is written until it is over, so the networks' report says "being recreated" meanwhile rather than "did not
 * finish"; pages are told at the start too.
 */
async function run(app: App, p: Plan, who: { actor: string; ip?: string }): Promise<RecreateResult> {
  let m: RecreateMarker
  try {
    m = await markerFor(app, p, who.actor)
  } catch (err) {
    throw new RecreateError(dockerErrorText(err), 'PRECONDITION_FAILED')
  }
  const done = markRecreating(app, m.network)
  try {
    writeMarker(app, m)
    app.bus.change({ kind: 'networks' })
    return await runMarker(app, p, m, who)
  } finally {
    done()
    // once the mark is gone, so a page that refetches on these sees the run over
    changed(app, p.projectIds, p.serviceIds)
  }
}

/** run(), once its marker is written. */
async function runMarker(
  app: App,
  p: Plan,
  m: RecreateMarker,
  who: { actor: string; ip?: string },
): Promise<RecreateResult> {
  const target = p.target.slug
  const touched = m.containers.map((c) => c.name)
  const detail = [describeChange(m), touched.length ? `containers ${touched.join(', ')}` : 'no containers']
  let driven: Driven
  try {
    driven = await drive(app, m)
  } catch (err) {
    const why = err instanceof StuckError ? err.message : dockerErrorText(err)
    audit(app.db, {
      actor: who.actor,
      action: 'network.recreate_failed',
      target,
      detail: [...detail, why, 'not finished: Space station tries it again at its next start'].join('; '),
      ip: who.ip,
    })
    throw new RecreateError(
      `${why}\nThe networks are neither recreated nor as they were. Space station tries the recreate again at its next start (and puts the old networks back if that fails); Recreate network tries it now.`,
    )
  }
  if (!driven.applied) {
    audit(app.db, {
      actor: who.actor,
      action: 'network.recreate_failed',
      target,
      detail: [
        ...detail,
        driven.error ?? '',
        'put back as they were',
        driven.failed.length ? `not put back: ${driven.failed.join(', ')}` : '',
        ...startsDetail(driven),
      ]
        .filter(Boolean)
        .join('; '),
      ip: who.ip,
    })
    throw new RecreateError(
      [
        `Could not recreate the networks: ${driven.error}`,
        `They were put back as Docker had them${driven.failed.length ? '' : ', with every container on them'}; the settings stay saved, so they still differ from Docker.`,
        driven.failed.length ? `Not put back: ${driven.failed.join('; ')}` : '',
        driven.started.length ? `Started again: ${driven.started.join(', ')}.` : '',
        driven.notStarted.length ? `Could not start: ${driven.notStarted.join('; ')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
  }
  audit(app.db, {
    actor: who.actor,
    action: 'network.recreate',
    target,
    detail: [...detail, ...startsDetail(driven)].filter(Boolean).join('; '),
    ip: who.ip,
  })
  return {
    containers: touched,
    started: driven.started,
    notStarted: driven.notStarted,
    state: networkState(app, p.target, p.settings, await listDockerNetworks(app)),
  }
}

/**
 * The marker of the pair of `network` as it is now, for a run that read it before it held the pair's locks: null when
 * it went meanwhile (a delete of its project or shared network, which takes those locks, dropped it; so a deleted
 * project's networks are never created again), and dropped here when its record is gone. One going forward creates
 * the networks with the settings saved now, as Recreate network would (markerFor), not with those saved when it began:
 * a save while it was left unfinished changes what it applies (settings that cannot be read leave the ones it began
 * with). Each network keeps its labels. A rollback is left as it is: it puts back what Docker had.
 */
function currentMarker(app: App, network: string): RecreateMarker | null {
  const m = readMarker(app, network)
  if (!m) return null
  const slug = network.slice(2)
  const record = network.startsWith('p-')
    ? app.db.get('SELECT 1 AS x FROM projects WHERE slug = :slug', { slug })
    : app.db.get('SELECT 1 AS x FROM networks WHERE slug = :slug', { slug })
  if (!record) {
    clearMarker(app, network)
    app.log.warn({ network }, 'dropped the unfinished recreate of a network whose record is gone')
    return null
  }
  if (m.phase !== 'forward') return m
  try {
    m.new = m.new.map((shape) => createdShape(app, shape.name, shape.labels))
  } catch (err) {
    // settings that cannot be read: the networks are missing meanwhile, so it goes on with those it began with
    app.log.warn(
      { network, error: (err as Error).message },
      'the network settings cannot be read: the unfinished recreate applies those it began with',
    )
    return m
  }
  writeMarker(app, m)
  return m
}

/**
 * At start, after the recovery of interrupted deployments has claimed its services: finishes each recreate that did
 * not finish (a stop cut it short, or Docker went away and it could not be put back either): creates what is missing
 * with the settings saved now (currentMarker), reconnects what is not connected, or puts the networks back as they
 * were when that fails (or when the stop came while it was going back), starts again what ran when the recreate began
 * and should run (startAgain: after a reboot, Docker could not start those while their networks were missing), then
 * clears its marker. It holds the network locks of every such pair from the start, before anything awaits Docker, so
 * no deploy or syncNames creates or joins those networks meanwhile, and marks each as running (markRecreating) while
 * it works on it; it takes no project or service lock (at start, the recovery holds some, and nothing it does needs
 * these networks to be finished first; a recovery that starts the same container meanwhile only makes one of the two
 * starts a no-op). A project delete takes the pair's network locks for its marker and networks, so it waits for this,
 * or this finds the marker gone. It runs once per start, at the first connection to Docker, which can come while the
 * pages already work; Docker going away and coming back later does not run it again. Audited like the recreate, as its
 * user. Never throws: a recreate it can neither finish nor put back is logged and its marker stays, for the next start
 * or for Recreate network.
 */
export async function resumeNetworkRecreates(app: App): Promise<void> {
  let markers: RecreateMarker[]
  try {
    markers = app.db.all<MarkerRow>('SELECT * FROM network_recreates ORDER BY network').map(toMarker)
  } catch (err) {
    app.log.error({ err }, 'cannot read the network recreates to finish')
    return
  }
  if (!markers.length) return
  await withNetworkLocks(
    markers.flatMap((m) => [m.network, m.names]),
    async () => {
      for (const read of markers) {
        const done = markRecreating(app, read.network)
        try {
          const m = currentMarker(app, read.network)
          if (!m) continue
          const target = m.network.slice(2)
          const detail = [
            describeChange(m),
            `containers ${m.containers.map((c) => c.name).join(', ') || 'none'}`,
          ]
          const driven = await drive(app, m)
          audit(app.db, {
            actor: m.actor,
            action: driven.applied ? 'network.recreate' : 'network.recreate_failed',
            target,
            detail: [
              ...detail,
              driven.applied ? '' : (driven.error ?? ''),
              driven.applied ? 'finished at the next start' : 'put back as they were at the next start',
              driven.failed.length ? `not put back: ${driven.failed.join(', ')}` : '',
              ...startsDetail(driven),
            ]
              .filter(Boolean)
              .join('; '),
          })
          app.log.warn(
            {
              network: m.network,
              applied: driven.applied,
              error: driven.error,
              failed: driven.failed,
              started: driven.started,
              notStarted: driven.notStarted,
            },
            driven.applied
              ? 'finished a network recreate left unfinished'
              : 'put back the networks of a recreate left unfinished',
          )
        } catch (err) {
          app.log.error(
            { err, network: read.network },
            'cannot finish a network recreate: trying again at the next start',
          )
        } finally {
          done()
        }
      }
      app.bus.change({ kind: 'networks' })
    },
  ).catch((err) => app.log.error({ err }, 'cannot finish the network recreates'))
}
