/**
 * The address settings of Space station's networks: a project network's subnet and gateway (`projects.network`) and
 * a shared network's subnet, gateway, IP range and Internal (`networks.settings`), with their rules in
 * packages/shared/src/network.ts. The user types one block; the lower half is the network's (`p-<project>`,
 * `s-<network>`), the upper half its private-names twin's (`…_names`, always internal). No subnet: Docker picks the
 * addresses of both, as before these settings existed.
 *
 * Settings take effect when Docker creates the networks (ensureNetwork asks createSettingsFor). Saving is free at any
 * time, but once a network exists Docker keeps its addresses: the change is stored and the network's state reads
 * "differs from Docker" until the user recreates the pair (engine/network-recreate.ts, a confirmed action). Nothing
 * here recreates a network, and no deploy does: deploys keep using a network as Docker has it, and the other network
 * of a pair, created later, gets the new addresses only when the one that exists already has them
 * (createSettingsFor), so a pending change never reaches half the pair.
 *
 * Also here: what is wrong with settings beyond their own rules (an overlap with a Docker network, with another
 * network's settings, or the server's LAN IP inside the block), who is on a network (its members: the services that
 * use it, with their addresses, and containers Space station did not put there, which it never touches), whether
 * Docker's networks match the settings, a free block to suggest (suggestBlock), and a service's addresses on its
 * networks (serviceAddresses).
 */
import {
  type Cidr,
  cidrBlock,
  cidrContainsIp,
  cidrOverlaps,
  cleanNetworkSettings,
  formatCidr,
  formatIpv4,
  type NetworkKind,
  type NetworkProblem,
  type NetworkSettings,
  networkSettingsProblems,
  networkSettingsSchema,
  parseCidr,
  parseIpv4,
  type ServiceStatus,
  type SubnetHalves,
  sameNetworkSettings,
  settingsHalves,
} from '@space-station/shared'
import type Docker from 'dockerode'
import { type App, DockerUnavailableError } from '#/app.ts'
import {
  EDGE_NETWORK,
  INTERNAL_NETWORK,
  projectNamesNetwork,
  projectNetwork,
  sharedNamesNetwork,
  sharedNetwork,
} from '#/core/naming.ts'
import { listAllServices, type Service } from '#/core/records.ts'
import { type ResourceUse, type Usage, type UsageVia, usage } from '#/core/usage.ts'
import { audit } from '#/db/audit.ts'
import { dockerErrorMessage, isNotFound } from '#/docker/client.ts'
import { isOurs, LABEL } from '#/docker/labels.ts'
import { newId } from '#/ids.ts'
import { withNetworkLocks, withProjectLocks } from './locks.ts'

/** A network whose settings are read or saved: a project's own network, or a shared one. */
export type NetworkTarget = { kind: NetworkKind; id: string; slug: string }

/** The Docker networks of a target: its own and its private-names twin. */
export function dockerNamesOf(target: Pick<NetworkTarget, 'kind' | 'slug'>): {
  network: string
  names: string
} {
  return target.kind === 'project'
    ? { network: projectNetwork(target.slug), names: projectNamesNetwork(target.slug) }
    : { network: sharedNetwork(target.slug), names: sharedNamesNetwork(target.slug) }
}

