/**
 * Start and Stop with what a service depends on (`spec.dependsOn`, the graph in packages/shared/src/dependencies.ts),
 * as Compose's `depends_on`: starting a service first starts the stopped services it needs, deepest first, each once
 * the one before has passed its health check; stopping a service first stops the running services that need it, the
 * top-most first. Restart acts on the one service, and deploys only wait for what they depend on (engine/apply.ts):
 * they switch over without a pause where they can, which restarting the services that depend on them would undo.
 *
 * The graph is the applied settings' (what runs), not the staged ones. A service with no deployment has no container
 * to start or stop, so it is left out. Each step is the engine's own start or stop, under that service's lock, with its
 * restart policy and its audit entry (`via` the service the action was for).
 */
import { dependenciesOf, dependencyGraph, dependentsOf } from '@space-station/shared'
import type { App } from '#/app.ts'
import { getService, listServices, type Service } from '#/core/records.ts'
import { DeployError } from './engine.ts'

export type CascadeAction = 'start' | 'stop'

/** Its container runs, or Docker is restarting it. */
function containerUp(app: App, s: Service): boolean {
  const state = app.engine.status(s).container?.state
  return state === 'running' || state === 'restarting'
}

/**
 * The other services that `action` on this service acts on, in the order it does. For a start: the services it
 * depends on, directly or through others, that are stopped or whose container does not run, deepest first. For a
 * stop: the services that depend on it, directly or through others, that run or are meant to, top-most first.
 */
export function cascadePlan(app: App, serviceId: string, action: CascadeAction): Service[] {
  const svc = getService(app, serviceId)
  if (!svc) return []
  const services = listServices(app, svc.projectId)
  const graph = dependencyGraph(services.map((s) => ({ slug: s.slug, dependsOn: s.spec?.dependsOn ?? [] })))
  const bySlug = new Map(services.map((s) => [s.slug, s]))
  const slugs = action === 'start' ? dependenciesOf(graph, svc.slug) : dependentsOf(graph, svc.slug)
  return slugs
    .map((slug) => bySlug.get(slug))
    .filter((s): s is Service => !!s?.activeDeploymentId)
    .filter((s) =>
      action === 'start'
        ? s.desiredState === 'stopped' || !containerUp(app, s)
        : s.desiredState === 'running' || containerUp(app, s),
    )
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Starts the service after the stopped services it depends on (cascadePlan), each of them healthy before the next
 * one starts. One that cannot start or does not pass its health check stops it there: the ones started so far stay
 * running, and the service is not started (it would only fail without them).
 */
export async function startWithDependencies(app: App, serviceId: string, actor: string): Promise<void> {
  const svc = getService(app, serviceId)
  if (!svc) throw new DeployError('Service not found')
  for (const dep of cascadePlan(app, serviceId, 'start')) {
    try {
      await app.engine.start(dep.id, actor, { via: svc.slug })
    } catch (err) {
      throw new DeployError(`Cannot start ${dep.slug}, which ${svc.slug} depends on: ${message(err)}`)
    }
    const gate = await app.engine.waitHealthy(dep.id).catch((err: unknown) => ({
      ok: false,
      reason: message(err),
    }))
    if (!gate.ok)
      throw new DeployError(
        `${dep.slug} did not pass its health check${gate.reason ? ` (${gate.reason})` : ''}, so ${svc.slug} was not started`,
      )
  }
  await app.engine.start(serviceId, actor)
}

/**
 * Stops the services that depend on this one (cascadePlan), then the service. One that cannot be stopped stops it
 * there: the ones stopped so far stay stopped, and the service keeps running for the ones still running.
 */
export async function stopWithDependents(app: App, serviceId: string, actor: string): Promise<void> {
  const svc = getService(app, serviceId)
  if (!svc) throw new DeployError('Service not found')
  for (const dep of cascadePlan(app, serviceId, 'stop')) {
    try {
      await app.engine.stop(dep.id, actor, { via: svc.slug })
    } catch (err) {
      throw new DeployError(
        `Cannot stop ${dep.slug}, which depends on ${svc.slug}: ${message(err)}. ${svc.slug} was not stopped`,
      )
    }
  }
  await app.engine.stop(serviceId, actor)
}
