/**
 * What the network settings form says (features/network-settings.tsx): the form's fields as text and back (the
 * Addresses toggle, the prefix select, the "Use …" block), the problems to show under each field (the rules at once,
 * in the browser; overlaps once the server has checked what is typed) and the positive state when there are none, the
 * block's details, the state's pill and its explanation, the addresses Docker's networks have (lib/usage.ts marks the
 * members), what the Networks page's list shows of each network, and what the recreate's button and dialog say. The
 * server's answers are projects.network, networks.list, networks.projects, networks.check
 * (apps/server/src/engine/networks.ts) and networks.recreatePreview (engine/network-recreate.ts). Pure, so the unit
 * tests import it (no imports from the web app).
 */
import {
  type Cidr,
  cidrBlock,
  cidrContainsIp,
  cleanNetworkSettings,
  formatCidr,
  formatIpv4,
  isAligned,
  type NetworkField,
  type NetworkKind,
  type NetworkProblem,
  type NetworkSettings,
  networkSettingsProblems,
  parseCidr,
  parseIpv4,
  SUBNET_MAX_PREFIX,
  SUBNET_MIN_PREFIX,
  type SubnetHalves,
  sameNetworkSettings,
  settingsHalves,
  type Tone,
} from '@space-station/shared'

/**
 * The form's fields, as typed. `mode` is the Addresses toggle: `auto` leaves the addresses to Docker and stands for
 * no subnet, gateway or IP range, whatever the hidden fields still hold (switching back to Custom shows them again);
 * Internal is not an address and counts in both.
 */
export interface NetworkDraft {
  mode: 'auto' | 'custom'
  subnet: string
  gateway: string
  ipRange: string
  internal: boolean
}

/** The draft of stored settings: Custom when they have a subnet (a gateway or an IP range needs one). */
export const draftOf = (s: NetworkSettings): NetworkDraft => ({
  mode: s.subnet ? 'custom' : 'auto',
  subnet: s.subnet ?? '',
  gateway: s.gateway ?? '',
  ipRange: s.ipRange ?? '',
  internal: !!s.internal,
})

/**
 * The settings the draft stands for: cleaned, so empty fields are not set and a project's take no IP range; in
 * Automatic mode only Internal.
 */
export const settingsOf = (d: NetworkDraft, kind: NetworkKind): NetworkSettings =>
  cleanNetworkSettings(d.mode === 'auto' ? { internal: d.internal } : d, kind)

/** Whether the draft changes the saved settings. */
export const draftChanged = (d: NetworkDraft, saved: NetworkSettings, kind: NetworkKind): boolean =>
  !sameNetworkSettings(settingsOf(d, kind), cleanNetworkSettings(saved, kind))

/**
 * The problems to show for the draft, per field: the rules' own at once, and the server's check (overlaps with
 * Docker's networks and other networks, the LAN IP) when it answered for exactly these settings; until then the
 * server's last answer does not count, since it was about other ones. The server repeats the rules: each message is
 * shown once.
 */
export function draftProblems(
  d: NetworkDraft,
  kind: NetworkKind,
  checked: { settings: NetworkSettings; problems: readonly NetworkProblem[] } | null,
): NetworkProblem[] {
  const settings = settingsOf(d, kind)
  const out = networkSettingsProblems(settings, kind)
  if (checked && sameNetworkSettings(checked.settings, settings))
    for (const p of checked.problems) if (!out.some((o) => o.message === p.message)) out.push(p)
  return out
}

export const fieldProblems = (problems: readonly NetworkProblem[], field: NetworkField): NetworkProblem[] =>
  problems.filter((p) => p.field === field)

export const hasErrors = (problems: readonly NetworkProblem[]): boolean =>
  problems.some((p) => p.level === 'error')

/**
 * Whether the Save button of a network's form waits: nothing changed, a save is running, or the changed address
 * settings have errors. Unchanged settings with errors do not hold back another change (a shared network's
 * description): they are not sent, and the server's check (an overlap with a network created since) may fault the
 * settings stored before.
 */