/** Stored settings, cleaned. Throws when they cannot be read: a network must never quietly lose its subnet. */
export function parseNetworkSettings(text: string, kind: NetworkKind, what: string): NetworkSettings {
  try {
    return cleanNetworkSettings(networkSettingsSchema.parse(JSON.parse(text)), kind)
  } catch (err) {
    throw new Error(
      `The network settings of ${what} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

const targetWords = (target: Pick<NetworkTarget, 'kind' | 'slug'>): string =>
  target.kind === 'project' ? `the project ${target.slug}` : `the shared network ${target.slug}`

/** The stored settings of a target, or null when its row is gone. */
export function storedNetworkSettings(app: App, target: NetworkTarget): NetworkSettings | null {
  const row =
    target.kind === 'project'
      ? app.db.get<{ s: string }>('SELECT network AS s FROM projects WHERE id = :id', { id: target.id })
      : app.db.get<{ s: string }>('SELECT settings AS s FROM networks WHERE id = :id', { id: target.id })
  return row ? parseNetworkSettings(row.s, target.kind, targetWords(target)) : null
}

/** What Docker's create options take from the settings: IPAM only when a subnet is set. */
export interface NetworkCreateSettings {
  ipam: { Subnet: string; Gateway?: string; IPRange?: string } | null
  internal: boolean
  /**
   * With `ipam`: the other network of the pair (the `_names` twin of `p-shop`, or `p-shop` of its twin) and the
   * subnet the settings give it (createSettingsFor).
   */
  pair: { name: string; subnet: string } | null
}

const NAME_RE = /^([ps])-([a-z0-9-]+)(_names)?$/
const NAMES_SUFFIX = '_names'

/**
 * The addresses a Docker network of Space station should be created with: the lower half of the block for
 * `p-<project>` and `s-<network>` (with the gateway and IP range set), the upper half for their `_names` twins, which
 * are always internal; a shared network's Internal applies to the network itself. Nothing (Docker picks) for a
 * network without a subnet, without a record, and for Space station's own edge and internal networks. Throws when the
 * stored settings cannot be read.
 */
export function networkSettingsFor(app: App, name: string): NetworkCreateSettings {
  const m = name === EDGE_NETWORK || name === INTERNAL_NETWORK ? null : NAME_RE.exec(name)
  if (!m) return { ipam: null, internal: false, pair: null }
  const kind: NetworkKind = m[1] === 'p' ? 'project' : 'shared'
  const slug = m[2] ?? ''
  const isNames = m[3] !== undefined
  const row =
    kind === 'project'
      ? app.db.get<{ s: string }>('SELECT network AS s FROM projects WHERE slug = :slug', { slug })
      : app.db.get<{ s: string }>('SELECT settings AS s FROM networks WHERE slug = :slug', { slug })
  const s = row ? parseNetworkSettings(row.s, kind, targetWords({ kind, slug })) : {}
  const halves = settingsHalves(s)
  if (isNames)
    return {
      ipam: halves && { Subnet: halves.names },
      internal: true,
      pair: halves && { name: name.slice(0, -NAMES_SUFFIX.length), subnet: halves.containers },
    }
  return {
    ipam: halves && {
      Subnet: halves.containers,
      ...(s.gateway ? { Gateway: s.gateway } : {}),
      ...(s.ipRange ? { IPRange: s.ipRange } : {}),
    },
    internal: !!s.internal,
    pair: halves && { name: `${name}${NAMES_SUFFIX}`, subnet: halves.names },
  }
}

/**
 * The labels of a network Space station creates with `ipam` (networkSettingsFor, createSettingsFor): `labels` with the
 * subnet and gateway it gives Docker recorded (LABEL.subnet, LABEL.gateway), and without those of the network it
 * replaces. Docker reports the addresses it picked just like those it was given, so these say which a save that leaves
 * them to Docker again must still change (networkState). A network put back as Docker had it keeps its own labels.
 */
export function settingsLabels(
  labels: Record<string, string>,
  ipam: NetworkCreateSettings['ipam'],
): Record<string, string> {
  const { [LABEL.subnet]: _subnet, [LABEL.gateway]: _gateway, ...rest } = labels
  return {
    ...rest,
    ...(ipam ? { [LABEL.subnet]: ipam.Subnet } : {}),
    ...(ipam?.Gateway ? { [LABEL.gateway]: ipam.Gateway } : {}),
  }
}

/** The other network of a pair (`p-shop` ↔ `p-shop_names`, `s-data` ↔ `s-data_names`); null for any other network. */
export function pairedNetwork(name: string): string | null {
  const m = name === EDGE_NETWORK || name === INTERNAL_NETWORK ? null : NAME_RE.exec(name)
  if (!m) return null
  return m[3] !== undefined ? name.slice(0, -NAMES_SUFFIX.length) : `${name}${NAMES_SUFFIX}`
}

/**
 * What ensureNetwork creates `name` with: networkSettingsFor's settings, but without the addresses (Docker picks, as
 * without settings) when the other network of its pair exists with another subnet than the settings give it. That
 * one was created before the settings changed, so the change is pending (state `differs`) until both are recreated;
 * giving this one its half now would apply the change to half the pair, which a deploy must never do, and its half
 * could even overlap the other one's old block. The twin is created only once a container is activated, so a first
 * deploy that failed leaves `p-<project>` without it. The caller holds the locks of both networks. Throws what Docker
 * answers about the other network but "not found".
 */
export async function createSettingsFor(app: App, name: string): Promise<NetworkCreateSettings> {
  const settings = networkSettingsFor(app, name)
  if (!settings.ipam || !settings.pair) return settings
  let info: DockerNetworkInfo
  try {
    info = (await app.docker.get().docker.getNetwork(settings.pair.name).inspect()) as DockerNetworkInfo
  } catch (err) {
    if (isNotFound(err)) return settings
    throw err
  }
  return dockerAddresses(app, info).subnet === settings.pair.subnet ? settings : { ...settings, ipam: null }
}

// ── Docker's side ────────────────────────────────────────────────────────────

/** A network as Docker lists it (GET /networks), the parts used here. */
export interface DockerNetworkInfo {
  Name: string
  Labels?: Record<string, string> | null
  Internal?: boolean
  IPAM?: { Config?: { Subnet?: string; Gateway?: string; IPRange?: string }[] | null } | null
}

/** Docker's networks, all of them (not only Space station's), or why they could not be listed. */
export type DockerNetworks = { networks: DockerNetworkInfo[] } | { error: string }

/** Why Docker could not be asked, in words: not connected, or what it answered. */
const dockerErrorText = (err: unknown): string =>
  err instanceof DockerUnavailableError ? `Docker is unavailable: ${err.message}` : dockerErrorMessage(err)

export async function listDockerNetworks(app: App): Promise<DockerNetworks> {
  try {
    return { networks: (await app.docker.get().docker.listNetworks()) as DockerNetworkInfo[] }
  } catch (err) {
    return { error: dockerErrorText(err) }
  }
}

/** A network's IPv4 addresses as Docker has them. */
export interface DockerAddresses {
  subnet: string | null
  gateway: string | null
  ipRange: string | null
  internal: boolean
  /** Created by this install. */
  ours: boolean
}

const cleanCidr = (text: string | undefined): string | null => {
  const c = text ? parseCidr(text) : null
  return c ? formatCidr(c) : null
}

/** A network's IPv4 addresses as Docker has them (its IPv4 IPAM entry), and whether this install created it. */
export function dockerAddresses(app: App, info: DockerNetworkInfo): DockerAddresses {
  // the IPv4 entry: a network with IPv6 has one more
  const v4 = (info.IPAM?.Config ?? []).find((c) => cleanCidr(c.Subnet) !== null)
  return {
    subnet: cleanCidr(v4?.Subnet),
    gateway: v4?.Gateway && parseIpv4(v4.Gateway) !== null ? v4.Gateway : null,
    ipRange: cleanCidr(v4?.IPRange),
    internal: !!info.Internal,
    ours: isOurs(info.Labels, app.instanceId),
  }
}

// ── problems ─────────────────────────────────────────────────────────────────

const subnetError = (message: string): NetworkProblem => ({ field: 'subnet', level: 'error', message })

/** The subnets the settings of other networks hold: `the project blog` → `10.20.0.0/24`. */
function storedBlocks(app: App): { kind: NetworkKind; id: string; slug: string; subnet: string }[] {
  const out: { kind: NetworkKind; id: string; slug: string; subnet: string }[] = []
  const rows: [NetworkKind, { id: string; slug: string; s: string }[]][] = [
    ['project', app.db.all('SELECT id, slug, network AS s FROM projects ORDER BY slug')],
    ['shared', app.db.all('SELECT id, slug, settings AS s FROM networks ORDER BY slug')],
  ]
  for (const [kind, list] of rows)
    for (const r of list) {
      let s: NetworkSettings
      try {
        s = parseNetworkSettings(r.s, kind, r.slug)
      } catch {
        continue // unreadable: its network is created without them, and its own page says so
      }
      if (s.subnet && parseCidr(s.subnet)) out.push({ kind, id: r.id, slug: r.slug, subnet: s.subnet })
    }
  return out
}

/**
 * Everything wrong with the settings: their own rules (networkSettingsProblems) and, for a valid subnet, what only
 * the server sees: an overlap with any network Docker has (Space station's or not, but the target's own two), with
 * the subnet another project or shared network is set to, and the server's LAN IP inside the block. Docker refuses
 * a network whose addresses overlap another's, so these are errors. Without Docker, a warning says the overlap with
 * its networks went unchecked. `target` without an id is a shared network not created yet (the New network dialog).
 */
export function checkNetworkProblems(
  app: App,
  target: { kind: NetworkKind; id?: string; slug?: string },
  input: NetworkSettings,
  docker: DockerNetworks,
): NetworkProblem[] {
  const settings = cleanNetworkSettings(input, target.kind)
  const problems = networkSettingsProblems(settings, target.kind)
  const block = settings.subnet
  if (!block || problems.some((p) => p.field === 'subnet' && p.level === 'error')) return problems
  const seen = new Set<string>()
  const add = (p: NetworkProblem) => {
    if (seen.has(p.message)) return
    seen.add(p.message)
    problems.push(p)
  }
  for (const other of storedBlocks(app)) {
    if (other.kind === target.kind && (other.id === target.id || other.slug === target.slug)) continue
    if (cidrOverlaps(block, other.subnet))
      add(subnetError(`Overlaps the addresses of ${targetWords(other)} (${other.subnet})`))
  }
  const own = target.slug ? Object.values(dockerNamesOf({ kind: target.kind, slug: target.slug })) : []
  if ('error' in docker)
    add({
      field: 'subnet',
      level: 'warning',
      message: `Not checked against Docker's networks: ${docker.error}`,
    })
  else
    for (const n of docker.networks) {
      if (own.includes(n.Name)) continue
      for (const c of n.IPAM?.Config ?? []) {
        const subnet = cleanCidr(c.Subnet)
        if (!subnet || !cidrOverlaps(block, subnet)) continue
        add(
          subnetError(
            `Overlaps the Docker network ${n.Name} (${subnet})${isOurs(n.Labels, app.instanceId) ? '' : ', which Space station did not create'}`,
          ),
        )
      }
    }
  const lan = app.settings.get('serverLanIp')
  if (lan && parseIpv4(lan) !== null && lan !== '0.0.0.0' && cidrContainsIp(block, lan))
    add(
      subnetError(
        `Holds the server's LAN IP ${lan}: the server would send traffic for it to this network instead of your LAN`,
      ),
    )
  return problems
}

