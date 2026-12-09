/**
 * What a service's actions may do now, from what the service card and the service sheet both carry. One rule for
 * the controls on the sheet's General tab and the cards' menus. Pure, so the unit tests import it.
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