export const saveDisabled = (o: {
  changed: boolean
  extraChanged: boolean
  problems: readonly NetworkProblem[]
  pending: boolean
}): boolean => (!o.changed && !o.extraChanged) || (o.changed && hasErrors(o.problems)) || o.pending

/**
 * Whether the server found nothing in the way of the draft's block: it answered for exactly these settings, and
 * neither the rules nor the server fault the subnet. A warning of the rules' own (a block outside the private
 * ranges) does not count: it is no overlap. The server's warning that Docker could not be asked does, as then
 * nothing was checked. The positive state's condition (NO_OVERLAP_TEXT).
 */
export function noOverlap(
  d: NetworkDraft,
  kind: NetworkKind,
  checked: { settings: NetworkSettings; problems: readonly NetworkProblem[] } | null,
): boolean {
  const settings = settingsOf(d, kind)
  if (!settings.subnet || !checked || !sameNetworkSettings(checked.settings, settings)) return false
  const rules = networkSettingsProblems(settings, kind).filter((p) => p.field === 'subnet')
  if (hasErrors(rules)) return false
  return !checked.problems.some((p) => p.field === 'subnet' && !rules.some((r) => r.message === p.message))
}

/** The positive state under the subnet, and what it cannot know (in an InfoTip beside it). */
export const NO_OVERLAP_TEXT = "No overlap with Docker's networks or other networks' settings"
export const NO_OVERLAP_INFO =
  "Space station checks Docker's networks, the other networks' settings and the server's LAN IP. It cannot see your VPNs or the other networks on your LAN: make sure they do not use this block."

/** The prefix lengths the prefix select offers, /8 to /26 (the rules' range). */
export const SUBNET_PREFIXES: readonly number[] = Array.from(
  { length: SUBNET_MAX_PREFIX - SUBNET_MIN_PREFIX + 1 },
  (_, i) => SUBNET_MIN_PREFIX + i,
)

/** The block the select starts a suggestion with when the subnet has no prefix of its own. */
export const DEFAULT_PREFIX = 24

/**
 * The prefix the select shows for what is typed in Subnet: the number after the slash, when it is one the select
 * offers. Anything else (no slash, /27, /4) selects nothing, so the field's own message says what is wrong rather
 * than a select that seems to have fixed it.
 */
export function subnetPrefix(subnet: string): number | null {
  const m = /\/(\d{1,2})$/.exec(subnet.trim())
  const n = m ? Number(m[1]) : Number.NaN
  return n >= SUBNET_MIN_PREFIX && n <= SUBNET_MAX_PREFIX && String(n) === m?.[1] ? n : null
}

/**
 * Subnet with the prefix the select picked: the address typed stays (an address that no longer starts its block
 * gets the "Use …" button), and the prefix replaces the one after the slash or is added.
 */
export function withPrefix(subnet: string, prefix: number): string {
  const text = subnet.trim()
  const slash = text.indexOf('/')
  return `${slash === -1 ? text : text.slice(0, slash)}/${prefix}`
}

/**
 * The block a subnet written from another of its addresses names (`10.20.0.5/24` → `10.20.0.0/24`), for the "Use …"
 * button; null when it is aligned, not a block, or of a size the rules refuse anyway (their message comes first).
 */
export function alignedBlock(subnet: string): string | null {
  const c = parseCidr(subnet)
  if (!c || isAligned(c) || c.prefix < SUBNET_MIN_PREFIX || c.prefix > SUBNET_MAX_PREFIX) return null
  return formatCidr(cidrBlock(c))
}

const blockRange = (c: Cidr): [number, number] => {
  const b = cidrBlock(c)
  return [b.address, b.address + 2 ** (32 - b.prefix) - 1]
}

/**
 * What the containers' half holds, beside the halves: `Gateway 10.20.0.1 · Range 10.20.0.0/25 · 125 usable
 * addresses`. The gateway is the one set or Docker's (the half's first address after its own), the range is the IP
 * range or the whole half, and the count is what Docker can give containers from it: the range without the half's
 * own address, its broadcast address and the gateway. Null unless the settings are valid and have a subnet.
 */
