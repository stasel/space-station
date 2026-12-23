/** What the Deployments tab (features/deployments.tsx) and the charts' markers (features/metrics.tsx) share. */
import type { DeploymentStatus } from '@space-station/shared'
import type { RouterOutputs } from '@/lib/trpc'

type Trigger = RouterOutputs['deployments']['list'][number]['trigger']

const TRIGGER_LABEL: Record<Trigger, string> = {
  apply: 'Deploy',
  redeploy: 'Redeploy',
  rollback: 'Rollback',
  commit: 'Deploy commit',
  update: 'Update',
}

/**
 * What started a deployment, in words. The compiler asks for the words of each trigger the server has now; a row that
 * an earlier build stored can hold another one, which shows as it is, with a capital.
 */
export function triggerLabel(trigger: string): string {
  const label = (TRIGGER_LABEL as Record<string, string>)[trigger]
  return label ?? `${trigger.charAt(0).toUpperCase()}${trigger.slice(1)}`
}

/**
 * Whether a rollback to it is offered: it was the active one and another took over. One that failed or was cancelled
 * never took over, though its container may have run.
 */
export function canRollBackTo(d: { active: boolean; status: DeploymentStatus }): boolean {
  return !d.active && (d.status === 'superseded' || d.status === 'removed')
}