// ── suggesting a block ───────────────────────────────────────────────────────

/**
 * Where Docker takes the addresses of networks created without a subnet when its daemon names no pools of its own
 * (`default-address-pools`): 172.17.0.0/16 to 172.31.0.0/16, then /20s of 192.168.0.0/16, as Docker documents them.
 * Swarm's overlay pool (10.0.0.0/8) is not counted: Space station creates local bridge networks only, and skipping
 * 10/8 would leave few blocks to suggest.
 */
export const DOCKER_DEFAULT_POOLS = [
  '172.17.0.0/16',
  '172.18.0.0/15',
  '172.20.0.0/14',
  '172.24.0.0/13',
  '192.168.0.0/16',
] as const

/**
 * Where networks.suggest looks, in order: from 10.20.0.0 (the block the form's examples use) to the end of 10.0.0.0/8,
 * then the other private ranges from their start, for a daemon whose own pools take 10/8. Only upward, so the same
 * networks give the same suggestion; a /8 is the one block that cannot start at or above 10.20.0.0, so it is 10.0.0.0/8.
 */
const SUGGEST_FROM: readonly { from: string; within: string }[] = [
  { from: '10.20.0.0', within: '10.0.0.0/8' },
  { from: '172.16.0.0', within: '172.16.0.0/12' },
  { from: '192.168.0.0', within: '192.168.0.0/16' },
]

/** Docker's address pools (`docker info`), or its documented defaults when the daemon names none. Throws Docker's error. */
async function dockerAddressPools(app: App): Promise<string[]> {
  const info = (await app.docker.get().docker.info()) as {
    DefaultAddressPools?: { Base?: string; Size?: number }[] | null
  }
  const pools = (info.DefaultAddressPools ?? []).map((p) => cleanCidr(p.Base)).filter((b) => b !== null)
  return pools.length ? pools : [...DOCKER_DEFAULT_POOLS]
}

/**
 * The first free block of `prefix` for a network (networks.suggest, the form's "Suggest a block"), from 10.20.0.0 up
 * (SUGGEST_FROM). It skips Docker's address pools, where Docker puts the networks it picks addresses for (a block
 * there may be free now and taken by the next network created without a subnet), the /16 around the server's LAN IP
 * (its neighbours on the LAN are likely there too), and every block checkNetworkProblems has anything to say about,
 * warnings included: an overlap with a Docker network or another network's settings. `target` is as checkNetworkProblems
 * takes it, so the network's own addresses are no overlap. Refused (NetworkSettingsError) when Docker cannot be asked,
 * since a block not checked against its networks may well be taken, and when no block of that size is free.
 */
