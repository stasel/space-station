import { describeUlimit } from '@space-station/shared'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { secretTexts } from '#/core/env.ts'
import { isNamesNetwork } from '#/core/naming.ts'
import {
  type DeploymentRow,
  deploymentEnv,
  deploymentSettings,
  deploymentSpec,
  getProject,
} from '#/core/records.ts'
import { CALL_TIMEOUT_MS, isNotFound, noAnswerInTime, shortId } from '#/docker/client.ts'
import { type HostLimits, hostLimits } from '#/docker/host.ts'
import { instanceFilter, isOurs, LABEL } from '#/docker/labels.ts'
import type { ContainerStates } from '#/docker/state.ts'
import type { Engine } from './engine.ts'
import { sleep } from './locks.ts'
import { type DockerNetworkInfo, dockerAddresses, networkSettingsFor } from './networks.ts'
import { containerCreateOptions, desiredNetworksForActive } from './spec-to-container.ts'

/** What a drift item is about. */
export type DriftField =
  | 'container'
  | 'state'
  | 'name'
  | 'image'
  | 'env'
  | 'labels'
  | 'restart-policy'
  | 'resources'
  | 'ulimits'
  | 'ports'
  | 'mounts'
  | 'networks'
  | 'hostname'

/** One way a service's running container differs from its deployment. Never holds a secret variable's value. */
export interface DriftItem {
  field: DriftField
  /** What the deployment says. */
  expected: string
  /** What Docker reports. */
  actual: string
  /** One short sentence for the UI. */
  message: string
  /** False when a redeploy does not fix it (the message says what does); absent when it does. */
  fixable?: boolean
}

export interface DriftReport {
  /** The active deployment the container was compared with. */
  deploymentId: string
  checkedAt: number
  items: DriftItem[]
}

/** What a service's active container should look like. */
export interface ExpectedContainer {
  /** The deployment's create options (containerCreateOptions), as the panel creates its container. */
  create: Docker.ContainerCreateOptions & { name: string }
  /** The container's name in the deployment row: a live update keeps the container of an earlier deployment. */
  name: string | null
  /** Every network the active container is on, with its aliases there (desiredNetworksForActive). */
  networks: Map<string, string[]>
  /**
   * The names networks among them whose settings give them addresses (networkSettingsFor: the upper half of the
   * subnet), by name, with the other network of the pair and the lower half it has when the twin is created with
   * them: Docker refuses to create one when another network took its half since the subnet was saved.
   */
  namesSubnets?: Map<string, NamesSubnet>
  desiredState: 'running' | 'stopped'
}

/** The addresses the settings give a names network, and the other network of its pair with its half. */
export interface NamesSubnet {
  subnet: string
  pair: { name: string; subnet: string }
}

/** The subnets the settings give the names networks among `networks` (ExpectedContainer.namesSubnets). */
function namesSubnetsOf(app: App, networks: Iterable<string>): Map<string, NamesSubnet> {
  const out = new Map<string, NamesSubnet>()
  for (const net of networks) {
    if (!isNamesNetwork(net)) continue
    try {
      const s = networkSettingsFor(app, net)
      if (s.ipam && s.pair) out.set(net, { subnet: s.ipam.Subnet, pair: s.pair })
    } catch {
      // unreadable settings: its network is created without them, and the network's own page says so
    }
  }
  return out
}

/** An active deployment with what the drift check needs of its service and project. */
export interface ActiveDeployment extends DeploymentRow {
  project_id: string
  project_slug: string
  service_slug: string
  desired_state: 'running' | 'stopped'
}

const MB = 1024 * 1024

export function expectedContainer(app: App, d: ActiveDeployment): ExpectedContainer {
  const spec = deploymentSpec(app, d)
  const networks = desiredNetworksForActive(spec, d.project_slug, d.service_slug)
  return {
    create: containerCreateOptions({
      instanceId: app.instanceId,
      projectSlug: d.project_slug,
      serviceSlug: d.service_slug,
      serviceId: d.service_id,
      deploymentId: d.id,
      seq: d.seq,
      spec,
      env: deploymentEnv(app, d),
      image: d.image_id ?? '',
      // the LAN IP of now: after it changed, the ports are still published on the old one until a redeploy
      serverLanIp: app.settings.get('serverLanIp'),
    }),
    name: d.container_name,
    networks,
    namesSubnets: namesSubnetsOf(app, networks.keys()),
    desiredState: d.desired_state,
  }
}

