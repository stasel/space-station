/**
 * What the network settings form says (features/network-settings.tsx): the form's fields as text and back, the
 * problems to show under each field (the rules at once, in the browser; overlaps once the server has checked what is
 * typed), the state's pill and its explanation, and the addresses Docker's networks have (lib/usage.ts marks the
 * members), and what the recreate's button and dialog say. The server's answers are projects.network, networks.list,
 * networks.check (apps/server/src/engine/networks.ts) and networks.recreatePreview (engine/network-recreate.ts). Pure,
 * so the unit tests import it (no imports from the web app).
 */
import {
  cleanNetworkSettings,
  type NetworkField,
  type NetworkKind,
  type NetworkProblem,
  type NetworkSettings,
  networkSettingsProblems,
  type SubnetHalves,
  sameNetworkSettings,
  type Tone,
} from '@space-station/shared'

/** The form's fields, as typed. */
export interface NetworkDraft {
  subnet: string
  gateway: string
  ipRange: string
  internal: boolean
}

export const draftOf = (s: NetworkSettings): NetworkDraft => ({
  subnet: s.subnet ?? '',
  gateway: s.gateway ?? '',
  ipRange: s.ipRange ?? '',
  internal: !!s.internal,
})

/** The settings the draft stands for: cleaned, so empty fields are not set and a project's take no IP range. */
export const settingsOf = (d: NetworkDraft, kind: NetworkKind): NetworkSettings =>
  cleanNetworkSettings(d, kind)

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

/** Why "Recreate network" is off while the form has unsaved changes: a recreate applies the saved settings. */
export const SAVE_FIRST_TEXT = 'Save or reset your changes first: a recreate applies the saved settings.'

/** What a recreate does to each container on the networks, for its confirm dialog (engine/network-recreate.ts). */
export const RECREATE_EFFECTS: readonly string[] = [
  'Each container loses the networks for a moment and gets a new address on them.',
  'Open connections over them drop: clients reconnect by name.',
  'Nothing restarts: running containers keep running, stopped ones stay stopped and start on the new networks.',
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

/** The heading of the recreate dialog's list of the containers it puts back. */
export function reconnectHeading(count: number): string {
  if (count === 0) return 'No container to reconnect'
  return count === 1 ? 'The container to reconnect' : `The ${count} containers to reconnect`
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