export async function suggestBlock(
  app: App,
  target: { kind: NetworkKind; id?: string; slug?: string },
  prefix: number,
): Promise<string> {
  const docker = await listDockerNetworks(app)
  if ('error' in docker)
    throw new NetworkSettingsError(`Cannot suggest a block: ${docker.error}`, 'PRECONDITION_FAILED')
  let pools: string[]
  try {
    pools = await dockerAddressPools(app)
  } catch (err) {
    throw new NetworkSettingsError(`Cannot suggest a block: ${dockerErrorText(err)}`, 'PRECONDITION_FAILED')
  }
  const taken: Cidr[] = []
  const add = (block: string | null | undefined) => {
    const c = block ? parseCidr(block) : null
    if (c) taken.push(cidrBlock(c))
  }
  pools.forEach(add)
  const lan = parseIpv4(app.settings.get('serverLanIp') ?? '')
  if (lan !== null && lan !== 0) taken.push(cidrBlock({ address: lan, prefix: 16 }))
  // a first pass that jumps past what is taken; checkNetworkProblems below has the last word
  const own = target.slug ? Object.values(dockerNamesOf({ kind: target.kind, slug: target.slug })) : []
  for (const n of docker.networks)
    if (!own.includes(n.Name)) for (const c of n.IPAM?.Config ?? []) add(c.Subnet)
  for (const other of storedBlocks(app))
    if (!(other.kind === target.kind && (other.id === target.id || other.slug === target.slug)))
      add(other.subnet)
  const size = 2 ** (32 - prefix)
  const alignUp = (n: number) => Math.ceil(n / size) * size
  for (const range of SUGGEST_FROM) {
    const within = parseCidr(range.within) as Cidr
    if (prefix < within.prefix) continue
    const end = within.address + 2 ** (32 - within.prefix)
    const from = parseIpv4(range.from) as number
    // a block too big to fit above `from` (a /8 from 10.20.0.0) starts where it contains `from` instead: 10.0.0.0/8
    let address = alignUp(from) + size <= end ? alignUp(from) : Math.floor(from / size) * size
    while (address + size <= end) {
      const block: Cidr = { address, prefix }
      const hits = taken.filter((t) => cidrOverlaps(t, block))
      if (hits.length) {
        address = alignUp(Math.max(...hits.map((t) => t.address + 2 ** (32 - t.prefix))))
        continue
      }
      const subnet = formatCidr(block)
      if (checkNetworkProblems(app, target, { subnet }, docker).length === 0) return subnet
      address += size
    }
  }
  throw new NetworkSettingsError(
    `No free /${prefix} block: Docker's networks and address pools, other networks' settings and the LAN take every one from 10.20.0.0 up`,
    'PRECONDITION_FAILED',
  )
}

// ── state ────────────────────────────────────────────────────────────────────

/**
 * Whether Docker's networks match the settings:
 * - `not-created`: neither network exists (yet); the next deploy creates them with the settings;
 * - `in-sync`: each one that exists has what the settings ask for (a subnet the settings leave to Docker matches any
 *   Docker picked, but not one that earlier settings gave it, which its labels record: settingsLabels; a gateway they
 *   leave out is the first address of the half, so one earlier settings gave that is another; a twin not created yet
 *   is made with the settings when an active container first needs it);
 * - `differs`: Docker has other addresses, or another Internal; `differences` says what, in words. Nothing changes in
 *   Docker until the network is recreated;
 * - `foreign`: a Docker network of one of the two names was not created by Space station (`differences` names it).
 *   Space station never adopts or touches it, so deploys that need the network fail until it is removed or renamed
 *   outside Space station (ensureNetwork);
 * - `unknown`: Docker could not be asked (`error`).
 */
export interface NetworkState {
  state: 'not-created' | 'in-sync' | 'differs' | 'foreign' | 'unknown'
  /** What Docker has: the network and its names twin, each null when it does not exist. */
  docker: { network: DockerAddresses | null; names: DockerAddresses | null }
  differences: string[]
  error: string | null
}

/** The first address after a block's own (`10.20.0.0/25` → `10.20.0.1`): the gateway Docker gives it by default. */
function firstAddress(block: string): string | null {
  const c = parseCidr(block)
  return c ? formatIpv4(c.address + 1) : null
}