const parseEnv = (list: readonly string[] | null | undefined): Map<string, string> =>
  new Map(
    (list ?? []).map((e) => {
      const i = e.indexOf('=')
      return i < 0 ? [e, ''] : [e.slice(0, i), e.slice(i + 1)]
    }),
  )

const sameSet = (a: Iterable<string>, b: Iterable<string>): boolean => {
  const x = new Set(a)
  const y = new Set(b)
  return x.size === y.size && [...x].every((v) => y.has(v))
}

const list = (values: Iterable<string>): string => [...values].sort().join(', ') || 'none'
const size = (bytes: number): string => (bytes % MB === 0 ? `${bytes / MB} MB` : `${bytes} bytes`)

/**
 * The limits `docker update` can change, how Docker reports "no limit" for each, how to show them, and what the kernel
 * must have for one (`needs`): without it Docker creates the container without the limit. A CPU limit it refuses.
 */
const LIMITS = [
  {
    key: 'NanoCpus',
    label: 'CPU limit',
    show: (n: number) => (n ? `${n / 1e9} CPUs` : 'none'),
    needs: null,
  },
  { key: 'Memory', label: 'Memory limit', show: (n: number) => (n ? size(n) : 'none'), needs: 'memory' },
  {
    key: 'MemorySwap',
    label: 'Memory + swap limit',
    show: (n: number) => (n === -1 ? 'unlimited swap' : n ? size(n) : 'none'),
    needs: 'swap',
  },
  {
    key: 'MemoryReservation',
    label: 'Memory reservation',
    show: (n: number) => (n ? size(n) : 'none'),
    needs: 'memory',
  },
  { key: 'PidsLimit', label: 'Process limit', show: (n: number) => (n ? String(n) : 'none'), needs: 'pids' },
] as const

/** What the kernel limits, in the words of the messages. */
const LIMIT_KINDS: Record<keyof HostLimits, string> = { memory: 'memory', swap: 'swap', pids: 'process' }

type Limit = (typeof LIMITS)[number]['key']

/** A limit as a number; Docker reports an unset one as 0 or null, and an unlimited process count as -1 too. */
function limit(hc: Docker.HostConfig | undefined, key: Limit): number {
  const v = hc?.[key] ?? 0
  return key === 'PidsLimit' && v < 0 ? 0 : v
}

/** Published ports as `[ip:]hostPort → containerPort/proto`; '' and 0.0.0.0 both mean every interface. */
function bindings(pb: unknown): string[] {
  const out: string[] = []
  for (const [port, list] of Object.entries(
    (pb ?? {}) as Record<string, { HostIp?: string; HostPort?: string }[]>,
  ))
    for (const b of list ?? []) {
      const ip =
        b.HostIp && b.HostIp !== '0.0.0.0' ? (b.HostIp.includes(':') ? `[${b.HostIp}]:` : `${b.HostIp}:`) : ''
      out.push(`${ip}${b.HostPort ?? ''} → ${port}`)
    }
  return out
}

/**
 * A bind mount's host path as the deployment gave it. Docker Desktop reports it as it shares it with its VM: under
 * /host_mnt, and with macOS's /var, /tmp and /etc links resolved to /private/…
 */
const hostPath = (p: string): string =>
  p.replace(/^\/host_mnt(?=\/)/, '').replace(/^\/private(?=\/(?:var|tmp|etc)(?:\/|$))/, '')

const mounts = (list: Docker.MountConfig | undefined): string[] =>
  (list ?? []).map(
    (m) =>
      `${m.Type === 'bind' ? hostPath(m.Source ?? '') : m.Source} → ${m.Target}${m.ReadOnly ? ' (read-only)' : ''}`,
  )

const restartPolicy = (p: Docker.HostRestartPolicy | undefined): string =>
  p?.Name === 'on-failure' ? `on-failure (${p.MaximumRetryCount ?? 0} retries)` : p?.Name || 'no'

