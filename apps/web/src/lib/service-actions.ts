/**
 * What a service's actions may do now, from what the service card and the service sheet both carry. One rule for
 * the controls on the sheet's General tab and the cards' context menus (serviceMenu). Pure, so the unit tests import
 * it.
 */
import type { ServiceStatus } from '@space-station/shared'

export interface ServiceActionInput {
  status: ServiceStatus
  desiredState: 'running' | 'stopped'
  hasActiveDeployment: boolean
  isNew: boolean
  pendingDelete: number
  sourceType: 'image' | 'github'
}

export interface ServiceActionState {
  /** The active deployment's container should run and does: Stop rather than Start. */
  running: boolean
  /** A deploy or a recovery is under way. */
  busy: boolean
  /** Start, stop and restart act on the active deployment, so there must be one. */
  canControl: boolean
  /** Redeploying needs an applied spec, no deploy under way and no staged deletion. */
  canRedeploy: boolean
  redeployLabel: 'Pull and redeploy' | 'Build and redeploy'
}

export function serviceActionState(s: ServiceActionInput): ServiceActionState {
  const busy = s.status === 'deploying' || s.status === 'recovering'
  return {
    running: s.hasActiveDeployment && s.desiredState === 'running' && s.status !== 'stopped',
    busy,
    canControl: s.hasActiveDeployment,
    canRedeploy: !s.isNew && !busy && s.pendingDelete === 0,
    redeployLabel: s.sourceType === 'github' ? 'Build and redeploy' : 'Pull and redeploy',
  }
}

/** The controls of the sheet's General tab (Update in its Updates section), which the card menu has too. */
export type ServiceControl = 'stop' | 'start' | 'restart' | 'redeploy' | 'update'

export type ServiceMenuAction =
  | 'open'
  | 'logs'
  | 'terminal'
  | 'deployments'
  | ServiceControl
  | 'open-url'
  | 'copy-hostname'
  | 'duplicate'
  | 'discard'
  | 'keep'
  | 'delete'

export interface ServiceMenuItem {
  action: ServiceMenuAction
  label: string
  /**
   * Why the item cannot run now, or null when it can. The menu still lists it (it stays in its place, and a keyboard
   * reaches it, as a screen reader then says why), but choosing it does nothing.
   */
  unavailable: string | null
  /**
   * What it does beyond its label, while it can run: a redeploy starts a stopped service, and deploys the applied
   * settings, not the staged ones, as the sheet's Controls note says. The menu gives it as the item's description and
   * hover text, as it gives `unavailable`.
   */
  note?: string
}

export interface ServiceMenuInput extends ServiceActionInput {
  /** A staged change of its settings (a draft), not only a staged redeploy or deletion. */
  staged: boolean
  /** Its HTTP addresses' links: Open URL is there only when it has one. */
  urls: readonly string[]
  /** What the update checks found: Update… is there only when one is available. */
  update?: { available: boolean; kind: 'image' | 'github'; version: string | null } | null
}

const NOT_DEPLOYED = 'Not deployed yet: deploy the staged changes first'
const NO_DEPLOYMENT = 'No deployment is active'

/**
 * What a control running on the service says, whether the card's menu or the sheet started it: on the card, and on
 * the menu's controls.
 */
export const CONTROL_RUNNING: Record<ServiceControl, string> = {
  stop: 'Stopping…',
  start: 'Starting…',
  restart: 'Restarting…',
  redeploy: 'Starting the redeploy…',
  update: 'Starting the update…',
}

/**
 * A service card's context menu, in groups (separated in the menu): the tabs to open, the controls, its addresses,
 * and taking back or deleting. The controls are available exactly when the sheet's General tab offers them
 * (serviceActionState): Stop or Start, Restart and the redeploy act on the active deployment, which a new service has
 * none of, and a redeploy waits for a deploy under way and refuses a staged deletion, as the server does; it says what
 * it does beyond its name, as the sheet's Controls info does (`note`). `pending` is a control still running
 * on the service, started from the menu or the sheet: the controls wait for it. Logs need a container, as the sheet's
 * tab does. Duplicate… stages a copy of any service, a new one or one staged for deletion too, as the General tab's
 * button does. Discard is for a deployed service's staged settings (a new one is removed by Delete…, typed to
 * confirm), and a staged deletion offers Keep service in Delete's place, as the Danger zone does.
 */
export function serviceMenu(s: ServiceMenuInput, pending: ServiceControl | null = null): ServiceMenuItem[][] {
  const state = serviceActionState(s)
  const control = (action: ServiceControl, label: string, why: string | null): ServiceMenuItem => ({
    action,
    label,
    unavailable: s.isNew ? NOT_DEPLOYED : pending ? CONTROL_RUNNING[pending] : why,
  })
  const noDeployment = state.canControl ? null : NO_DEPLOYMENT
  const redeployWhy = state.canRedeploy
    ? null
    : s.status === 'recovering'
      ? 'Recovering after a Space station restart'
      : state.busy
        ? 'A deployment is under way'
        : 'Deletion staged: keep the service first'
  const tabs: ServiceMenuItem[] = [
    { action: 'open', label: 'Open', unavailable: null },
    { action: 'logs', label: 'Logs', unavailable: s.isNew ? NOT_DEPLOYED : null },
    { action: 'terminal', label: 'Terminal', unavailable: s.isNew ? NOT_DEPLOYED : null },
    { action: 'deployments', label: 'Deployments', unavailable: null },
  ]
  const redeploy = control('redeploy', state.redeployLabel, redeployWhy)
  const redeployNote = [
    s.desiredState === 'stopped' ? 'Starts the service too' : null,
    s.staged ? 'The staged changes wait for Review & deploy' : null,
  ].filter((n) => n !== null)
  if (redeploy.unavailable === null && redeployNote.length > 0) redeploy.note = redeployNote.join('. ')
  const controls = [
    state.running ? control('stop', 'Stop', noDeployment) : control('start', 'Start', noDeployment),
    control('restart', 'Restart', noDeployment),
    redeploy,
  ]
  // an update is a redeploy that installs what the check found: the same rule, and the same notes
  if (s.update?.available) {
    const what = s.update.kind === 'github' ? 'the newest commit' : (s.update.version ?? 'the newer image')
    const update = control('update', `Update to ${what}`, redeployWhy)
    if (update.unavailable === null && redeploy.note) update.note = redeploy.note
    controls.push(update)
  }
  const addresses: ServiceMenuItem[] = [
    ...(s.urls.length > 0 ? [{ action: 'open-url' as const, label: 'Open URL', unavailable: null }] : []),
    { action: 'copy-hostname', label: 'Copy private hostname', unavailable: null },
  ]
  const staging: ServiceMenuItem[] = [
    { action: 'duplicate', label: 'Duplicate…', unavailable: null },
    ...(s.staged && !s.isNew
      ? [{ action: 'discard' as const, label: 'Discard staged changes…', unavailable: null }]
      : []),
    s.pendingDelete > 0
      ? { action: 'keep', label: 'Keep service', unavailable: null }
      : { action: 'delete', label: 'Delete…', unavailable: null },
  ]
  return [tabs, controls, addresses, staging]
}