/** Compares the target's two Docker networks with the settings (see NetworkState). */
export function networkState(
  app: App,
  target: Pick<NetworkTarget, 'kind' | 'slug'>,
  input: NetworkSettings,
  docker: DockerNetworks,
): NetworkState {
  if ('error' in docker)
    return { state: 'unknown', docker: { network: null, names: null }, differences: [], error: docker.error }
  const settings = cleanNetworkSettings(input, target.kind)
  const names = dockerNamesOf(target)
  const info = (name: string) => docker.networks.find((n) => n.Name === name)
  const find = (name: string) => {
    const i = info(name)
    return i ? dockerAddresses(app, i) : null
  }
  const found = { network: find(names.network), names: find(names.names) }
  const halves = settingsHalves(settings)
  const wanted: [string, DockerAddresses | null, Omit<DockerAddresses, 'ours'>][] = [
    [
      names.network,
      found.network,
      {
        subnet: halves?.containers ?? null,
        gateway: settings.gateway ?? null,
        ipRange: settings.ipRange ?? null,
        internal: !!settings.internal,
      },
    ],
    [
      names.names,
      found.names,
      { subnet: halves?.names ?? null, gateway: null, ipRange: null, internal: true },
    ],
  ]
  const differences: string[] = []
  for (const [name, has, want] of wanted) {
    if (!has) continue
    if (!has.ours) {
      differences.push(`${name} is a Docker network Space station did not create`)
      continue
    }
    // what earlier settings gave Docker: still there when the settings now leave it to Docker
    const labels = info(name)?.Labels ?? {}
    if (want.subnet && has.subnet !== want.subnet)
      differences.push(`${name}: Docker has the subnet ${has.subnet ?? 'none'}, the settings ${want.subnet}`)
    else if (!want.subnet && labels[LABEL.subnet])
      differences.push(
        `${name}: Docker has the subnet ${has.subnet ?? labels[LABEL.subnet]} of earlier settings, the settings leave it to Docker`,
      )
    if (want.gateway && has.gateway !== want.gateway)
      differences.push(
        `${name}: Docker has the gateway ${has.gateway ?? 'none'}, the settings ${want.gateway}`,
      )
    else if (!want.gateway && want.subnet && has.subnet === want.subnet) {
      // none set: the first address of the half, as the form says; one earlier settings gave that is no difference
      // (with another subnet, the subnet's difference says it all: the gateway is in it)
      const given = labels[LABEL.gateway]
      const first = firstAddress(want.subnet)
      if (given && given !== first)
        differences.push(
          `${name}: Docker has the gateway ${has.gateway ?? given} of earlier settings, the settings the first address${first ? `, ${first}` : ''}`,
        )
    }
    if (want.ipRange !== has.ipRange)
      differences.push(
        `${name}: Docker has ${has.ipRange ? `the IP range ${has.ipRange}` : 'no IP range'}, the settings ${want.ipRange ?? 'none'}`,
      )
    if (want.internal !== has.internal)
      differences.push(
        want.internal
          ? `${name}: internal in the settings, not in Docker`
          : `${name}: internal in Docker, not in the settings`,
      )
  }
  const foreign = [found.network, found.names].some((n) => n && !n.ours)
  return {
    state:
      !found.network && !found.names
        ? 'not-created'
        : foreign
          ? 'foreign'
          : differences.length
            ? 'differs'
            : 'in-sync',
    docker: found,
    differences,
    error: null,
  }
}

// ── members ──────────────────────────────────────────────────────────────────

/** A service on the network, by Space station's records, with its addresses there when Docker has a container. */
export interface NetworkMember {
  serviceId: string
  projectSlug: string
  serviceSlug: string
  name: string
  /** `project/service` */
  label: string
  status: ServiceStatus
  /** Why it is listed (core/usage.ts): applied settings, staged changes only, or its current deployment only. */
  via: UsageVia
  /** It stops using the network once its project's staged changes are applied. */
  leaving: boolean
  /** Its container's address on the network, and on the names twin (the active container only is on that). */
  ip: string | null
  namesIp: string | null
}

/** A container on the network that is no member's: one Space station did not create, which it never touches, say. */
export interface OtherContainer {
  id: string
  name: string
  ip: string | null
  namesIp: string | null
  /** Why it is not a member, in a few words. */
  why: string
}

export interface NetworkMembers {
  members: NetworkMember[]
  others: OtherContainer[]
}

/** Containers on the target's networks, as Docker lists them; null when it could not be asked. */
export type NetworkContainers = Docker.ContainerInfo[] | null

/** The containers on any of these networks, stopped ones too, in one call; null without Docker. */
export async function containersOn(app: App, names: readonly string[]): Promise<NetworkContainers> {
  if (names.length === 0) return []
  try {
    return await app.docker.get().docker.listContainers({ all: true, filters: { network: [...names] } })
  } catch {
    return null
  }
}

const ipOn = (c: Docker.ContainerInfo, network: string): string | null =>
  c.NetworkSettings?.Networks?.[network]?.IPAddress || null

/**
 * How one of a service's containers ranks for the one whose addresses are shown (lower first): the active container
 * (the engine's), else one that runs, else any (earlier deployments are kept stopped). networkMembers and
 * serviceAddresses pick by it, so a member's address on the Networks page is the one its service sheet shows.
 */
export function containerRank(c: Pick<Docker.ContainerInfo, 'Id' | 'State'>, active: string | null): number {
  return c.Id === active ? 0 : c.State === 'running' ? 1 : 2
}

/**
 * The members of a network: the services `uses` lists (core/usage.ts), each with its status and the addresses of its
 * container there (the active one when it is on the network, else one that runs, else any), and the other containers
 * Docker has on the network or its twin: those Space station did not create, and containers of services that no
 * longer use it. Space station's probe helpers are left out, and so are the other containers of a member (earlier
 * deployments, kept stopped).
 */
export function networkMembers(
  app: App,
  target: Pick<NetworkTarget, 'kind' | 'slug'>,
  uses: readonly ResourceUse[],
  services: ReadonlyMap<string, Service>,
  containers: NetworkContainers,
): NetworkMembers {
  const names = dockerNamesOf(target)
  // one list may hold the containers of several networks' (reportContext)
  const on = (containers ?? []).filter(
    (c) => c.NetworkSettings?.Networks?.[names.network] || c.NetworkSettings?.Networks?.[names.names],
  )
  const members = uses.map((u) => {
    const svc = services.get(u.serviceId)
    const st = svc ? app.engine.status(svc) : null
    const member: NetworkMember = {
      serviceId: u.serviceId,
      projectSlug: u.projectSlug,
      serviceSlug: u.serviceSlug,
      name: svc?.name ?? u.serviceSlug,
      label: u.label,
      status: st?.status ?? 'new',
      via: u.via,
      leaving: u.leaving,
      ip: null,
      namesIp: null,
    }
    return {
      serviceId: u.serviceId,
      active: st?.active?.container_id ?? null,
      member,
      rank: Number.POSITIVE_INFINITY,
    }
  })
  const byService = new Map(members.map((m) => [m.serviceId, m]))
  const others: OtherContainer[] = []
  for (const c of on) {
    const name = c.Names?.[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12)
    const ours = isOurs(c.Labels, app.instanceId)
    const role = c.Labels?.[LABEL.role]
    if (ours && role === 'probe') continue
    const ip = ipOn(c, names.network)
    const namesIp = ipOn(c, names.names)
    const serviceId = ours && role === 'service' ? c.Labels?.[LABEL.serviceId] : undefined
    const m = serviceId ? byService.get(serviceId) : undefined
    if (m) {
      const rank = containerRank(c, m.active)
      if (rank < m.rank) {
        m.rank = rank
        m.member.ip = ip
        m.member.namesIp = namesIp
      }
      continue
    }
    const why = !ours
      ? 'not created by Space station'
      : serviceId
        ? `a container of ${labelOf(app, serviceId)}, which no longer uses this network`
        : 'a container of Space station'
    others.push({ id: c.Id, name, ip, namesIp, why })
  }
  return { members: members.map((m) => m.member), others }
}