/**
 * How the container differs from what its deployment says: running or stopped as the service should be, its name,
 * image, variables, the panel's labels, restart policy, limits, published ports, mounts, networks with their aliases
 * and hostname. Pure. Docker merges the image's own variables and labels into the container's, so only those the
 * panel set are compared, and a variable that is not in the deployment counts only when the image (`imageEnv`, null
 * when unknown) does not set it either. Messages name variables, never their values. `ownNetworks` are the networks
 * this install created, by name, with the subnet Docker gave each (null when unknown): a names network that is not
 * among them could not be created, which a redeploy does not change. The message names the addresses it was created
 * with when the settings gave them, which is when the other network of its pair has the settings' lower half or is
 * not there (createSettingsFor; otherwise Docker picked them, as without settings). `kernel`: the limits this server's
 * kernel has (null when unknown): one it lacks is missing from every container, which a redeploy does not change.
 */
export function detectDrift(
  expected: ExpectedContainer,
  inspect: Docker.ContainerInspectInfo | null,
  imageEnv: readonly string[] | null,
  ownNetworks: ReadonlyMap<string, string | null> | null = null,
  kernel: HostLimits | null = null,
): DriftItem[] {
  if (!inspect)
    return [
      {
        field: 'container',
        expected: expected.name ?? 'a container',
        actual: 'none',
        message: 'The container of the active deployment is gone',
      },
    ]
  const items: DriftItem[] = []
  const add = (field: DriftField, want: string, have: string, message: string, fixable?: false) =>
    items.push({ field, expected: want, actual: have, message, ...(fixable === false ? { fixable } : {}) })
  const want = expected.create
  const wantHc = want.HostConfig
  const hc = inspect.HostConfig ?? {}

  const st = inspect.State
  if (expected.desiredState === 'running' && (!st.Running || st.Paused))
    add('state', 'running', st.Status, `Should be running, but is ${st.Status}`)
  else if (expected.desiredState === 'stopped' && st.Running)
    add('state', 'stopped', st.Status, `Should be stopped, but is ${st.Status}`)

  const name = inspect.Name.replace(/^\//, '')
  if (expected.name && name !== expected.name)
    add('name', expected.name, name, `Renamed to ${name}; the proxy reaches it as ${expected.name}`)

  if (want.Image && inspect.Image !== want.Image)
    add('image', shortId(want.Image), shortId(inspect.Image), 'Runs another image than its deployment')

  const env = parseEnv(want.Env)
  const have = parseEnv(inspect.Config?.Env)
  const fromImage = imageEnv ? parseEnv(imageEnv) : null
  const envDiff: string[] = []
  for (const [k, v] of env) {
    if (!have.has(k)) envDiff.push(`${k} (missing)`)
    else if (have.get(k) !== v) envDiff.push(`${k} (another value)`)
  }
  if (fromImage)
    for (const [k, v] of have)
      if (!env.has(k) && fromImage.get(k) !== v) envDiff.push(`${k} (not in the deployment)`)
  if (envDiff.length)
    add('env', 'as deployed', `${envDiff.length} differ`, `Variables differ: ${envDiff.join(', ')}`)

  // the deployment and seq labels name the deployment that created the container, an earlier one after a live update
  const labels = Object.entries(want.Labels ?? {}).filter(([k]) => k !== LABEL.deployment && k !== LABEL.seq)
  const labelDiff = labels.filter(([k, v]) => inspect.Config?.Labels?.[k] !== v).map(([k]) => k)
  if (labelDiff.length) add('labels', 'as deployed', list(labelDiff), `Labels differ: ${list(labelDiff)}`)

  const rp = restartPolicy(wantHc?.RestartPolicy)
  const rpNow = restartPolicy(hc.RestartPolicy)
  if (expected.desiredState === 'stopped') {
    // Stop sets 'no' (start puts the deployment's back), so a reboot does not start a stopped service again. Docker
    // also keeps a container it stopped with 'unless-stopped' down, so that is no drift either.
    if (rpNow !== 'no' && rpNow !== 'unless-stopped')
      add(
        'restart-policy',
        'no',
        rpNow,
        // a stopped service offers Start, not Stop: Stop after it sets 'no'
        `Restart policy is ${rpNow}, so Docker starts the stopped service again when it restarts; Start and then Stop it to fix that`,
        false,
      )
  } else if (rp !== rpNow)
    add('restart-policy', rp, rpNow, `Restart policy is ${rpNow}; the deployment says ${rp}`)

  for (const { key, label, show, needs } of LIMITS) {
    const a = limit(wantHc, key)
    const b = limit(hc, key)
    // swap only counts under the memory limit it belongs to
    if (key === 'MemorySwap' && (!a || limit(wantHc, 'Memory') !== limit(hc, 'Memory'))) continue
    if (a === b) continue
    // a limit the deployment sets (0 and -1 are none), not one it leaves out: a redeploy does remove that
    if (needs && kernel && !kernel[needs] && a > 0)
      add(
        'resources',
        show(a),
        show(b),
        `${label} is ${show(b)}: this server's kernel does not support ${LIMIT_KINDS[needs]} limits`,
        false,
      )
    else add('resources', show(a), show(b), `${label} is ${show(b)}; the deployment says ${show(a)}`)
  }
  if (wantHc?.ShmSize !== undefined && hc.ShmSize !== wantHc.ShmSize)
    add(
      'resources',
      size(wantHc.ShmSize),
      size(hc.ShmSize ?? 0),
      `Shared memory is ${size(hc.ShmSize ?? 0)}; the deployment says ${size(wantHc.ShmSize)}`,
    )

  // only the ulimits the panel set: Docker adds the daemon's default ulimits to the others
  const ulimits = new Map((hc.Ulimits ?? []).map((u) => [u.Name, u]))
  for (const u of wantHc?.Ulimits ?? []) {
    const got = ulimits.get(u.Name)
    const show = (x: Docker.Ulimit | undefined) =>
      x ? describeUlimit({ soft: x.Soft ?? 0, hard: x.Hard ?? 0 }) : 'not set'
    if (got?.Soft !== u.Soft || got?.Hard !== u.Hard)
      add(
        'ulimits',
        `${u.Name} ${show(u)}`,
        `${u.Name} ${show(got)}`,
        `Ulimit ${u.Name} is ${show(got)}; the deployment says ${show(u)}`,
      )
  }

  const ports = bindings(wantHc?.PortBindings)
  const portsNow = bindings(hc.PortBindings)
  if (!sameSet(ports, portsNow))
    add(
      'ports',
      list(ports),
      list(portsNow),
      `Published ports are ${list(portsNow)}; the deployment says ${list(ports)}`,
    )

  const mnt = mounts(wantHc?.Mounts)
  const mntNow = mounts(hc.Mounts)
  if (!sameSet(mnt, mntNow))
    add('mounts', list(mnt), list(mntNow), `Mounts are ${list(mntNow)}; the deployment says ${list(mnt)}`)

  if (wantHc?.NetworkMode === 'host') {
    if (hc.NetworkMode !== 'host')
      add('networks', 'host', hc.NetworkMode ?? 'none', 'Should use the host network, but does not')
  } else {
    const nets = inspect.NetworkSettings?.Networks ?? {}
    // API 1.44 still lists the short container ID among an endpoint's aliases
    const own = inspect.Id.slice(0, 12)
    for (const [net, aliases] of expected.networks) {
      const ep = nets[net]
      if (!ep && isNamesNetwork(net) && ownNetworks && !ownNetworks.has(net)) {
        // the deploy carried on without it (see syncNames), and a redeploy fails to create it the same way. It gets
        // the upper half of the settings' subnet when its pair has the lower half (or is not there): another network
        // may have taken that half since the save, which the save's check could not see, as the twin is created only
        // once a container is activated. With its pair on other addresses (settings saved since, not recreated
        // yet), Docker picks its addresses, as without settings.
        const planned = expected.namesSubnets?.get(net)
        const pairSubnet = planned ? ownNetworks.get(planned.pair.name) : undefined
        const given =
          planned && (pairSubnet === undefined || pairSubnet === planned.pair.subnet) ? planned : null
        const where = net.startsWith('p-') ? "the project's settings" : 'its settings on the Networks page'
        add(
          'networks',
          net,
          'missing',
          given
            ? `Space station could not create ${net}, so its private names may also lead to a starting container. It is created with ${given.subnet}, the upper half of the subnet in ${where}, which another network may have taken since: change the subnet there, then recreate the network. Or a Docker network of that name is not Space station's.`
            : `Space station could not create ${net} (Docker's address pools may be used up, or a network of that name is not Space station's), so its private names may also lead to a starting container`,
          false,
        )
        continue
      }
      if (!ep) {
        add(
          'networks',
          net,
          'not connected',
          isNamesNetwork(net)
            ? `Not on ${net}, so its private names may also lead to a starting container`
            : `Not connected to ${net}`,
        )
        continue
      }
      const got = ((ep.Aliases as string[] | null | undefined) ?? []).filter((a) => a !== own)
      if (!sameSet(got, aliases))
        add(
          'networks',
          `${net}: ${list(aliases)}`,
          `${net}: ${list(got)}`,
          `Its names on ${net} are ${list(got)}; the deployment says ${list(aliases)}`,
        )
    }
    for (const net of Object.keys(nets))
      if (!expected.networks.has(net))
        add('networks', 'not connected', net, `Connected to ${net}, which its deployment does not use`)
  }

  if (want.Hostname && inspect.Config?.Hostname !== want.Hostname)
    add(
      'hostname',
      want.Hostname,
      inspect.Config?.Hostname ?? '',
      `Hostname is ${inspect.Config?.Hostname}; the deployment says ${want.Hostname}`,
    )
  return items
}

/** The items as browsers may get them: without the paths of the mounts when one of them reaches a secret. */
function hideSecretMounts(app: App, row: ActiveDeployment, items: DriftItem[]): DriftItem[] {
  const project = items.some((i) => i.field === 'mounts') ? getProject(app, row.project_id) : null
  if (!project) return items
  const secret = secretTexts(app, project, row.service_slug)
  const hidden = deploymentSettings(app, row).mounts.some(
    (m) => secret(m.type === 'volume' ? m.volume : m.source) || secret(m.target),
  )
  if (!hidden) return items
  return items.map((i) =>
    i.field === 'mounts'
      ? {
          ...i,
          expected: 'as deployed',
          actual: 'other mounts',
          message: 'Mounts differ from the deployment',
        }
      : i,
  )
}

/** What one pass of the drift check shares between the services it checks. */
interface Pass {
  /** The images seen, so the variables of the others can be forgotten. */
  images?: Set<string>
  networks: ReadonlyMap<string, string | null> | null
  kernel: HostLimits | null
}

/** What the drift check shows of a report: compared to tell browsers only of a change. */
const shown = (r: DriftReport | undefined): string =>
  r?.items.length ? JSON.stringify([r.deploymentId, r.items]) : ''

/**
 * The reconciler's drift check: compares every service's active container with its deployment, every 60 s
 * (bootstrap.ts) and on request. It only reads: never pulls, creates, changes or removes anything, and a redeploy is
 * the fix it offers (an item marked fixable: false says what fixes it instead). A service that is busy (a deployment
 * queued or running, an action, a recovery) is left out, and the check of one service holds its lock, so it never
 * sees a deploy halfway. Reports live in memory; browsers hear of a change through the bus.
 */
export class DriftChecker {
  readonly #app: App
  readonly #states: ContainerStates
  readonly #engine: Pick<Engine, 'whenIdle'>
  readonly #reports = new Map<string, DriftReport>()
  /** The image's own variables by image ID: an image's config never changes. */
  readonly #imageEnv = new Map<string, string[]>()
  #pass: Promise<void> | null = null

  constructor(app: App, states: ContainerStates, engine: Pick<Engine, 'whenIdle'>) {
    this.#app = app
    this.#states = states
    this.#engine = engine
  }

  /** How the service's container differs from `deploymentId`, its active deployment; null when it does not. */
  get(serviceId: string, deploymentId: string | null | undefined): DriftReport | null {
    const r = this.#reports.get(serviceId)
    return r && r.deploymentId === deploymentId && r.items.length ? r : null
  }

  /** Drops the report of a service (a deploy or action changed its container); true when it showed drift. */
  forget(serviceId: string): boolean {
    const had = !!shown(this.#reports.get(serviceId))
    this.#reports.delete(serviceId)
    return had
  }

  /**
   * Checks every service; one pass at a time, and it never rejects. An inspect the state tracker took at `since`
   * (performance.now()) or later stands in for a fresh one: the 60 s reconcile passes when its re-list began.
   */
  checkAll(since = performance.now()): Promise<void> {
    this.#pass ??= this.#checkAll(since)
      .catch((err) => this.#app.log.warn({ err }, 'the drift check failed'))
      .finally(() => {
        this.#pass = null
      })
    return this.#pass
  }

  /** Checks one service now; false when it is busy. Throws when Docker cannot be asked. */
  async check(serviceId: string): Promise<boolean> {
    const row = this.#active(serviceId)[0]
    if (!row) {
      this.forget(serviceId)
      return true
    }
    return this.#checkOne(row, performance.now(), await this.#server())
  }

  /** What a pass needs to know of the server, asked once for all its services. */
  async #server(): Promise<Pick<Pass, 'networks' | 'kernel'>> {
    const [networks, kernel] = await Promise.all([this.#ownNetworks(), hostLimits(this.#app)])
    return { networks, kernel }
  }

  /**
   * The networks this install created, by name with the subnet Docker gave each, listed once per pass; null when
   * Docker cannot list them (then a missing names network counts as an ordinary network drift).
   */
  async #ownNetworks(): Promise<Map<string, string | null> | null> {
    const app = this.#app
    try {
      const list = await app.docker.get().docker.listNetworks({
        filters: instanceFilter(app.instanceId),
        // every later pass waits for this one
        abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      })
      return new Map(
        list
          .filter((n) => isOurs(n.Labels, app.instanceId))
          .map((n) => [n.Name, dockerAddresses(app, n as DockerNetworkInfo).subnet]),
      )
    } catch (err) {
      app.log.warn({ err }, 'cannot list the networks for the drift check')
      return null
    }
  }

  #active(serviceId?: string): ActiveDeployment[] {
    return this.#app.db.all<ActiveDeployment>(
      `SELECT d.*, p.id AS project_id, p.slug AS project_slug, s.slug AS service_slug, s.desired_state
       FROM services s JOIN projects p ON p.id = s.project_id JOIN deployments d ON d.id = s.active_deployment_id
       ${serviceId ? 'WHERE s.id = :s' : ''}`,
      serviceId ? { s: serviceId } : {},
    )
  }

  async #checkAll(since: number): Promise<void> {
    const rows = this.#active()
    const deployed = new Set(rows.map((r) => r.service_id))
    // deleted, or never deployed
    for (const id of [...this.#reports.keys()]) if (!deployed.has(id)) this.#reports.delete(id)
    const images = new Set<string>()
    const server = rows.length ? await this.#server() : { networks: null, kernel: null }
    // one after another: 20 inspects a minute stay light on the daemon
    for (const row of rows)
      await this.#checkOne(row, since, { images, ...server }).catch((err) =>
        this.#app.log.warn({ err, service: row.service_id }, 'the drift check of a service failed'),
      )
    for (const id of [...this.#imageEnv.keys()]) if (!images.has(id)) this.#imageEnv.delete(id)
  }

  async #checkOne(row: ActiveDeployment, since: number, pass: Pass): Promise<boolean> {
    const app = this.#app
    const report = await this.#engine.whenIdle(row.service_id, async () => {
      // a deploy may have finished, or the service been stopped, between the list and the lock
      const now = app.db.get<{ active: string | null; desired: 'running' | 'stopped' }>(
        'SELECT active_deployment_id AS active, desired_state AS desired FROM services WHERE id = :s',
        { s: row.service_id },
      )
      if (now?.active !== row.id) return null
      const expected = expectedContainer(app, { ...row, desired_state: now.desired })
      const inspect = row.container_id ? await this.#states.details(row.container_id, since) : null
      if (inspect) pass.images?.add(inspect.Image)
      const imageEnv = inspect ? await this.#imageEnvOf(inspect.Image) : null
      return {
        deploymentId: row.id,
        checkedAt: Date.now(),
        items: hideSecretMounts(
          app,
          row,
          detectDrift(expected, inspect, imageEnv, pass.networks, pass.kernel),
        ),
      }
    })
    if (report === undefined) return false
    if (report === null) return true
    const before = this.#reports.get(row.service_id)
    this.#reports.set(row.service_id, report)
    if (shown(before) !== shown(report))
      app.bus.change({ kind: 'service', projectId: row.project_id, serviceId: row.service_id })
    return true
  }

  /** The image's own variables; null when the image cannot be read (then no extra variable counts as drift). */
  async #imageEnvOf(imageId: string): Promise<string[] | null> {
    const known = this.#imageEnv.get(imageId)
    if (known) return known
    const answered = new AbortController()
    try {
      // every later pass waits for this one, and dockerode passes no abortSignal on for an image: a race instead, which
      // also takes the error of an answer that comes too late
      const info = await Promise.race([
        this.#app.docker.get().docker.getImage(imageId).inspect(),
        sleep(CALL_TIMEOUT_MS, answered.signal),
      ])
      if (!info) throw new Error(noAnswerInTime)
      const env = info.Config?.Env ?? []
      this.#imageEnv.set(imageId, env)
      return env
    } catch (err) {
      if (isNotFound(err)) return null
      throw err
    } finally {
      answered.abort()
    }
  }
}