export function halvesDetailText(settings: NetworkSettings, kind: NetworkKind): string | null {
  const halves = settingsHalves(settings)
  if (!halves || hasErrors(networkSettingsProblems(settings, kind))) return null
  const half = parseCidr(halves.containers) as Cidr
  const [first, last] = blockRange(half)
  const gateway = settings.gateway ? (parseIpv4(settings.gateway) as number) : first + 1
  const range = settings.ipRange ? (parseCidr(settings.ipRange) as Cidr) : half
  const [from, to] = blockRange(range)
  const taken = [first, last, gateway].filter((ip) => cidrContainsIp(range, ip)).length
  const usable = Math.max(0, to - from + 1 - taken)
  return [
    `Gateway ${formatIpv4(gateway)}`,
    `Range ${formatCidr(cidrBlock(range))}`,
    `${usable} usable ${usable === 1 ? 'address' : 'addresses'}`,
  ].join(' · ')
}

/** `Containers: 10.20.0.0/25 · Private names: 10.20.0.128/25`; Docker's choice without a subnet. */
export function halvesText(halves: SubnetHalves | null): string {
  return halves
    ? `Containers: ${halves.containers} · Private names: ${halves.names}`
    : 'No subnet: Docker picks the addresses of the network and of its private names network'
}

/** engine/networks.ts NetworkState['state']. */
export type NetworkStateKind = 'not-created' | 'in-sync' | 'differs' | 'foreign' | 'unknown'

/** The state's pill. */
export function stateMark(state: NetworkStateKind): { label: string; tone: Tone } {
  switch (state) {
    case 'not-created':
      return { label: 'Not created yet', tone: 'muted' }
    case 'in-sync':
      return { label: 'In sync with Docker', tone: 'success' }
    case 'differs':
      return { label: 'Differs from Docker', tone: 'warning' }
    case 'foreign':
      return { label: 'Name taken in Docker', tone: 'danger' }
    default:
      return { label: 'Docker not reachable', tone: 'muted' }
  }
}

/** What the state means for the user, in a sentence or two. */
export function stateText(state: NetworkStateKind, kind: NetworkKind): string {
  const deploy = kind === 'project' ? 'first deploy' : 'first deploy of a service that joins it'
  switch (state) {
    case 'not-created':
      return `Docker has neither network yet: the ${deploy} creates them with these settings.`
    case 'in-sync':
      return "Docker's networks match these settings."
    case 'differs':
      return 'These settings are not applied: nothing changed in Docker, its networks keep the addresses they were created with, and deploys go on using them as they are, until you recreate the networks.'
    case 'foreign':
      return 'A Docker network of this name was not created by Space station, which never touches it: deploys that need the network fail until it is removed or renamed outside Space station.'
    default:
      return 'Docker could not be asked whether its networks have these addresses.'
  }
}

/** A network's addresses as Docker has them (engine/networks.ts DockerAddresses), as far as these helpers read it. */
export interface DockerAddressesLike {
  subnet: string | null
  gateway: string | null
  ipRange: string | null
  internal: boolean
  ours: boolean
}

/**
 * A network's addresses in the Networks page's list: Docker's while Space station's network exists (they are what the
 * containers have, whatever the settings say), else the settings' block, else none (`subnet` null: "Automatic", as
 * Docker picks them at the first deploy). A network of the name that is not Space station's has someone else's
 * addresses, so the settings' are shown then. `custom` says the settings have a block of their own.
 */
export function listedAddresses(r: {
  settings: NetworkSettings
  halves: SubnetHalves | null
  state: { docker: { network: DockerAddressesLike | null; names: DockerAddressesLike | null } }
}): { subnet: string | null; detail: string | null; custom: boolean } {
  const custom = !!r.settings.subnet
  const { network, names } = r.state.docker
  if (network?.ours && network.subnet) {
    const detail = [
      network.gateway && `Gateway ${network.gateway}`,
      names?.ours && names.subnet && `Private names ${names.subnet}`,
    ].filter(Boolean)
    return { subnet: network.subnet, detail: detail.length ? detail.join(' · ') : null, custom }
  }
  if (r.settings.subnet)
    return {
      subnet: r.settings.subnet,
      detail: r.halves ? `Containers ${r.halves.containers} · Private names ${r.halves.names}` : null,
      custom,
    }
  return { subnet: null, detail: null, custom }
}