/** `project/service`, or "a deleted service" (infra.ts serviceLabel, which imports this file). */
function labelOf(app: App, serviceId: string): string {
  const row = app.db.get<{ p: string; s: string }>(
    'SELECT p.slug AS p, s.slug AS s FROM services s JOIN projects p ON p.id = s.project_id WHERE s.id = :id',
    { id: serviceId },
  )
  return row ? `${row.p}/${row.s}` : 'a deleted service'
}

// ── a service's addresses ────────────────────────────────────────────────────

/** A service's container on one network of Space station: its project's own network, or a shared one. */
export interface ServiceNetworkAddress {
  /** The Docker network, `p-shop` or `s-data`. */
  network: string
  kind: NetworkKind
  /** The project's or the shared network's slug. */
  slug: string
  /** The container's address there, and on the network's private-names twin; null while it is stopped, say. */
  ip: string | null
  namesIp: string | null
}

/**
 * What services.addresses answers: the networks of the service's container (one entry per project or shared network,
 * the project's first, then the shared ones by slug), empty without a container or in host network mode. When Docker
 * cannot be asked, `unavailable` says why and `networks` is empty; it is null when Docker answered.
 */
export interface ServiceAddresses {
  unavailable: string | null
  networks: ServiceNetworkAddress[]
}

/** The project or shared network a Docker network name belongs to, and whether it is the `_names` twin. */
function pairOf(name: string): { kind: NetworkKind; slug: string; names: boolean } | null {
  const m = name === EDGE_NETWORK || name === INTERNAL_NETWORK ? null : NAME_RE.exec(name)
  if (!m) return null
  return { kind: m[1] === 'p' ? 'project' : 'shared', slug: m[2] ?? '', names: m[3] !== undefined }
}

/**
 * The addresses of a service's container on its networks, as the Networks section of its sheet shows them: the
 * container picked as networkMembers picks a member's (containerRank), from one list of the service's containers.
 * The proxy's networks (edge, internal) are not listed: the user's services never reach each other there. Only reads.
 */
export async function serviceAddresses(app: App, svc: Service): Promise<ServiceAddresses> {
  let list: Docker.ContainerInfo[]
  try {
    list = await app.docker.get().docker.listContainers({
      all: true,
      filters: {
        label: [
          `${LABEL.managed}=true`,
          `${LABEL.instance}=${app.instanceId}`,
          `${LABEL.serviceId}=${svc.id}`,
          `${LABEL.role}=service`,
        ],
      },
    })
  } catch (err) {
    return { unavailable: dockerErrorText(err), networks: [] }
  }
  const active = app.engine.status(svc).active?.container_id ?? null
  let picked: Docker.ContainerInfo | null = null
  for (const c of list) {
    // the filter says so already; checked again as every other read of Space station's containers is
    if (!isOurs(c.Labels, app.instanceId) || c.Labels?.[LABEL.serviceId] !== svc.id) continue
    if (!picked || containerRank(c, active) < containerRank(picked, active)) picked = c
  }
  if (!picked || picked.HostConfig?.NetworkMode === 'host') return { unavailable: null, networks: [] }
  const byPair = new Map<string, ServiceNetworkAddress>()
  for (const name of Object.keys(picked.NetworkSettings?.Networks ?? {})) {
    const pair = pairOf(name)
    if (!pair) continue
    const network = pair.names ? name.slice(0, -NAMES_SUFFIX.length) : name
    const entry = byPair.get(network) ?? {
      network,
      kind: pair.kind,
      slug: pair.slug,
      ip: null,
      namesIp: null,
    }
    if (pair.names) entry.namesIp = ipOn(picked, name)
    else entry.ip = ipOn(picked, name)
    byPair.set(network, entry)
  }
  const networks = [...byPair.values()].sort((a, b) =>
    a.kind !== b.kind ? (a.kind === 'project' ? -1 : 1) : a.slug.localeCompare(b.slug),
  )
  return { unavailable: null, networks }
}

// ── one network, all of it ───────────────────────────────────────────────────

/** What the settings page of a network shows. */
export interface NetworkReport {
  settings: NetworkSettings
  halves: SubnetHalves | null
  dockerNames: { network: string; names: string }
  state: NetworkState
  members: NetworkMember[]
  others: OtherContainer[]
  /**
   * A recreate of these networks that did not finish and could not be undone (engine/network-recreate.ts: Docker
   * went away halfway, say): Space station tries it again at its next start (and puts the old networks back if that
   * fails), and Recreate network tries it now. Null otherwise, and while one runs (`recreating`).
   */
  unfinishedRecreate: { startedAt: number } | null
  /** A recreate of these networks is running in this process now: its marker is no unfinished one. */
  recreating: boolean
}

/**
 * The pairs (by the name of their network, `p-shop`) that a recreate is running on in this process, per app:
 * engine/network-recreate.ts adds one under the pair's network locks before it writes its marker and takes it away
 * once the run is over, so only a marker of a pair not listed here is a recreate that did not finish.
 */
const recreating = new WeakMap<App, Set<string>>()

/** Marks a recreate of the pair of `network` as running until the returned function is called. */
export function markRecreating(app: App, network: string): () => void {
  let running = recreating.get(app)
  if (!running) {
    running = new Set()
    recreating.set(app, running)
  }
  running.add(network)
  return () => {
    running.delete(network)
  }
}

/** Whether a recreate of the pair of `network` is running in this process now. */
export const isRecreating = (app: App, network: string): boolean => recreating.get(app)?.has(network) ?? false

/** What reports share when there are several (the Networks page): Docker's networks and containers, and usage. */
export interface ReportContext {
  docker: DockerNetworks
  containers: NetworkContainers
  usage: Usage
  services: ReadonlyMap<string, Service>
}

/** Reads once what reportFor needs for the targets. */
export async function reportContext(app: App, targets: readonly NetworkTarget[]): Promise<ReportContext> {
  const docker = await listDockerNetworks(app)
  const wanted = targets.flatMap((t) => Object.values(dockerNamesOf(t)))
  const existing = 'error' in docker ? [] : wanted.filter((n) => docker.networks.some((d) => d.Name === n))
  return {
    docker,
    containers: 'error' in docker ? null : await containersOn(app, existing),
    usage: usage(app),
    services: new Map(listAllServices(app).map((s) => [s.id, s])),
  }
}

export function reportFor(
  app: App,
  target: NetworkTarget,
  settings: NetworkSettings,
  ctx: ReportContext,
): NetworkReport {
  const uses =
    (target.kind === 'project'
      ? ctx.usage.projectNetworks.get(target.id)
      : ctx.usage.networks.get(target.slug)) ?? []
  const dockerNames = dockerNamesOf(target)
  const running = isRecreating(app, dockerNames.network)
  // the marker of engine/network-recreate.ts, read here rather than imported: that file builds on this one. A run
  // has its marker from start to end; only one no run holds did not finish
  const unfinished = running
    ? undefined
    : app.db.get<{ t: number }>('SELECT started_at AS t FROM network_recreates WHERE network = :n', {
        n: dockerNames.network,
      })
  return {
    settings,
    halves: settingsHalves(settings),
    dockerNames,
    state: networkState(app, target, settings, ctx.docker),
    ...networkMembers(app, target, uses, ctx.services, ctx.containers),
    unfinishedRecreate: unfinished ? { startedAt: unfinished.t } : null,
    recreating: running,
  }
}

/**
 * A report for a network whose own could not be made (reportFor threw), so a list of networks still answers for the
 * others: Docker's side compared with no settings, as for settings that cannot be read, and no members. The list
 * says why next to it (`unreadable`).
 */
export function bareReport(app: App, target: NetworkTarget, ctx: ReportContext): NetworkReport {
  const dockerNames = dockerNamesOf(target)
  return {
    settings: {},
    halves: null,
    dockerNames,
    state: networkState(app, target, {}, ctx.docker),
    members: [],
    others: [],
    unfinishedRecreate: null,
    recreating: isRecreating(app, dockerNames.network),
  }
}

// ── saving ───────────────────────────────────────────────────────────────────

/** A save refused; the message says why (each problem on a line of its own). */
export class NetworkSettingsError extends Error {
  override name = 'NetworkSettingsError'
  readonly code: 'BAD_REQUEST' | 'NOT_FOUND' | 'PRECONDITION_FAILED'

  constructor(message: string, code: NetworkSettingsError['code'] = 'BAD_REQUEST') {
    super(message)
    this.code = code
  }
}

/**
 * How a save went, by the state of Docker's networks just after it (NetworkState):
 * - `unchanged`: the settings were already these;
 * - `saved`: stored, and Docker's networks either do not exist yet (the next deploy creates them with these) or
 *   already match them;
 * - `pending`: stored, but Docker's networks exist with other addresses (`state.differences`) and keep them until
 *   they are recreated. Deploys go on using them as they are;
 * - `foreign`: stored, but a Docker network of one of the names was not created by Space station: deploys that need
 *   it fail until it is removed or renamed outside Space station;
 * - `unchecked`: stored, but Docker could not be asked whether its networks exist (`state.error`; a save without a
 *   subnet does not need Docker). If they do, they keep their addresses as with `pending`.
 */
export interface SaveNetworkResult {
  outcome: 'unchanged' | 'saved' | 'pending' | 'foreign' | 'unchecked'
  settings: NetworkSettings
  state: NetworkState
  /** The warnings of the settings saved (a block outside the private ranges, say). */
  warnings: string[]
}

/**
 * One more key every save takes, so two saves never check their overlaps against each other's old settings; a
 * recreate (engine/network-recreate.ts) takes it too, as it checks the settings it applies.
 */
export const SAVES = '~settings'

/** A save's outcome by the state after it, with what the audit log adds for it. */
const OUTCOMES: Record<NetworkState['state'], [SaveNetworkResult['outcome'], string]> = {
  'not-created': ['saved', ''],
  'in-sync': ['saved', ''],
  differs: ['pending', 'not applied yet: the Docker networks exist with other addresses'],
  foreign: ['foreign', 'a Docker network of its name was not created by Space station'],
  unknown: ['unchecked', 'not checked against Docker, which could not be asked'],
}

const FIELDS: [keyof Omit<NetworkSettings, 'internal'>, string][] = [
  ['subnet', 'subnet'],
  ['gateway', 'gateway'],
  ['ipRange', 'IP range'],
]

/** `subnet Docker's choice → 10.20.0.0/24; internal on`, for the audit log. */
export function describeSettingsChange(before: NetworkSettings, after: NetworkSettings): string {
  const parts = FIELDS.flatMap(([key, label]) =>
    before[key] === after[key]
      ? []
      : [`${label} ${before[key] ?? "Docker's choice"} → ${after[key] ?? "Docker's choice"}`],
  )
  if (!!before.internal !== !!after.internal) parts.push(`internal ${after.internal ? 'on' : 'off'}`)
  return parts.join('; ')
}