/**
 * The marks beside a network's name in the Networks page's list, for what is worth seeing while it holds: not
 * created yet, a state that is not in sync (stateMark), a recreate running or one that did not finish. None when all
 * is well.
 */
export function listedMarks(r: {
  state: { state: NetworkStateKind }
  unfinishedRecreate: unknown
  recreating: boolean
}): { label: string; tone: Tone }[] {
  const out: { label: string; tone: Tone }[] = []
  if (r.state.state === 'not-created') out.push({ label: 'not created yet', tone: 'muted' })
  else if (r.state.state !== 'in-sync') out.push(stateMark(r.state.state))
  if (r.recreating) out.push({ label: 'being recreated', tone: 'muted' })
  else if (r.unfinishedRecreate) out.push({ label: 'recreate did not finish', tone: 'warning' })
  return out
}

/**
 * What Docker's networks have now, in the form's words: `In Docker: Containers 172.18.0.0/16, gateway 172.18.0.1 ·
 * Private names 172.19.0.0/16`. The addresses Docker picked when no subnet is set, which the user needs to see
 * before choosing a block of their own. Null when neither network exists.
 */
export function dockerAddressesText(docker: {
  network: DockerAddressesLike | null
  names: DockerAddressesLike | null
}): string | null {
  if (!docker.network && !docker.names) return null
  const one = (label: string, d: DockerAddressesLike | null, own: boolean) => {
    if (!d) return `${label} not created yet`
    const parts = [`${label} ${d.subnet ?? 'without an IPv4 subnet'}`]
    if (own && d.gateway) parts.push(`gateway ${d.gateway}`)
    if (own && d.ipRange) parts.push(`IP range ${d.ipRange}`)
    if (own && d.internal) parts.push('internal')
    if (!d.ours) parts.push('not created by Space station')
    return parts.join(', ')
  }
  return `In Docker: ${one('Containers', docker.network, true)} · ${one('Private names', docker.names, false)}`
}

/**
 * The toast after a save (projects.setNetwork, networks.update): what happened, and unless it was applied, what that
 * means for Docker. engine/networks.ts SaveNetworkResult['outcome'].
 */
export function savedText(outcome: 'unchanged' | 'saved' | 'pending' | 'foreign' | 'unchecked'): {
  title: string
  description?: string
} {
  switch (outcome) {
    case 'pending':
      return {
        title: 'Saved, not applied yet',
        description:
          'The Docker networks exist and keep their addresses until you recreate them (Recreate network). Deploys go on using them as they are.',
      }
    case 'foreign':
      return {
        title: 'Saved, but the name is taken in Docker',
        description:
          'A Docker network of this name was not created by Space station: deploys that need the network fail until it is removed or renamed outside Space station.',
      }
    case 'unchecked':
      return {
        title: 'Saved, not checked against Docker',
        description:
          'Docker could not be asked whether its networks exist. If they do, they keep their addresses until they are recreated.',
      }
    case 'unchanged':
      return { title: 'Nothing to save' }
    default:
      return { title: 'Saved' }
  }
}

/**
 * Whether the settings section offers "Recreate network": when Docker's networks differ from the settings, and when a
 * recreate did not finish (running one again finishes it); not while one runs.
 */
export const canRecreate = (state: NetworkStateKind, unfinished: boolean, recreating = false): boolean =>
  !recreating && (state === 'differs' || unfinished)

/** The section's note while a recreate of its networks runs (engine/networks.ts NetworkReport['recreating']). */
export const RECREATING_TEXT =
  'Being recreated now: the containers on these networks are taken off and put back. This updates when it is done.'