/** The two networks of the target as Docker has them now, by inspecting each. */
async function inspectBoth(app: App, target: NetworkTarget): Promise<DockerNetworks> {
  let docker: Docker
  try {
    docker = app.docker.get().docker
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
  const networks: DockerNetworkInfo[] = []
  for (const name of Object.values(dockerNamesOf(target)))
    try {
      networks.push((await docker.getNetwork(name).inspect()) as DockerNetworkInfo)
    } catch (err) {
      if (!isNotFound(err)) return { error: dockerErrorMessage(err) }
    }
  return { networks }
}

/**
 * Saves a network's settings after checking them (checkNetworkProblems; errors refuse the save, with each on a line).
 * It holds the locks of the projects that use the network (the project's own, or every project whose services use
 * the shared network: core/usage.ts) and the network's own locks, so no deploy creates the network between the check
 * and the save, and two saves never miss each other's overlap. After saving it inspects both networks again: when
 * they exist with other addresses the outcome is `pending` (see SaveNetworkResult). A subnet is not saved while
 * Docker cannot be asked: its overlap with Docker's networks would go unchecked. Audited as `project.network` or
 * `network.update`; browsers refetch through a `networks` change.
 */
export async function saveNetworkSettings(
  app: App,
  target: NetworkTarget,
  input: NetworkSettings,
  who: { actor: string; ip?: string },
): Promise<SaveNetworkResult> {
  const settings = cleanNetworkSettings(input, target.kind)
  const projectIds =
    target.kind === 'project'
      ? [target.id]
      : (usage(app).networks.get(target.slug) ?? []).map((u) => u.projectId)
  const names = dockerNamesOf(target)
  return withProjectLocks(projectIds, () =>
    withNetworkLocks([names.network, names.names, SAVES], async () => {
      const before = storedNetworkSettings(app, target)
      if (!before)
        throw new NetworkSettingsError(
          target.kind === 'project' ? 'Project not found' : 'Network not found',
          'NOT_FOUND',
        )
      if (sameNetworkSettings(before, settings))
        return {
          outcome: 'unchanged',
          settings,
          state: networkState(app, target, settings, await inspectBoth(app, target)),
          warnings: [],
        }
      const docker = await listDockerNetworks(app)
      if ('error' in docker && settings.subnet)
        throw new NetworkSettingsError(
          `Cannot check the subnet against Docker's networks: ${docker.error}. Try again once Docker is back.`,
          'PRECONDITION_FAILED',
        )
      const problems = checkNetworkProblems(app, target, settings, docker)
      const errors = problems.filter((p) => p.level === 'error')
      if (errors.length) throw new NetworkSettingsError(errors.map((p) => p.message).join('\n'))

      const json = JSON.stringify(settings)
      if (target.kind === 'project')
        app.db.run('UPDATE projects SET network = :n, updated_at = :t WHERE id = :id', {
          n: json,
          t: Date.now(),
          id: target.id,
        })
      else app.db.run('UPDATE networks SET settings = :n WHERE id = :id', { n: json, id: target.id })

      // inspected again after the save: under the network locks no deploy can have created them since the check, but
      // they may have existed all along, and then Docker keeps their addresses
      const state = networkState(app, target, settings, await inspectBoth(app, target))
      const [outcome, note] = OUTCOMES[state.state]
      audit(app.db, {
        actor: who.actor,
        action: target.kind === 'project' ? 'project.network' : 'network.update',
        target: target.slug,
        detail: [describeSettingsChange(before, settings), note].filter(Boolean).join('; '),
        ip: who.ip,
      })
      app.bus.change({ kind: 'networks' })
      return {
        outcome,
        settings,
        state,
        warnings: problems.filter((p) => p.level === 'warning').map((p) => p.message),
      }
    }),
  )
}

/**
 * Creates a shared network's record (networks.create), with address settings when given, checked as a save checks
 * them, under the same locks; its Docker networks come with the first deploy that uses it. Refuses a slug that is
 * taken. Audited as `network.create`.
 */
export async function createSharedNetwork(
  app: App,
  input: { slug: string; description: string; settings: NetworkSettings },
  who: { actor: string; ip?: string },
): Promise<{ id: string; warnings: string[] }> {
  const settings = cleanNetworkSettings(input.settings, 'shared')
  const names = dockerNamesOf({ kind: 'shared', slug: input.slug })
  return withNetworkLocks([names.network, names.names, SAVES], async () => {
    if (app.db.get('SELECT 1 FROM networks WHERE slug = :s', { s: input.slug }))
      throw new NetworkSettingsError(`Network ${input.slug} already exists`)
    const docker: DockerNetworks = settings.subnet ? await listDockerNetworks(app) : { networks: [] }
    if ('error' in docker)
      throw new NetworkSettingsError(
        `Cannot check the subnet against Docker's networks: ${docker.error}. Try again once Docker is back.`,
        'PRECONDITION_FAILED',
      )
    const problems = checkNetworkProblems(app, { kind: 'shared', slug: input.slug }, settings, docker)
    const errors = problems.filter((p) => p.level === 'error')
    if (errors.length) throw new NetworkSettingsError(errors.map((p) => p.message).join('\n'))
    const id = newId()
    app.db.run(
      'INSERT INTO networks (id, slug, description, settings, created_at) VALUES (:id, :s, :d, :n, :t)',
      { id, s: input.slug, d: input.description, n: JSON.stringify(settings), t: Date.now() },
    )
    const described = describeSettingsChange({}, settings)
    audit(app.db, {
      actor: who.actor,
      action: 'network.create',
      target: input.slug,
      detail: described,
      ip: who.ip,
    })
    app.bus.change({ kind: 'networks' })
    return { id, warnings: problems.map((p) => p.message) }
  })
}