/**
 * The section's note for a recreate that did not finish and could not be undone (NetworkReport['unfinishedRecreate']):
 * the marker is left to go forward, so both the next start and the button apply the saved settings.
 */
export const UNFINISHED_TEXT =
  'A recreate of these networks did not finish and could not be undone. Space station tries it again at its next start, and puts the old networks back if that fails; Recreate network tries it now.'

/**
 * Why "Recreate network" is off while the form has unsaved changes: a recreate applies the saved settings. The
 * blocked button's reason (BlockedButton).
 */
export const SAVE_FIRST_TEXT = 'Save or reset your changes first: a recreate applies the saved settings.'

/**
 * The recreate dialog's note when a save opened it (the outcome was `pending`): the save is done whatever the user
 * picks here.
 */
export const SAVED_PENDING_TEXT =
  'The settings are saved. Docker keeps the old addresses until the networks are recreated: Cancel leaves the change pending.'

/**
 * What a recreate does, in one line for its confirm dialog (engine/network-recreate.ts): `count` containers are
 * reconnected in place. One that did not finish (`unfinished`) also starts again the containers that ran when it
 * began, which a restart of Docker or the host stopped.
 */
export function recreateSummary(count: number, unfinished = false): string {
  const again = unfinished ? ' Containers that were running when it began are started again.' : ''
  if (count === 0) return `No container is on these networks, so none is reconnected.${again}`
  const reconnects =
    count === 1
      ? 'Reconnects 1 container in place, with a new address.'
      : `Reconnects ${count} containers in place, each with a new address.`
  return `${reconnects} Nothing restarts.${again} Open connections over these networks drop.`
}

/** The recreate dialog's fold: when a service needs a restart after all. */
export const RECREATE_CAVEATS: readonly string[] = [
  'Services that keep IP addresses instead of names (some proxies and caches) may need a restart.',
  'Port mappings follow the new addresses; on Docker Desktop, one stops answering from the Mac until its service restarts.',
]

/** A container's Docker state in the recreate dialog's words. */
export function containerStateText(state: string): string {
  switch (state) {
    case 'running':
    case 'paused':
    case 'restarting':
      return state
    case 'created':
      return 'never started'
    case 'exited':
      return 'stopped'
    case 'removing':
    case 'dead':
      return 'being removed'
    default:
      return state
  }
}

/**
 * A container in the recreate dialog's list: `shop/api · running · 172.18.0.2 · private names 172.19.0.2`. One that
 * is not Space station's (`ours` false) is never reconnected: it blocks the recreate, and the refusals say so.
 */
export function recreateContainerText(c: {
  ours: boolean
  service: string | null
  state: string
  ip: string | null
  namesIp: string | null
}): string {
  return [
    c.service ?? (c.ours ? 'a container of Space station' : 'not created by Space station'),
    containerStateText(c.state),
    c.ip,
    c.namesIp && `private names ${c.namesIp}`,
  ]
    .filter(Boolean)
    .join(' · ')
}

/**
 * The toast after a recreate: how many containers were put back and, when it finished one a restart cut short (which
 * stopped them), those started again and those Docker would not start, which stay stopped. `warning` when there are
 * such: the toast is a warning then, so a container left stopped is not hidden behind a success.
 */
export function recreatedText(r: {
  containers: readonly string[]
  started: readonly string[]
  notStarted: readonly string[]
}): { title: string; description: string; warning: boolean } {
  const { containers, started, notStarted } = r
  return {
    title: notStarted.length
      ? `Network recreated, but ${notStarted.length === 1 ? 'a container did' : `${notStarted.length} containers did`} not start`
      : 'Network recreated',
    description: [
      containers.length === 0
        ? 'No container was on it.'
        : `${containers.length === 1 ? '1 container' : `${containers.length} containers`} reconnected in place: ${containers.join(', ')}.`,
      started.length ? `Started again: ${started.join(', ')}.` : '',
      notStarted.length ? `Could not start ${notStarted.join('; ')}.` : '',
    ]
      .filter(Boolean)
      .join(' '),
    warning: notStarted.length > 0,
  }
}
