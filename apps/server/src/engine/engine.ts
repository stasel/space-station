import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import {
  type ContainerSnapshot,
  canStartFirst,
  type DeployStrategy,
  hostnameFor,
  IN_PROGRESS_DEPLOYMENT,
  mountHasTemplates,
  normalizeImageRef,
  primaryRoute,
  type ServiceSpec,
  type ServiceStatus,
  serviceStatus,
} from '@space-station/shared'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { deploymentMask, domainNames, resolvedImageRef, resolveEnv, secretImageName } from '#/core/env.ts'
import { dropVersions } from '#/core/file-history.ts'
import { builtImageRepo, EDGE_NETWORK, isNamesNetwork, volumeName } from '#/core/naming.ts'
import {
  type DeploymentRow,
  type DeployTrigger,
  deploymentEnv,
  deploymentSettings,
  deploymentSpec,
  getDeployment,
  getProject,
  getService,
  IN_PROGRESS_SQL,
  INTERRUPTED_ERROR,
  listServices,
  type Project,
  type Service,
  SHUTDOWN_ERROR,
  serviceLabel,
  updateDeployment,
} from '#/core/records.ts'
import {
  deployedVolumes,
  type ResourceUse,
  UsageUnknownError,
  usage,
  volumeKeptBecause,
  volumeUsers,
} from '#/core/usage.ts'
import {
  type DetachedFolder,
  detachVolumeFolder,
  FileInPlaceError,
  type FolderRemoval,
  hostDataDir,
  isOwnVolume,
  removeDetachedFolder,
  StorageError,
  volumeFolders,
  volumeMountHint,
  volumePath,
} from '#/core/volume-storage.ts'
import { audit } from '#/db/audit.ts'
import { dockerErrorMessage, isConflict, isNotFound, shortId } from '#/docker/client.ts'
import { knownGpuCards } from '#/docker/gpu-cards.ts'
import { gpuHint } from '#/docker/host.ts'
import { isOurs, LABEL } from '#/docker/labels.ts'
import { tailContainerLogs } from '#/docker/logs.ts'
import type { ContainerStates } from '#/docker/state.ts'
import { claimVolumeDelete, removeStaleHelpers } from '#/docker/volume-backup.ts'
import { getCommit } from '#/github/api.ts'
import { buildFromGitHub } from '#/github/build.ts'
import { lsRemoteHeads } from '#/github/git.ts'
import { githubToken } from '#/github/token.ts'
import { newId } from '#/ids.ts'
import { DriftChecker, type DriftReport } from './drift.ts'
import { type GateResult, healthGate } from './health.ts'
import { beginImageWork, markImageUsed, recordSecretNames, trackPulledImage } from './image-tracking.ts'
import {
  hasHealthcheck,
  type ImageInfo,
  inspectImage,
  PullError,
  type PulledImage,
  pullImage,
  pullOrLocal,
} from './images.ts'
import {
  containersBinding,
  containersUsing,
  ensureNetwork,
  ensureServiceInfra,
  type NamesSync,
  retainedContainer,
  syncNames,
  VolumeRefusedError,
  withServiceVolumes,
} from './infra.ts'
import { KeyedMutex, sleep, withVolumeLocks } from './locks.ts'
import { DeploymentLogger, deploymentLogDir, removeDeploymentLogs, runtimeLogFile } from './logger.ts'
import {
  containerCreateOptions,
  containerFingerprint,
  liveResources,
  networksFor,
  removesLiveLimit,
  restartPolicyFor,
} from './spec-to-container.ts'

/** After a start-first cutover, how long the old container keeps serving in-flight requests. */
const DRAIN_MS = 3000
/** When the proxy did not take a deployment's routes, how long before the one more try. */
const ROUTES_RETRY_MS = 2000
/** Recovery waits for a stop a cut-short deployment began this long beyond the container's stop timeout. */
const STOP_WAIT_MARGIN_SECONDS = 10
/** SPACE_STATION_GIT_SHA while the commit of a branch-head build is not picked yet; never stored, built or deployed. */
const PENDING_SHA = `<space-station-git-sha-${randomUUID()}>`

/**
 * The env with the commit in place of the pending SPACE_STATION_GIT_SHA (in references to it too). Without a commit
 * it is left out, like any empty built-in.
 */
function withCommit(env: Record<string, string>, sha: string): Record<string, string> {
  const out = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replaceAll(PENDING_SHA, sha)]))
  if (env.SPACE_STATION_GIT_SHA === PENDING_SHA && !sha) delete out.SPACE_STATION_GIT_SHA
  return out
}

/** What a branch-head build resolved as it was queued, with PENDING_SHA wherever its commit goes. */
interface PendingCommit {
  env: Record<string, string>
  /** The mounts (JSON, as the deployment stores them) when one names the commit, else null. */
  mounts: string | null
}

/**
 * The folders the image declares as VOLUME that no mount or tmpfs of the spec covers: Docker gives each new container
 * an empty anonymous volume there, so what the app keeps in them does not survive a deploy.
 */
function unkeptImageVolumes(volumes: readonly string[], spec: ServiceSpec): string[] {
  const trim = (p: string) => p.replace(/\/+$/, '')
  const covered = [...spec.mounts, ...spec.advanced.tmpfs].map((m) => trim(m.target))
  return volumes.filter((v) => !covered.some((t) => trim(v) === t || trim(v).startsWith(`${t}/`)))
}

/** The audit detail of a start or stop that is part of another service's: `via <slug>`. */
const viaDetail = (via: string | undefined): string | undefined => (via ? `via ${via}` : undefined)

export class DeployError extends Error {
  override name = 'DeployError'
}

/** Engine.exclusive refused: these services have a deployment, an action or a recovery in flight. */
export class ServicesBusyError extends Error {
  override name = 'ServicesBusyError'
  readonly serviceIds: string[]

  constructor(serviceIds: string[]) {
    super(`Busy: ${serviceIds.join(', ')}`)
    this.serviceIds = serviceIds
  }
}

/** What deleting a service with its volumes left: `<volume> (<why>)` each. */
export interface DeleteResult {
  /** In use by another service, its user unknown, or not created by this install. */
  keptVolumes: string[]
  /** Docker or the file system refused (an earlier container of another service still mounts it, say). */
  failedVolumes: string[]
}

/** What a delete with volumes did with one of them (Engine.removeUnusedVolumes). */
export interface VolumeOutcome {
  volume: string
  /** Its Docker volume is gone, or, without one, its folder. */
  removed: boolean
  /** Why it stays, in a few words: `used by blog/pg`, `not created by Space station`, a download reads it. */
  kept?: string
  /** What Docker or the file system said: the volume, or only its folder (`its folder: …`), could not be removed. */
  failed?: string
  /**
   * Removed, and something to know about it that went as it should: a file in its folder's place was left as it is
   * (`the file at … was left as it is`).
   */
  note?: string
}

/**
 * Outcomes as deletes report them: the volumes removed (`<volume> (<note>)` with a note), and those kept or not
 * removed as `<volume> (<why>)`.
 */
export function reportVolumes(outcomes: Iterable<VolumeOutcome>): {
  removed: string[]
  kept: string[]
  failed: string[]
} {
  const all = [...outcomes]
  return {
    removed: all.filter((o) => o.removed).map((o) => (o.note ? `${o.volume} (${o.note})` : o.volume)),
    kept: all.flatMap((o) => (o.kept ? [`${o.volume} (${o.kept})`] : [])),
    failed: all.flatMap((o) => (o.failed ? [`${o.volume} (${o.failed})`] : [])),
  }
}

export interface EnqueueOptions {
  trigger: DeployTrigger
  /** Rollback: run this deployment's snapshot (spec, resolved env, image). */
  from?: DeploymentRow
  actor: string
  /** Start only after this settles (dependency order when applying several services). */
  after?: Promise<unknown>
  /** GitHub sources: build this commit (trigger 'commit') instead of the branch head. */
  commit?: string
  /**
   * Image sources: the digest an update (trigger 'update') is for, as the check found it. When its pull fails, only a
   * local copy with this digest is used in its place.
   */
  digest?: string
  /**
   * A redeploy nobody asked for (an apply changed what the service's variables resolve to, elsewhere): a service that
   * is stopped when it runs (Stop clicked while it was queued too) stays stopped. It gets its new container, which
   * runs once the service is started.
   */
  keepStopped?: boolean
}

const STRATEGY_TEXT: Record<DeployStrategy, string> = {
  live: 'live update of the running container (no restart)',
  // the private names move with the proxy: until then the names networks lead only to the old container
  'start-first':
    'start the new container next to the old one; once it is healthy, the proxy and the private names switch to it and the old one stops',
  recreate: 'stop the old container, then start the new one (brief downtime)',
}

/** For a stop: a container that is stopped already, or gone, is down as asked. */
const ignore304 = (err: unknown) => {
  if ((err as { statusCode?: number }).statusCode !== 304 && !isNotFound(err)) throw err
}

/**
 * For a start: only a container that runs already is as asked. Docker answers 404 when the container, or a network it
 * is on, is gone (`docker system prune` removes both): nothing runs then, so that is an error.
 */
const ignoreRunning = (err: unknown) => {
  if ((err as { statusCode?: number }).statusCode !== 304) throw err
}

/**
 * Docker's error as it is, or with what to fix when it could not mount a volume's folder (volumeMountHint) or has no
 * GPU to give (gpuHint). The General tab shows the error a refused start left on the container the same way
 * (why-down.ts).
 */
export const withDockerHint = (app: App, err: unknown): unknown => {
  const message = dockerErrorMessage(err)
  const hint = volumeMountHint(message) ?? gpuHint(message, knownGpuCards(app))
  return hint ? new DeployError(`${message}. ${hint}`) : err
}

/**
 * What a start or restart of an existing container failed with: Docker's error with its hint (withDockerHint), or a
 * DeployError that says to redeploy when the container, or a network it is on, is gone, which only a new container
 * mends.
 */
const startError = (app: App, err: unknown): unknown => {
  const hinted = withDockerHint(app, err)
  return hinted === err && isNotFound(err)
    ? new DeployError(
        `Docker cannot start the container: ${dockerErrorMessage(err)}. Redeploy the service to create it again.`,
      )
    : hinted
}

/** The previous container a recreate stopped, put back as it was when the deploy fails. */
interface StoppedPrevious {
  container: Docker.Container
  spec: ServiceSpec
  /** Running (or restarting) before the deploy stopped it. */
  wasRunning: boolean
}

/** The Host header of an HTTP health check: the service's main hostname, or localhost without one. */
function probeHostOf(app: App, spec: ServiceSpec): string {
  const route = primaryRoute(spec)
  const domain = route && domainNames(app).get(route.domainId)
  return domain ? hostnameFor(route.subdomain, domain) : 'localhost'
}

/** Whether Caddy routes hostnames to the service's container: bridge mode, an HTTP address on an existing domain. */
function proxiedByCaddy(app: App, spec: ServiceSpec): boolean {
  if (spec.networking.mode !== 'bridge') return false
  const domains = domainNames(app)
  return spec.routes.some((r) => domains.has(r.domainId))
}

/**
 * Records a deployment's steps; `changed` runs when a step starts and ends, so open views show its progress. A failed
 * step's reason is stored redacted, like the deployment's error.
 */
class Steps {
  readonly #app: App
  readonly #deploymentId: string
  readonly #redact: (text: string) => string
  readonly #changed: () => void

  constructor(app: App, deploymentId: string, redact: (text: string) => string, changed: () => void) {
    this.#app = app
    this.#deploymentId = deploymentId
    this.#redact = redact
    this.#changed = changed
  }

  async run<T>(step: string, fn: () => Promise<T>): Promise<T> {
    const { lastInsertRowid } = this.#app.db.run(
      `INSERT INTO deployment_steps (deployment_id, step, status, started_at) VALUES (:d, :s, 'running', :t)`,
      { d: this.#deploymentId, s: step, t: Date.now() },
    )
    this.#changed()
    try {
      const result = await fn()
      this.#app.db.run(`UPDATE deployment_steps SET status = 'done', finished_at = :t WHERE id = :id`, {
        t: Date.now(),
        id: lastInsertRowid,
      })
      return result
    } catch (err) {
      this.#app.db.run(
        `UPDATE deployment_steps SET status = 'failed', detail = :e, finished_at = :t WHERE id = :id`,
        {
          // redacted before it is cut, so no part of a secret at the cut survives
          e: this.#redact(err instanceof DeployError ? err.message : dockerErrorMessage(err)).slice(0, 2000),
          t: Date.now(),
          id: lastInsertRowid,
        },
      )
      throw err
    } finally {
      this.#changed()
    }
  }
}

/** What re-rendering the proxy achieved: live when Caddy now routes by the database (or serves nothing at all). */
export interface RoutesResult {
  live: boolean
  error?: string
}

/**
 * Runs deployments: one at a time per service, each recorded step by step so an interrupted deploy is
 * detected on the next start. A failed deploy leaves the previous deployment as it was: still running, or started
 * again when the deploy had stopped it (unless the service was stopped before the deploy). A cancel takes effect at
 * the next step; once the switch-over begins, the deployment can no longer be cancelled.
 */
export class Engine {
  readonly #app: App
  readonly #locks = new KeyedMutex()
  readonly #running = new Map<string, AbortController>()
  readonly #done = new Map<string, Promise<void>>()
  /** Start/stop/restart/delete in flight, per service (deployments show through their own rows). */
  readonly #actions = new Map<string, number>()
  /** Services whose delete has begun (deleteService): a staged deletion cannot be taken back any more. */
  readonly #deleting = new Set<string>()
  /** Services whose locks exclusive() holds, with how many holds each: busy meanwhile, their status unchanged. */
  readonly #exclusive = new Map<string, number>()
  /** Services whose interrupted deployments are being recovered, with how many recoveries each has queued. */
  readonly #recovering = new Map<string, number>()
  /** Interrupted deployments a recovery has taken (a reconnect while it runs does not take them again). */
  readonly #claimed = new Set<string>()
  /** Recovery passes (recoverInterrupted) not finished yet. */
  #recoveries = 0
  /** Queued deployments waiting in their service's queue for their dependencies (`after`): a cancel ends the wait. */
  readonly #waiting = new Map<string, () => void>()
  /** Services #syncActiveNames left out because they were busy: their active container is synced once they are idle. */
  readonly #namesPending = new Set<string>()
  /** Shutting down: deployments that have not started stay queued (the next start fails them as interrupted). */
  #closing = false
  readonly states: ContainerStates
  /** The reconciler's drift check of the active containers (run by bootstrap.ts). */
  readonly drift: DriftChecker
  /** Re-renders and reloads Caddy (set by the Caddy manager; never throws). */
  routesChanged: () => Promise<RoutesResult> = async () => ({ live: true })
  /**
   * The service's active deployment may be another one now (bootstrap.ts sets it): called once a deployment is
   * active, before a start-first deploy stops the previous container (which can take its whole stop timeout), and
   * again when it has ended, however it went (a rollback). The update check compares with the active deployment
   * (engine/updates.ts).
   */
  activeChanged: (serviceId: string) => void = () => {}
  /**
   * A deployment ended, however it went, and its row says how (bootstrap.ts sets it, for the notifications): called at
   * the end of its run, of its recovery after a restart, and at once for one whose variables do not resolve. It can be
   * called twice for one deployment. Must not throw.
   */
  deploymentEnded: (deploymentId: string) => void = () => {}

  constructor(app: App, states: ContainerStates) {
    this.#app = app
    this.states = states
    this.drift = new DriftChecker(app, states, this)
  }

  /** Resolves when the deployment has finished (successfully or not). */
  whenDone(deploymentId: string): Promise<void> {
    return this.#done.get(deploymentId) ?? Promise.resolve()
  }

  /**
   * Runs a start/stop/restart/delete under the service's lock; the service shows as busy meanwhile. Pages are told once
   * it is over, also when it failed: by then the desired state and the restart policy may have changed, and a page that
   * looked while it ran shows the service as deploying.
   */
  async #action<T>(serviceId: string, fn: () => Promise<T>): Promise<T> {
    this.#actions.set(serviceId, (this.#actions.get(serviceId) ?? 0) + 1)
    try {
      return await this.#locks.run(serviceId, fn)
    } finally {
      const n = (this.#actions.get(serviceId) ?? 1) - 1
      if (n > 0) this.#actions.set(serviceId, n)
      else this.#actions.delete(serviceId)
      this.drift.forget(serviceId)
      this.#changedById(serviceId)
      this.#syncPendingNames(serviceId)
    }
  }

  /** The service is being deleted now: not only staged for deletion, or waiting for its lock. */
  deleting(serviceId: string): boolean {
    return this.#deleting.has(serviceId)
  }

  /** A service with a deployment, an action or a recovery in flight in this process. */
  busy(serviceId: string): boolean {
    return this.#busyServices().has(serviceId)
  }

  /**
   * Runs `fn` holding the locks of every service listed, for work on their containers that no deploy or action may
   * cross (a network recreate, engine/network-recreate.ts). Refused at once with ServicesBusyError, before any lock is
   * taken, when one of them is busy (a deployment queued or running, an action, a recovery): waiting behind a long
   * deploy, or a deploy that waits for another service's, could take minutes or never end. The check and the claim of
   * every lock happen in the same tick, in sorted id order (KeyedMutex.run takes its place in a queue before its
   * first await), so a deploy or action asked for afterwards waits for `fn`, and two callers never claim the same
   * locks in a different order. Meanwhile the services read as busy (their status does not change), so the drift check,
   * a project delete and another exclusive leave them alone.
   *
   * The lock order is project locks, then these, then network locks (engine/locks.ts). Not reentrant: nothing `fn`
   * calls may take one of these services' locks again (a deploy's enqueue is fine: it waits until `fn` is done, but
   * awaiting it inside `fn` would never end; start, stop, restart, delete and releaseVolume must not be called).
   */
  async exclusive<T>(serviceIds: readonly string[], fn: () => Promise<T>): Promise<T> {
    const ids = [...new Set(serviceIds)].sort()
    const busy = ids.filter((id) => this.busy(id))
    if (busy.length) throw new ServicesBusyError(busy)
    for (const id of ids) this.#exclusive.set(id, (this.#exclusive.get(id) ?? 0) + 1)
    const release = Promise.withResolvers<void>()
    // every place is taken now, in this tick; each lock is held until `fn` is done
    const held = ids.map((id) => {
      const got = Promise.withResolvers<void>()
      const done = this.#locks.run(id, async () => {
        got.resolve()
        await release.promise
      })
      return { got: got.promise, done }
    })
    try {
      await Promise.all(held.map((h) => h.got))
      return await fn()
    } finally {
      release.resolve()
      await Promise.all(held.map((h) => h.done))
      for (const id of ids) {
        const n = (this.#exclusive.get(id) ?? 1) - 1
        if (n > 0) this.#exclusive.set(id, n)
        else this.#exclusive.delete(id)
        this.#forgetDrift(id)
        this.#syncPendingNames(id)
      }
    }
  }

  /**
   * Runs `fn` under the service's lock unless the service is busy or a recovery pass is still running; then it
   * resolves to undefined at once. For read-only checks that must never see a deploy or an action halfway: one asked
   * for meanwhile waits for `fn`.
   */
  async whenIdle<T>(serviceId: string, fn: () => Promise<T>): Promise<T | undefined> {
    const idle = () => this.#recoveries === 0 && !this.busy(serviceId)
    if (!idle()) return undefined
    return this.#locks.run(serviceId, async () => (idle() ? fn() : undefined))
  }

  /** The service's container changed: its drift report is out of date until the next check. */
  #forgetDrift(serviceId: string): void {
    if (this.drift.forget(serviceId)) this.#changedById(serviceId)
  }

  // ── status ──────────────────────────────────────────────────────────────────

  status(svc: Service): {
    status: ServiceStatus
    container: ContainerSnapshot | null
    active: DeploymentRow | null
    /** How the active container differs from its deployment, as the last drift check found; null when it does not. */
    drift: DriftReport | null
  } {
    const active = svc.activeDeploymentId ? getDeployment(this.#app, svc.activeDeploymentId) : null
    const latest = this.#app.db.get<{ status: DeploymentRow['status'] }>(
      'SELECT status FROM deployments WHERE service_id = :s ORDER BY seq DESC LIMIT 1',
      { s: svc.id },
    )
    const container = this.states.get(active?.container_id)
    // the deployment rows are the truth: a deploy's final status is written only once its effects are visible
    const deploying =
      this.#actions.has(svc.id) || (latest ? IN_PROGRESS_DEPLOYMENT.has(latest.status) : false)
    return {
      status: serviceStatus({
        recovering: this.#recovering.has(svc.id),
        hasActiveDeployment: !!active,
        desiredState: svc.desiredState,
        deploying,
        latestFailed: latest?.status === 'failed',
        container,
      }),
      container,
      active,
      drift: this.drift.get(svc.id, active?.id),
    }
  }

  #changed(svc: Pick<Service, 'id' | 'projectId'>, deploymentId?: string): void {
    this.#app.bus.change({ kind: 'service', projectId: svc.projectId, serviceId: svc.id })
    if (deploymentId)
      this.#app.bus.change({ kind: 'deployment', projectId: svc.projectId, serviceId: svc.id, deploymentId })
  }

  // ── deploy ──────────────────────────────────────────────────────────────────

  /** Records a queued deployment (a snapshot of the spec and resolved env) and runs it in the background. */
  enqueue(serviceId: string, opts: EnqueueOptions): string {
    const app = this.#app
    const svc = getService(app, serviceId)
    if (!svc) throw new Error('Service not found')
    const project = getProject(app, svc.projectId)
    if (!project) throw new Error('Project not found')
    let spec: ServiceSpec
    let env: Record<string, string>
    /** The env and mounts with SPACE_STATION_GIT_SHA still pending: a branch-head build fills in the commit it picks. */
    let pending: PendingCommit | undefined
    let error: string | null = null
    /** The image name and mounts as resolved (their `${{…}}` references): what image_ref and mounts record. */
    let resolved: { image: string | null; mounts: string | null } | null = null
    // now, as the references are resolved: an apply can take the variable away while this deployment waits or pulls
    const secretName = secretImageName(
      app,
      project.id,
      svc.slug,
      (opts.from ? deploymentSettings(app, opts.from) : svc.spec)?.source,
    )
    if (opts.from) {
      spec = deploymentSpec(app, opts.from)
      env = deploymentEnv(app, opts.from)
    } else {
      if (!svc.spec) throw new Error('The service has never been applied')
      spec = svc.spec
      const gitSha =
        spec.source.type === 'github' ? (opts.commit ?? spec.source.commit ?? PENDING_SHA) : undefined
      const r = resolveEnv(app, project, listServices(app, project.id), svc.slug, { staged: false, gitSha })
      env = r.env
      // only when a mount has references, so a deployment without keeps reading its spec's own
      let mounts = spec.mounts.some(mountHasTemplates) ? JSON.stringify(r.templates.mounts) : null
      if (gitSha === PENDING_SHA) {
        pending = { env, mounts: mounts?.includes(PENDING_SHA) ? mounts : null }
        // stored without it until the commit is known: a deployment that ends before has none
        env = withCommit(env, '')
        mounts = mounts?.replaceAll(PENDING_SHA, '') ?? null
      }
      // an error can name what a text resolved to: a volume name that has the commit in it, say
      if (r.errors.length)
        error = r.errors
          .map((e) => `${e.key}: ${e.message}`)
          .join('\n')
          .replaceAll(PENDING_SHA, '<commit>')
      resolved = { image: r.templates.image, mounts }
    }
    const id = newId()
    const t = Date.now()
    app.db.tx(() => {
      const seq =
        app.db.get<{ next_seq: number }>('SELECT next_seq FROM services WHERE id = :id', { id: serviceId })
          ?.next_seq ?? 1
      app.db.run('UPDATE services SET next_seq = next_seq + 1 WHERE id = :id', { id: serviceId })
      app.db.run(
        `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, image_ref, mounts, rollback_of, error, created_at, finished_at)
         VALUES (:id, :s, :seq, :status, :trigger, :spec, :env, :ref, :mounts, :rb, :error, :t, :fin)`,
        {
          id,
          s: serviceId,
          seq,
          status: error ? 'failed' : 'queued',
          trigger: opts.trigger,
          spec:
            opts.from?.spec ??
            app.db.get<{ spec: string }>('SELECT spec FROM services WHERE id = :id', { id: serviceId })
              ?.spec ??
            '',
          env: app.box.seal(JSON.stringify(env)),
          // a rollback deploys what its deployment resolved to, never what the references say today
          ref: opts.from ? opts.from.image_ref : resolvedImageRef(resolved?.image ?? null),
          mounts: opts.from ? opts.from.mounts : (resolved?.mounts ?? null),
          rb: opts.from?.id ?? null,
          error,
          t,
          fin: error ? t : null,
        },
      )
    })
    audit(app.db, {
      actor: opts.actor,
      action: `deploy.${opts.trigger}`,
      target: `${project.slug}/${svc.slug}`,
      detail: id,
    })
    if (error) {
      const log = new DeploymentLogger(app, id)
      log.err(`Cannot resolve variables:\n${error}`)
      log.close()
      this.#changed(svc, id)
      this.deploymentEnded(id)
      return id
    }
    this.#changed(svc, id)
    // set before anything can cancel it (cancel() of a queued deployment ends its wait for `after`)
    const stopWaiting = Promise.withResolvers<void>()
    if (opts.after) this.#waiting.set(id, stopWaiting.resolve)
    // The deployment takes its place in the service's queue now (KeyedMutex.run takes it before its first await) and
    // waits for its dependencies there, so a service's deployments run in the order they were made: a later redeploy,
    // rollback or apply never runs before one that waits, only to be replaced by it. No deadlock: `after` waits only
    // for other services' deployments and the staged deletes, never for this service.
    const done = this.#locks
      .run(serviceId, async () => {
        if (opts.after) await Promise.race([opts.after.catch(() => {}), stopWaiting.promise])
        this.#waiting.delete(id)
        await this.#run(id, opts, pending, secretName)
      })
      .catch((err) => {
        app.log.error({ err, deployment: id }, 'deployment crashed')
        this.#failCrashed(svc, id, err)
      })
    this.#done.set(id, done)
    void done.finally(() => {
      this.#waiting.delete(id)
      this.#done.delete(id)
      this.#syncPendingNames(serviceId)
      this.activeChanged(serviceId)
    })
    return id
  }

  /**
   * Fails a deployment that threw outside #run's own error handling (its log file could not be opened, say) and is
   * still recorded as in progress: the service would read as deploying, and refuse a redeploy, until the next start.
   * Never throws: on a shutdown the database may be closed already, and the next start fails it as interrupted.
   */
  #failCrashed(svc: Service, id: string, err: unknown): void {
    const app = this.#app
    this.#running.delete(id)
    try {
      if (!IN_PROGRESS_DEPLOYMENT.has(getDeployment(app, id)?.status ?? 'failed')) return
      updateDeployment(app, id, { status: 'failed', error: dockerErrorMessage(err), finished_at: Date.now() })
      app.bus.deploymentDone(id)
      this.#changed(svc, id)
      this.deploymentEnded(id)
    } catch (e) {
      app.log.warn({ err: e, deployment: id }, 'cannot record that a deployment crashed')
    }
  }

  /**
   * Cancels a queued deployment, or a running one at its next step. False once it has finished or its switch-over
   * has begun (too late to cancel).
   */
  cancel(deploymentId: string): boolean {
    const ac = this.#running.get(deploymentId)
    if (ac) {
      ac.abort()
      return true
    }
    const d = getDeployment(this.#app, deploymentId)
    if (d?.status === 'queued') {
      updateDeployment(this.#app, deploymentId, { status: 'cancelled', finished_at: Date.now() })
      const log = new DeploymentLogger(this.#app, deploymentId)
      log.sys('Cancelled before it started')
      log.close()
      // a log view opened while it was queued waits for this
      this.#app.bus.deploymentDone(deploymentId)
      const svc = getService(this.#app, d.service_id)
      if (svc) this.#changed(svc, deploymentId)
      // one waiting for its dependencies leaves the service's queue now: what was queued after it goes ahead
      this.#waiting.get(deploymentId)?.()
      return true
    }
    return false
  }

  /**
   * On shutdown: cancels the deployments that can still be cancelled and waits for them to wind down (at most `ms`),
   * so their own cleanup runs (a build's checkout removed, the previous container put back). Deployments that have
   * not started stay queued; the next start fails them as interrupted.
   */
  async cancelAll(ms: number): Promise<void> {
    this.#closing = true
    const ids = [...this.#running.keys()]
    for (const id of ids) this.#running.get(id)?.abort(new DeployError(SHUTDOWN_ERROR))
    if (!ids.length) return
    const timer = new AbortController()
    await Promise.race([Promise.all(ids.map((id) => this.whenDone(id))), sleep(ms, timer.signal)])
    timer.abort()
  }

  /** `secretName`: the image name as written, when it reached a secret as the deployment was queued. */
  async #run(
    id: string,
    opts: EnqueueOptions,
    pending: PendingCommit | undefined,
    secretName: string | null,
  ): Promise<void> {
    const app = this.#app
    if (this.#closing) return
    const dep = getDeployment(app, id)
    const svc = dep ? getService(app, dep.service_id) : null
    const project = svc ? getProject(app, svc.projectId) : null
    // cancelled while it waited (or its service is gone): whoever follows its log is told it ended
    if (dep?.status !== 'queued' || !svc || !project) {
      app.bus.deploymentDone(id)
      return
    }
    const ac = new AbortController()
    this.#running.set(id, ac)
    const checkpoint = () => {
      if (ac.signal.aborted) throw new DeployError('Cancelled')
    }
    /** From here on the deployment runs to its end: cancel() answers that it is too late. */
    const pointOfNoReturn = () => {
      checkpoint()
      this.#running.delete(id)
    }
    let spec = deploymentSpec(app, dep)
    let env = pending?.env ?? deploymentEnv(app, dep)
    const prev = svc.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null
    // of both: Docker can refuse to start the previous container again, and says why with its values
    const redact = deploymentMask(app, svc.id)(dep, prev)
    const log = new DeploymentLogger(app, id, redact)
    const steps = new Steps(app, id, redact, () =>
      app.bus.change({ kind: 'deployment', projectId: svc.projectId, serviceId: svc.id, deploymentId: id }),
    )
    const t0 = Date.now()
    updateDeployment(app, id, { status: 'deploying', started_at: t0 })
    this.#changed(svc, id)
    // read under the service's lock: a Stop while this deployment waited counts
    const stayStopped = !!opts.keepStopped && svc.desiredState === 'stopped'

    let newContainer: Docker.Container | null = null
    let stoppedPrev: StoppedPrevious | null = null
    /** The switch-over has committed: this deployment is the active one, and a later error does not undo that. */
    let activated = false
    let outcome: { status: 'failed' | 'cancelled'; error: string } | null = null
    let releaseSource = () => {}
    try {
      // inside the try: without Docker the deployment fails with that reason instead of staying queued
      const { docker } = app.docker.get()
      const prevSpec = prev ? deploymentSpec(app, prev) : null
      log.sys(
        `Deployment #${dep.seq} of ${project.slug}/${svc.slug} (${opts.trigger === 'rollback' && opts.from ? `rollback to #${opts.from.seq}` : opts.trigger})`,
      )

      // the cleanup removes no image from here until the deployment has recorded the one it uses
      releaseSource = beginImageWork()
      const source = await steps.run('source', async () =>
        spec.source.type === 'github'
          ? this.#githubImage({
              project,
              svc,
              dep,
              spec,
              prev,
              prevSpec,
              opts,
              env,
              pending,
              log,
              signal: ac.signal,
            })
          : await this.#resolveImage(docker, spec, prev, prevSpec, opts, log, ac.signal).then((r) => {
              // only an image a pull fetched is one the cleanup may remove once unused, never a local fallback or
              // an image Docker already had
              if (r.pulledRef) trackPulledImage(app, r.info.id, r.pulledRef)
              return { image: r.info, env }
            }),
      )
      const { image } = source
      // with the commit of a GitHub build in SPACE_STATION_GIT_SHA: what the container gets, and what tells a
      // live update
      env = source.env
      // and in the mounts that name it, which the build stored with the deployment
      if (pending?.mounts) spec = deploymentSpec(app, getDeployment(app, id) ?? dep)
      updateDeployment(app, id, { image_id: image.id, repo_digest: image.repoDigest })
      // the deployment names its image now, which keeps it from the cleanup; a tracked image's week starts again
      // (a rollback or a kept image is used without a pull). A name that reaches a secret is kept as written with it,
      // also one whose variable was made secret since this deployment was queued
      markImageUsed(
        app,
        image.id,
        secretName ?? secretImageName(app, project.id, svc.slug, deploymentSettings(app, dep).source),
      )
      releaseSource()
      checkpoint()

      await steps.run('infrastructure', () =>
        ensureServiceInfra(app, project.slug, svc.slug, spec, (l) => log.sys(l)),
      )
      checkpoint()

      const prevInfo = prev?.container_id ? await this.states.inspect(prev.container_id) : null
      let strategy: DeployStrategy = 'recreate'
      if (prev && prevSpec && prevInfo && prev.image_id && opts.trigger === 'apply') {
        const same =
          containerFingerprint(prevSpec, deploymentEnv(app, prev), prev.image_id) ===
            containerFingerprint(spec, env, image.id) && !removesLiveLimit(prevSpec, spec)
        if (same) strategy = 'live'
      }
      // the container being replaced keeps its devices until it stops
      if (
        strategy !== 'live' &&
        !stayStopped &&
        prevInfo?.state === 'running' &&
        canStartFirst(spec, prevSpec)
      )
        strategy = 'start-first'
      updateDeployment(app, id, { strategy })
      if (stayStopped)
        log.sys(
          'The service is stopped, and this redeploy leaves it stopped: its new container runs once the service is started',
        )
      log.sys(`Strategy: ${prevInfo ? STRATEGY_TEXT[strategy] : 'first container of this service'}`)

      if (strategy === 'live' && prev && prevInfo) {
        // an update half applied cannot be taken back
        pointOfNoReturn()
        await steps.run('update', () =>
          this.#applyLive(project, svc, spec, prevSpec, prevInfo, log, stayStopped),
        )
        updateDeployment(app, id, { container_id: prev.container_id, container_name: prev.container_name })
      } else {
        const unkept = unkeptImageVolumes(image.volumes, spec)
        if (unkept.length)
          log.err(
            `The image keeps data in ${unkept.join(', ')}, which no volume covers: every new container starts with ${unkept.length === 1 ? 'it' : 'them'} empty. Add a volume there on the service's Volumes tab to keep that data across deploys.`,
          )
        if (strategy === 'recreate' && prevInfo && prevSpec) {
          await steps.run('stop-previous', async () => {
            const c = docker.getContainer(prevInfo.id)
            await c.update({ RestartPolicy: { Name: 'no' } }).catch(() => {})
            const wasRunning = prevInfo.state === 'running' || prevInfo.state === 'restarting'
            stoppedPrev = { container: c, spec: prevSpec, wasRunning }
            if (wasRunning) {
              log.sys(`Stopping ${prevInfo.name} (timeout ${prevSpec.deploy.stopTimeoutSeconds}s)`)
              await c.stop({ t: prevSpec.deploy.stopTimeoutSeconds }).catch(ignore304)
            }
          })
          // e.g. cancelled while the previous container took its time to stop: the new one never runs
          checkpoint()
        }
        const { container: created, name } = await steps.run('create', async () => {
          const options = containerCreateOptions({
            instanceId: app.instanceId,
            projectSlug: project.slug,
            serviceSlug: svc.slug,
            serviceId: svc.id,
            deploymentId: id,
            seq: dep.seq,
            spec,
            env,
            image: image.id,
            serverLanIp: app.settings.get('serverLanIp'),
          })
          // a stopped service's container never starts by itself (after a reboot either), as stop() leaves it
          if (stayStopped) options.HostConfig = { ...options.HostConfig, RestartPolicy: { Name: 'no' } }
          log.sys(`Creating container ${options.name}`)
          // Docker mounts a volume already here when it copies the image's files into it (an empty volume); under the
          // volumes' locks, so a delete of one never lands between their check and this
          const container = await withServiceVolumes(
            app,
            spec,
            (l) => log.sys(l),
            () =>
              docker.createContainer(options).catch((err) => {
                throw withDockerHint(app, err)
              }),
          )
          return { container, name: options.name }
        })
        newContainer = created
        // before any other Docker call: retention and the recovery find a container by its deployment's record only
        updateDeployment(app, id, { container_id: created.id, container_name: name })
        checkpoint()
        if (!stayStopped) {
          await steps.run('start', async () => {
            await created.start().catch((err) => {
              throw withDockerHint(app, err)
            })
            log.sys('Container started')
          })
          // a failed (or cancelled) health check is the step that failed
          await steps.run('health', async () => {
            const gate = await healthGate({
              app,
              docker,
              containerId: created.id,
              spec,
              probeHost: probeHostOf(app, spec),
              imageHasHealthcheck: image.hasHealthcheck,
              lastRestartOom: () => !!this.states.get(created.id)?.lastRestartOom,
              redact,
              log,
              signal: ac.signal,
            })
            if (!gate.ok) throw new DeployError(gate.reason ?? 'Health check failed')
          })
        }
        pointOfNoReturn()
      }

      await steps.run('activate', async () => {
        app.db.tx(() => {
          if (prev && prev.id !== id) updateDeployment(app, prev.id, { status: 'superseded' })
          updateDeployment(app, id, { status: 'active', finished_at: Date.now(), error: null })
          // a deployment runs its service, unless it left the stopped service stopped
          app.db.run(
            `UPDATE services SET active_deployment_id = :d, updated_at = :t,
               desired_state = CASE WHEN :run = 1 THEN 'running' ELSE desired_state END WHERE id = :s`,
            { d: id, t: Date.now(), s: svc.id, run: stayStopped ? 0 : 1 },
          )
        })
        activated = true
        // only a refresh of the cached state (the finally block refreshes it again): a Docker hiccup here must not
        // fail a deployment that is already active
        if (newContainer) await this.states.inspect(newContainer.id).catch(() => null)
        this.#changed(svc, id)
        const proxied = proxiedByCaddy(app, spec)
        let routes = await this.routesChanged()
        if (!routes.live && proxied) {
          // one more try after a moment (a Docker hiccup, say)
          await sleep(ROUTES_RETRY_MS)
          routes = await this.routesChanged()
        }
        if (!routes.live && proxied) {
          // Caddy still sends this service's hostnames to the previous container
          const reason = routes.error ?? 'the proxy config could not be applied'
          if (strategy === 'start-first') {
            // the previous container is still running: it keeps serving (and its private names), and this deployment
            // fails
            app.db.tx(() => {
              if (prev && prev.id !== id) updateDeployment(app, prev.id, { status: prev.status })
              updateDeployment(app, id, { status: 'deploying', finished_at: null })
              app.db.run(
                `UPDATE services SET active_deployment_id = :d, desired_state = :ds, updated_at = :t WHERE id = :s`,
                { d: svc.activeDeploymentId, ds: svc.desiredState, t: Date.now(), s: svc.id },
              )
            })
            activated = false
            this.#changed(svc, id)
            // an apply that went through meanwhile may have switched it after all: back to the previous container
            await this.routesChanged()
            throw new DeployError(
              `The proxy did not switch to the new container, so the previous one keeps serving: ${reason}`,
            )
          }
          log.err(
            `The proxy has not switched to the new container yet (${reason}); it will once its config applies`,
          )
        }
        // the private names follow the proxy (a live update keeps its container, see #applyLive). The previous
        // container keeps them until it has stopped, so its open connections end cleanly.
        if (newContainer)
          this.#logNames(
            log,
            'This container',
            await syncNames(app, newContainer.id, { spec, projectSlug: project.slug, serviceSlug: svc.slug }),
          )
      })

      if (activated) this.activeChanged(svc.id)
      if (strategy === 'start-first' && prevInfo) {
        try {
          await sleep(DRAIN_MS)
          const c = docker.getContainer(prevInfo.id)
          await c.update({ RestartPolicy: { Name: 'no' } }).catch(() => {})
          log.sys(`Stopping the previous container ${prevInfo.name}`)
          await c.stop({ t: prevSpec?.deploy.stopTimeoutSeconds ?? 30 }).catch(ignore304)
        } catch (err) {
          log.err(`Could not stop the previous container: ${dockerErrorMessage(err)}`)
        }
      }
      // stopped by now (start-first above, recreate before it started the new one), so this cuts no connection; it
      // also keeps the names from answering for it should it ever run again
      if (strategy !== 'live' && prevInfo)
        this.#logNames(log, 'The previous container', await syncNames(app, prevInfo.id, null))
      log.sys(`Deployed in ${Math.round((Date.now() - t0) / 1000)}s`)
    } catch (err) {
      const cancelled = ac.signal.aborted
      // why it was cancelled, when someone said (a shutdown)
      const reason = cancelled && ac.signal.reason instanceof DeployError ? ac.signal.reason.message : null
      const message = reason ?? redact(err instanceof DeployError ? err.message : dockerErrorMessage(err))
      if (activated) {
        // the switch-over has committed: undoing it here would stop the container that is now the active one and
        // leave the service down, so the deployment stays active
        log.err(`The deployment is active, but a step after the switch-over failed: ${message}`)
      } else {
        log.err(
          cancelled ? `Deployment cancelled${reason ? `: ${reason}` : ''}` : `Deployment failed: ${message}`,
        )
        if (newContainer) {
          await newContainer.update({ RestartPolicy: { Name: 'no' } }).catch(() => {})
          log.sys(`Stopping the new container (timeout ${spec.deploy.stopTimeoutSeconds}s)`)
          await newContainer.stop({ t: spec.deploy.stopTimeoutSeconds }).catch(() => {})
          log.sys('The new container was stopped and kept for its logs')
        }
        const restore = stoppedPrev as StoppedPrevious | null
        if (restore) {
          try {
            // as it was before: running unless the service had been stopped, with its own restart policy when it
            // runs again; a stopped service's container keeps 'no' (as stop() leaves it), so a reboot never starts it
            if (restore.wasRunning || svc.desiredState === 'running') {
              await restore.container.update({ RestartPolicy: restartPolicyFor(restore.spec) })
              await restore.container.start().catch(ignoreRunning)
              log.sys('The previous deployment was restarted')
            } else log.sys('The previous deployment stays stopped, as the service was before this deployment')
          } catch (e) {
            log.err(`Could not restart the previous deployment: ${dockerErrorMessage(e)}`)
            await this.states.startRefused(restore.container.id, e)
          }
        }
        outcome = { status: cancelled ? 'cancelled' : 'failed', error: message }
      }
    } finally {
      releaseSource()
      this.#running.delete(id)
      // refresh the cached state of every container this deploy touched before the final status is written,
      // so nobody sees "failed" next to a stale container state
      const touched = [
        newContainer?.id,
        getDeployment(app, getService(app, svc.id)?.activeDeploymentId ?? '')?.container_id,
      ]
      for (const cid of touched) if (cid) await this.states.inspect(cid).catch(() => null)
      if (outcome) updateDeployment(app, id, { ...outcome, finished_at: Date.now() })
      log.close()
      app.bus.deploymentDone(id)
      this.drift.forget(svc.id)
      this.#changed(svc, id)
      this.deploymentEnded(id)
      await this.#retain(svc.id).catch((err) => app.log.warn({ err }, 'retention failed'))
    }
  }

  /**
   * Which commit to build: a rollback's own (its image is reused while it exists), a requested commit, the pinned
   * commit, the running commit when the source did not change, or else the branch head. Redeploy builds the head.
   * Returns the image and the env to deploy it with: with `pending`, the env and the mounts get the commit picked here
   * as SPACE_STATION_GIT_SHA (both stored with the deployment) before the build uses it.
   */
  async #githubImage(c: {
    project: Project
    svc: Service
    dep: DeploymentRow
    spec: ServiceSpec
    prev: DeploymentRow | null
    prevSpec: ServiceSpec | null
    opts: EnqueueOptions
    env: Record<string, string>
    pending: PendingCommit | undefined
    log: DeploymentLogger
    signal: AbortSignal
  }): Promise<{ image: ImageInfo; env: Record<string, string> }> {
    const app = this.#app
    const { docker } = app.docker.get()
    const { opts, log, signal, prev } = c
    if (c.spec.source.type !== 'github') throw new DeployError('Not a GitHub source')
    const src = c.spec.source
    const token = githubToken(app)
    let commit: { sha: string; message: string | null; author: string | null } | null = null

    if (opts.from) {
      const info = opts.from.image_id ? await inspectImage(docker, opts.from.image_id) : null
      updateDeployment(app, c.dep.id, {
        git_sha: opts.from.git_sha,
        git_message: opts.from.git_message,
        git_author: opts.from.git_author,
        image_ref: opts.from.image_ref,
      })
      if (info) {
        log.sys(
          `Using the image of deployment #${opts.from.seq} (${opts.from.git_sha?.slice(0, 7) ?? 'unknown commit'})`,
        )
        return { image: info, env: c.env }
      }
      if (!opts.from.git_sha)
        throw new DeployError('The image of that deployment is gone and its commit is unknown')
      log.sys(`The image of deployment #${opts.from.seq} is gone; rebuilding its commit`)
      commit = { sha: opts.from.git_sha, message: opts.from.git_message, author: opts.from.git_author }
    } else if (opts.commit) {
      commit = { sha: opts.commit, message: null, author: null }
    } else if (src.commit) {
      commit = { sha: src.commit, message: null, author: null }
      log.sys(`Building the pinned commit ${src.commit.slice(0, 7)}`)
    } else if (
      opts.trigger === 'apply' &&
      prev?.git_sha &&
      c.prevSpec?.source.type === 'github' &&
      // unpinning is a source change: the branch head, as the source now says
      !c.prevSpec.source.commit &&
      c.prevSpec.source.repo.toLowerCase() === src.repo.toLowerCase() &&
      c.prevSpec.source.branch === src.branch
    ) {
      commit = { sha: prev.git_sha, message: prev.git_message, author: prev.git_author }
      log.sys(
        `Keeping commit ${prev.git_sha.slice(0, 7)}. Redeploy builds the latest commit of ${src.branch}.`,
      )
    } else {
      log.sys(`Looking up the latest commit of ${src.repo}@${src.branch}`)
      try {
        const head = await getCommit(src.repo, src.branch, token, signal)
        commit = { sha: head.sha, message: head.message, author: head.author }
      } catch (err) {
        // the API may be rate limited; git itself still knows the branch head (or the tag's commit: the API takes both)
        const heads = await lsRemoteHeads(src.repo, token, signal, { tags: true }).catch(() => {
          throw new DeployError(err instanceof Error ? err.message : String(err))
        })
        const head = heads.find((h) => h.name === src.branch)
        if (!head) throw new DeployError(`There is no branch or tag ${src.branch} in ${src.repo}`)
        commit = { sha: head.sha, message: null, author: null }
      }
    }
    if (commit.message === null) {
      const info = await getCommit(src.repo, commit.sha, token, signal).catch(() => null)
      if (info) commit = { sha: info.sha, message: info.message, author: info.author }
    }
    log.sys(
      `Commit ${commit.sha.slice(0, 7)}${commit.message ? ` "${commit.message}"` : ''}${commit.author ? ` by ${commit.author}` : ''}`,
    )
    const env = c.pending ? withCommit(c.pending.env, commit.sha) : c.env
    const mounts = c.pending?.mounts?.replaceAll(PENDING_SHA, commit.sha)
    updateDeployment(app, c.dep.id, {
      status: 'building',
      git_sha: commit.sha,
      git_message: commit.message,
      git_author: commit.author,
      ...(c.pending ? { env: app.box.seal(JSON.stringify(env)) } : {}),
      ...(mounts ? { mounts } : {}),
    })
    this.#changed(c.svc, c.dep.id)
    let built: Awaited<ReturnType<typeof buildFromGitHub>>
    try {
      built = await buildFromGitHub({
        app,
        projectSlug: c.project.slug,
        serviceSlug: c.svc.slug,
        serviceId: c.svc.id,
        seq: c.dep.seq,
        source: src,
        sha: commit.sha,
        variables: c.spec.variables,
        env,
        token,
        log,
        signal,
      })
    } catch (err) {
      throw new DeployError(err instanceof Error ? err.message : String(err))
    }
    // without the API (rate limited, say) the checkout still knows the commit's message
    const fromCheckout = commit.message === null ? built.commit : null
    updateDeployment(app, c.dep.id, {
      status: 'deploying',
      image_ref: built.tag,
      ...(fromCheckout ? { git_message: fromCheckout.message, git_author: fromCheckout.author } : {}),
    })
    this.#changed(c.svc, c.dep.id)
    return { image: built, env }
  }

  /**
   * The image of an image-source deployment, with the reference a pull fetched it by (`pulledRef`); null when it is
   * an image Docker already had, the local copy a failed pull fell back to and a pull that found it up to date
   * included. Only a pulled image is tracked for the cleanup (engine/image-tracking.ts).
   *
   * An update is there to install a newer image: when its pull fails, the local copy is mostly the image that runs
   * already, or one a rollback left behind, and it fails here, with the running container untouched. It goes on only
   * with a copy that is the image it is for (`opts.digest`), which another service's pull brought.
   */
  async #resolveImage(
    docker: Docker,
    spec: ServiceSpec,
    prev: DeploymentRow | null,
    prevSpec: ServiceSpec | null,
    opts: EnqueueOptions,
    log: DeploymentLogger,
    signal: AbortSignal,
  ): Promise<{ info: ImageInfo; pulledRef: string | null }> {
    // An image whose tag a later pull moved reports no repo digest on the containerd image store, so the digest
    // already recorded for the same image id is carried forward: a rollback can still re-pull it once it is pruned.
    const withDigest = (info: ImageInfo, known: DeploymentRow): ImageInfo =>
      info.repoDigest || info.id !== known.image_id ? info : { ...info, repoDigest: known.repo_digest }
    if (opts.from) {
      let info = opts.from.image_id ? await inspectImage(docker, opts.from.image_id) : null
      if (info) {
        log.sys(`Using image ${shortId(info.id)} from deployment #${opts.from.seq}`)
        return { info: withDigest(info, opts.from), pulledRef: null }
      }
      if (opts.from.repo_digest) {
        log.sys(`The image is gone; pulling ${opts.from.repo_digest}`)
        await pullImage(docker, opts.from.repo_digest, { onLine: (l) => log.out(l), signal })
        info = await inspectImage(docker, opts.from.repo_digest)
        if (info) return { info, pulledRef: opts.from.repo_digest }
      }
      throw new DeployError('The image of that deployment no longer exists and cannot be pulled by digest')
    }
    if (spec.source.type !== 'image') throw new DeployError('GitHub sources are built by the build runner')
    const ref = normalizeImageRef(spec.source.image)
    const sameSource = prevSpec?.source.type === 'image' && normalizeImageRef(prevSpec.source.image) === ref
    if (sameSource && opts.trigger === 'apply' && prev?.image_id) {
      const info = await inspectImage(docker, prev.image_id)
      if (info) {
        log.sys(`Keeping the current image ${ref} (${shortId(info.id)}). Redeploy pulls a newer one.`)
        return { info: withDigest(info, prev), pulledRef: null }
      }
    }
    log.sys(`Pulling ${ref}`)
    // the same rule as the New service dialog's pull (images.pull): the local copy when the registry fails
    let pulled: PulledImage
    try {
      pulled = await pullOrLocal(docker, ref, { onLine: (l) => log.out(l), signal })
    } catch (err) {
      if (!(err instanceof PullError)) throw err
      throw new DeployError(err.kind === 'missing' ? err.message : `Pull failed: ${err.message}`)
    }
    const { info, fallback, fetched } = pulled
    if (fallback !== null) {
      // on the containerd image store the image's id is the tag's digest
      const wanted =
        !!opts.digest && (info.id === opts.digest || !!info.repoDigest?.endsWith(`@${opts.digest}`))
      if (opts.trigger === 'update' && !wanted) throw new DeployError(`Pull failed: ${fallback}`)
      log.err(`Pull failed (${fallback}); using the local image ${shortId(info.id)}`)
      return { info, pulledRef: null }
    }
    log.sys(`Image ${shortId(info.id)}${info.repoDigest ? ` · ${info.repoDigest}` : ''}`)
    return { info, pulledRef: fetched ? ref : null }
  }

  /** `stayStopped`: the stopped service's container is not started, and keeps restart policy 'no' (see stop()). */
  async #applyLive(
    project: Project,
    svc: Service,
    spec: ServiceSpec,
    prevSpec: ServiceSpec | null,
    prev: ContainerSnapshot,
    log: DeploymentLogger,
    stayStopped: boolean,
  ): Promise<void> {
    const { docker } = this.#app.docker.get()
    const c = docker.getContainer(prev.id)
    await c.update(
      stayStopped ? { ...liveResources(spec), RestartPolicy: { Name: 'no' } } : liveResources(spec),
    )
    log.sys('Updated limits and restart policy')
    // what it ran out of until now is not the limit it has from here on
    if (prevSpec?.resources.memoryMb !== spec.resources.memoryMb) this.states.forgetRestarts(prev.id)
    const info = await c.inspect()
    const current = new Set(Object.keys(info.NetworkSettings.Networks ?? {}))
    const desired = networksFor(spec, project.slug, svc.slug)
    for (const [net, aliases] of desired) {
      if (current.has(net)) continue
      await ensureNetwork(this.#app, net)
      await docker.getNetwork(net).connect({ Container: prev.id, EndpointConfig: { Aliases: aliases } })
      log.sys(`Joined network ${net}`)
    }
    for (const net of current) {
      if (desired.has(net) || isNamesNetwork(net) || !(net.startsWith('s-') || net === EDGE_NETWORK)) continue
      await docker.getNetwork(net).disconnect({ Container: prev.id, Force: false })
      log.sys(`Left network ${net}`)
    }
    // also puts a container that is missing from its names networks back on them
    this.#logNames(
      log,
      'The container',
      await syncNames(this.#app, prev.id, { spec, projectSlug: project.slug, serviceSlug: svc.slug }),
    )
    if (!info.State.Running && !stayStopped) {
      await this.#startActive(c)
      log.sys('Started the container')
    }
  }

  /** Says in the deployment log what syncNames did to a container (`who`, e.g. "The previous container"). */
  #logNames(log: DeploymentLogger, who: string, r: NamesSync): void {
    if (r.joined.length) log.sys(`${who} joined ${r.joined.join(', ')}: the private names lead to it now`)
    if (r.left.length) log.sys(`${who} left ${r.left.join(', ')}`)
    for (const f of r.failed)
      log.err(
        `${who}: could not update its names networks (${f}). The private names still resolve, but during a start-first deploy they may also lead to the new container before it is active.`,
      )
  }

  /**
   * After a deployment ends: removes the containers of the service's inactive deployments, so only the active one
   * stays. Nothing starts an earlier container again (a rollback creates a new one from the deployment's image), and
   * a pile of stopped containers per service reads as leftovers in `docker ps -a`. Each is stopped first, with its
   * stop timeout should it still run, and its last log lines are saved.
   *
   * The one that stays is the container of the service's latest deployment when that failed or was cancelled:
   * stopped, for its full log and a look with Docker's own tools, until the service's next deployment ends.
   */
  async #retain(serviceId: string): Promise<void> {
    const app = this.#app
    const svc = getService(app, serviceId)
    if (!svc) return
    const activeContainer = svc.activeDeploymentId
      ? getDeployment(app, svc.activeDeploymentId)?.container_id
      : null
    const rows = app.db.all<DeploymentRow>(
      `SELECT * FROM deployments WHERE service_id = :s AND container_id IS NOT NULL AND id != :a
       AND status NOT IN (${IN_PROGRESS_SQL}) ORDER BY seq DESC`,
      { s: serviceId, a: svc.activeDeploymentId ?? '' },
    )
    // the latest one that ended: deployments still queued behind it do their own retention
    const latest = app.db.get<{ id: string }>(
      `SELECT id FROM deployments WHERE service_id = :s AND status NOT IN (${IN_PROGRESS_SQL})
       ORDER BY seq DESC LIMIT 1`,
      { s: serviceId },
    )
    const { docker } = app.docker.get()
    const seen = new Set<string>(activeContainer ? [activeContainer] : [])
    for (const d of rows) {
      if (!d.container_id || seen.has(d.container_id)) continue
      seen.add(d.container_id)
      await this.#stopInactive(docker, d.container_id, d)
      if (d.id === latest?.id && (d.status === 'failed' || d.status === 'cancelled')) continue
      try {
        await this.#removeInactive(docker, serviceId, d, d.container_id)
        // its status changed (superseded to removed) after the deployment's own last change event
        this.#changed(svc, d.id)
      } catch (err) {
        app.log.warn({ err, container: d.container_id }, 'cannot remove an old container')
      }
    }
  }

  /**
   * On startup: retention for every service that still has containers of inactive deployments, so an install that
   * kept several per service (as Space station did before) is tidied without a deploy of each service. Only services
   * with a container #retain would remove are looked at, so a start with nothing to tidy makes no Docker call. A
   * service with something in flight is left to its own deployment's end; each of the others on its lock, so a
   * deploy asked for meanwhile waits.
   */
  async #retainAll(): Promise<void> {
    const app = this.#app
    const services = app.db.all<{ service_id: string }>(
      `SELECT DISTINCT d.service_id FROM deployments d
       JOIN services s ON s.id = d.service_id
       LEFT JOIN deployments a ON a.id = s.active_deployment_id
       WHERE d.container_id IS NOT NULL AND d.id != COALESCE(a.id, '') AND d.container_id IS NOT a.container_id
         AND d.status NOT IN (${IN_PROGRESS_SQL})
         AND NOT (d.status IN ('failed', 'cancelled') AND d.seq = (
           SELECT MAX(x.seq) FROM deployments x
           WHERE x.service_id = d.service_id AND x.status NOT IN (${IN_PROGRESS_SQL})))`,
    )
    for (const { service_id: serviceId } of services) {
      if (this.#closing) return
      if (this.busy(serviceId)) continue
      await this.#locks
        .run(serviceId, async () => {
          if (!this.busy(serviceId)) await this.#retain(serviceId)
        })
        .catch((err) => app.log.warn({ err, service: serviceId }, 'retention failed'))
    }
  }

  /**
   * Removes the container of an inactive deployment after saving its last log lines (the deployment's view shows
   * them), with its anonymous volumes: Docker makes one for each folder the image declares as VOLUME that no mount
   * covers, unlabelled, and nothing else would ever remove it (named volumes stay). An image the panel built for the
   * deployment goes with it; a rollback rebuilds the commit. A live update hands its container on to the next
   * deployment, so every deployment that ran in it is recorded as without one; `d`, the latest, keeps the log lines.
   */
  async #removeInactive(
    docker: Docker,
    serviceId: string,
    d: DeploymentRow,
    containerId: string,
  ): Promise<void> {
    const app = this.#app
    try {
      const lines = await tailContainerLogs(docker, containerId, 1000).catch(() => [])
      if (lines.length) {
        mkdirSync(deploymentLogDir(app), { recursive: true })
        writeFileSync(runtimeLogFile(app, d.id), lines.map((l) => JSON.stringify(l)).join('\n'), {
          mode: 0o600,
        })
      }
      await docker.getContainer(containerId).remove({ force: true, v: true })
    } catch (err) {
      if (!isNotFound(err)) throw err
    }
    const ranInIt = app.db.all<DeploymentRow>(
      'SELECT * FROM deployments WHERE service_id = :s AND container_id = :c ORDER BY seq DESC',
      { s: serviceId, c: containerId },
    )
    /** The image each tag names: a live update of a GitHub service tags the same image again. */
    const tags = new Map<string, string>()
    for (const r of ranInIt) {
      updateDeployment(app, r.id, {
        container_id: null,
        status: r.status === 'superseded' ? 'removed' : r.status,
      })
      if (r.image_ref && r.image_id) tags.set(r.image_ref, r.image_id)
    }
    for (const [ref, imageId] of tags) await this.#removeBuiltTag(docker, serviceId, ref, imageId)
  }

  /**
   * Lets a volume of this install go: removes the stopped containers of earlier deployments that still mount it
   * (retention keeps a failed deployment's until the service's next one ends; Docker does not delete a volume any
   * container references), as retention would. Refused with a DeployError, before anything is removed, while another
   * container uses it: the current container of a service, stopped or not, and every container that is not one of
   * those earlier ones (see containersUsing), or while a service whose containers would go is busy. The panel's probe
   * helpers are the caller's. Returns how many containers were removed.
   */
  async releaseVolume(volume: string): Promise<number> {
    const app = this.#app
    const { docker } = app.docker.get()
    const { blocking, retained } = await containersUsing(app, docker, { volume })
    if (blocking.length) throw new DeployError(`Still in use by ${blocking.join('; ')}`)
    const byService = new Map<string, string[]>()
    for (const r of retained)
      byService.set(r.serviceId, [...(byService.get(r.serviceId) ?? []), r.containerId])
    for (const serviceId of byService.keys())
      if (this.busy(serviceId))
        throw new DeployError(
          `${serviceLabel(app, serviceId)} is deploying or busy, and earlier containers of it use this volume: try again once it is done`,
        )
    let removed = 0
    for (const [serviceId, ids] of byService)
      await this.#action(serviceId, async () => {
        for (const containerId of ids) {
          // checked again under the service's lock: a deployment may have ended meanwhile
          const r = retainedContainer(app, serviceId, containerId)
          if (typeof r === 'string') throw new DeployError(`Still in use by ${r}`)
          await this.#removeInactive(docker, serviceId, r, containerId)
          removed++
          this.#changedById(serviceId, r.id)
        }
      })
    return removed
  }

  /**
   * Deletes a volume: its Docker volume, then its folder `<data dir>/volumes/<volume>` with every file in it; a folder
   * without a Docker volume (the Volumes page's "folder only") is deleted alone. In that order: the download helpers a
   * restart left behind (they name the folder in their mounts), the stopped containers of earlier deployments that
   * still mount it (releaseVolume: refused with a DeployError, before anything is removed, while another container
   * uses it), the Docker volume, the folder (detachVolumeFolder, removeDetachedFolder: a link in its place is only
   * removed, never followed; a file there is left as it is, which `folderNote` says; files a container wrote as
   * another user go through a helper).
   *
   * Refused with VolumeRefusedError, and nothing is removed: while this process prepares or streams a download of it
   * (the archive would be cut short; a download asked for while the delete runs is refused in turn, claimVolumeDelete),
   * when a same-named Docker volume was not created by this install, while a container has a host folder mount of the
   * folder or of a folder inside it (containersBinding: the current container of a service, running or not, a
   * deployment in progress, or a container Space station did not create for a service; Docker would let the folder go
   * from under it. A stopped container of an earlier deployment does not hold it back: nothing starts that again), and
   * when `keep` gives a reason. Whether a service's settings still use the volume is the caller's question
   * (core/usage.ts volumeUsers), asked before and once more as `keep`, under the volume's lock (withVolumeLocks) like
   * the last checks of Docker and the removal up to the folder leaving the volume's name, so a deploy never creates a
   * container with it in between (withServiceVolumes). A folder that cannot leave the name (a mount point of its own)
   * is emptied under the lock too, so a deploy never adopts it half deleted. Throws StorageError when it cannot tell
   * where Docker sees the folder.
   *
   * Returns how many stopped containers were removed, whether anything was removed (a Docker volume, or a folder whose
   * deletion began), why not every file of the folder could be deleted, and, when a file stood in the folder's place,
   * that it was left. Once anything is gone that is reported, not thrown, so the caller still records the delete: what
   * is left of a folder renamed out of the volume's name goes at the next start (removeLeftoverFolders).
   */
  async removeVolume(
    volume: string,
    opts: { keep?: () => string | null } = {},
  ): Promise<{ released: number; removed: boolean; folderError: string | null; folderNote?: string }> {
    const app = this.#app
    // validates the name before anything is removed; what is at the path is detachVolumeFolder's to handle
    volumePath(app, volume)
    // claimed before the first await: a download cannot start between this check and the folder's removal
    const release = claimVolumeDelete(volume)
    if (!release)
      throw new VolumeRefusedError(
        `A backup of volume ${volume} is downloading: try again once the download is done`,
        'a backup of it is downloading',
      )
    /** A volume that went takes the history of its files with it (core/file-history.ts): the files are gone. */
    const forgotten = <T extends { removed: boolean }>(result: T): T => {
      if (result.removed && dropVersions(app, volume)) app.bus.change({ kind: 'files', volume })
      return result
    }
    try {
      const name = volumeName(volume)
      const { docker } = app.docker.get()
      const vol = docker.getVolume(name)
      /** Whether the Docker volume is there; refused when it is someone else's. */
      const exists = async (): Promise<boolean> => {
        try {
          if (!isOwnVolume(await vol.inspect(), app.instanceId, volume))
            throw new VolumeRefusedError(
              `The Docker volume ${name} was not created by this Space station`,
              'not created by Space station',
            )
          return true
        } catch (err) {
          if (!isNotFound(err)) throw err
          return false
        }
      }
      const host = await hostDataDir(app).catch((err: unknown) => {
        throw new StorageError(
          `Cannot tell whether a container mounts the folder of volume ${volume}: ${(err as Error).message}`,
        )
      })
      const folders = volumeFolders(app, host, volume)
      const refuseHostFolderMounts = async () => {
        const { blocking } = await containersBinding(app, docker, folders)
        if (blocking.length)
          throw new VolumeRefusedError(
            `The folder of volume ${volume} is mounted as a host folder by ${blocking.join('; ')}: remove that mount (or the container) first`,
            'its folder is mounted as a host folder',
          )
      }
      await refuseHostFolderMounts()
      const first = await exists()
      await removeStaleHelpers(app, docker, { minAgeSeconds: 0, volume })
      const released = first ? await this.releaseVolume(name) : 0
      type Removed = { released: number; removed: boolean; folderError: string | null; folderNote?: string }
      type Detached = { there: boolean; detached: DetachedFolder; folder: FolderRemoval | null }
      const done = await withVolumeLocks([volume], async (): Promise<Removed | Detached> => {
        const why = opts.keep?.() ?? null
        if (why) throw new VolumeRefusedError(why, why)
        await refuseHostFolderMounts()
        // asked again: a deploy may have created it since the first look
        const there = await exists()
        if (there) {
          // a container that started to use it since releaseVolume, which Docker would refuse the removal for
          const { blocking } = await containersUsing(app, docker, { volume: name })
          if (blocking.length) throw new DeployError(`Still in use by ${blocking.join('; ')}`)
          await vol.remove().catch((err) => {
            if (!isNotFound(err)) throw err
          })
        }
        let detached: DetachedFolder
        try {
          detached = detachVolumeFolder(app, volume)
        } catch (err) {
          // nothing of the folder was removed: without a Docker volume nothing else was either, so the caller reports
          // it like Docker's refusals
          if (!there) throw err
          // a file in the folder's place is left, as the Volumes page promises for a volume without a folder
          if (err instanceof FileInPlaceError)
            return {
              released,
              removed: true,
              folderError: null,
              folderNote: `the file at ${err.path} was left as it is`,
            }
          return { released, removed: true, folderError: (err as Error).message }
        }
        // A folder renamed out of the volume's name is deleted once the lock is free: a deploy meanwhile gets a new,
        // empty folder. One deleted where it is (a mount point of its own) is deleted before: a deploy would adopt it
        // half deleted, and the files the deploy's container writes would go with the rest.
        return {
          there,
          detached,
          folder: detached.inPlace ? await removeDetachedFolder(app, detached) : null,
        }
      })
      if (!('detached' in done)) return forgotten(done)
      const folder = done.folder ?? (await removeDetachedFolder(app, done.detached))
      return forgotten({ released, removed: done.there || folder.removed, folderError: folder.error })
    } finally {
      release()
    }
  }

  /**
   * Keeps the container of an inactive deployment down: it must never come back after a reboot, nor keep running
   * next to the active one (a start-first cutover cut short by a panel restart). Stopped with its deployment's stop
   * timeout; stopping a stopped container is a no-op. Then off the names networks: the private names never lead to it.
   */
  async #stopInactive(docker: Docker, containerId: string, d: DeploymentRow | null): Promise<void> {
    const c = docker.getContainer(containerId)
    await c.update({ RestartPolicy: { Name: 'no' } }).catch(() => {})
    await c
      .stop(this.#stopOptions(d))
      .catch(ignore304)
      .catch((err) =>
        this.#app.log.warn(
          { err, container: containerId },
          'cannot stop the container of an inactive deployment',
        ),
      )
    const names = await syncNames(this.#app, containerId, null)
    if (names.failed.length)
      this.#app.log.warn(
        { container: containerId, failed: names.failed },
        'cannot take the container of an inactive deployment off its names networks',
      )
  }

  /** The deployment's stop timeout; without one Docker uses the container's own (set from the same spec). */
  #stopOptions(d: DeploymentRow | null): { t?: number } {
    if (!d) return {}
    try {
      return { t: deploymentSpec(this.#app, d).deploy.stopTimeoutSeconds }
    } catch {
      return {}
    }
  }

  /**
   * Removes the tag the panel put on an image it built for this service. Only when the tag still names that very
   * image and the image carries this install's labels for the service: an image of the user's (or of another
   * install) is never touched. Without force, Docker deletes the image with its last tag, and refuses while a
   * container still uses it.
   */
  async #removeBuiltTag(docker: Docker, serviceId: string, ref: string, imageId: string): Promise<void> {
    const info = await docker
      .getImage(ref)
      .inspect()
      .catch(() => null)
    const labels = info?.Config?.Labels
    if (
      !info ||
      info.Id !== imageId ||
      !isOurs(labels, this.#app.instanceId) ||
      labels?.[LABEL.role] !== 'image' ||
      labels[LABEL.serviceId] !== serviceId
    )
      return
    await docker
      .getImage(ref)
      .remove()
      .catch((err) => {
        if (!isNotFound(err) && !isConflict(err))
          this.#app.log.warn({ err, image: ref }, 'cannot remove an old image')
      })
  }

  /**
   * For a deleted service: removes its own tags (in its repository) from the images this install built, without
   * force, so Docker deletes an image with its last tag and keeps one that another service's tag or container uses.
   * Its own builds left without any tag go by id.
   */
  async #untagBuiltImages(docker: Docker, serviceId: string, repo: string, refs: Set<string>): Promise<void> {
    const app = this.#app
    const images = await docker.listImages({
      filters: {
        label: [`${LABEL.managed}=true`, `${LABEL.instance}=${app.instanceId}`, `${LABEL.role}=image`],
      },
    })
    for (const img of images) {
      if (!isOurs(img.Labels, app.instanceId) || img.Labels[LABEL.role] !== 'image') continue
      const own = img.Labels[LABEL.serviceId] === serviceId
      const tags = (img.RepoTags ?? []).filter((t) => t && t !== '<none>:<none>')
      // on another service's build only the tags its deployments used (reused before builds were per service)
      const mine = tags.filter((t) => t.startsWith(`${repo}:`) && (own || refs.has(t)))
      const targets = mine.length ? mine : own && !tags.length ? [img.Id] : []
      for (const t of targets)
        await docker
          .getImage(t)
          .remove()
          .catch((err) => {
            if (!isNotFound(err) && !isConflict(err))
              app.log.warn({ err, image: t }, 'cannot remove a built image')
          })
    }
  }

  // ── actions ─────────────────────────────────────────────────────────────────

  #activeContainer(svc: Service): {
    active: DeploymentRow
    container: Docker.Container
    spec: ServiceSpec
  } {
    const active = svc.activeDeploymentId ? getDeployment(this.#app, svc.activeDeploymentId) : null
    if (!active?.container_id) throw new DeployError('The service has no active container. Deploy it first.')
    return {
      active,
      container: this.#app.docker.get().docker.getContainer(active.container_id),
      spec: deploymentSpec(this.#app, active),
    }
  }

  /**
   * Sets the restart policy of the service's active container before a start or stop: its deployment's own for a
   * service that runs, 'no' for a stopped one. Docker starts a stopped container whose policy is 'always' (or
   * 'on-failure', after the non-zero exit a stop often leaves) again when the daemon restarts, so a reboot would undo
   * a stop. A failure is logged: the start or stop goes ahead, and the drift check shows the policy.
   */
  async #setRestartPolicy(container: Docker.Container, policy: { Name: string }): Promise<void> {
    await container
      .update({ RestartPolicy: policy })
      .catch((err) =>
        this.#app.log.warn(
          { err, container: container.id, policy: policy.Name },
          'cannot set the restart policy of an active container',
        ),
      )
  }

  /**
   * Starts a service's active container (one that runs already is as asked), or restarts it with `run`. When Docker
   * refuses, its service says so (states.startRefused), and this throws a startError.
   */
  async #startActive(
    container: Docker.Container,
    run: () => Promise<unknown> = () => container.start().catch(ignoreRunning),
  ): Promise<void> {
    try {
      await run()
    } catch (err) {
      await this.states.startRefused(container.id, err)
      throw startError(this.#app, err)
    }
  }

  /**
   * Starts the service's active container; a DeployError when it, or a network it is on, is gone. `via`: the service
   * whose start this one is part of, as one it depends on (engine/dependencies.ts), said in the audit entry.
   */
  async start(serviceId: string, actor: string, opts: { via?: string } = {}): Promise<void> {
    await this.#action(serviceId, async () => {
      const svc = getService(this.#app, serviceId)
      if (!svc) throw new DeployError('Service not found')
      const { container, spec } = this.#activeContainer(svc)
      this.#app.db.run(`UPDATE services SET desired_state = 'running' WHERE id = :id`, { id: serviceId })
      await this.#setRestartPolicy(container, restartPolicyFor(spec))
      await this.#startActive(container)
      await this.states.inspect(container.id)
      audit(this.#app.db, {
        actor,
        action: 'service.start',
        target: serviceLabel(this.#app, serviceId),
        detail: viaDetail(opts.via),
      })
    })
  }

  /**
   * Stops the service's active container, and keeps it stopped. `via`: the service whose stop this one is part of, as
   * one that depends on it (engine/dependencies.ts), said in the audit entry.
   */
  async stop(serviceId: string, actor: string, opts: { via?: string } = {}): Promise<void> {
    await this.#action(serviceId, async () => {
      const svc = getService(this.#app, serviceId)
      if (!svc) throw new DeployError('Service not found')
      const { container, spec } = this.#activeContainer(svc)
      this.#app.db.run(`UPDATE services SET desired_state = 'stopped' WHERE id = :id`, { id: serviceId })
      // as #stopInactive does: it stays stopped across reboots until started
      await this.#setRestartPolicy(container, { Name: 'no' })
      await container.stop({ t: spec.deploy.stopTimeoutSeconds }).catch(ignore304)
      await this.states.inspect(container.id)
      audit(this.#app.db, {
        actor,
        action: 'service.stop',
        target: serviceLabel(this.#app, serviceId),
        detail: viaDetail(opts.via),
      })
    })
  }

  /**
   * Waits until the service's active container passes its health check, the one its deploys wait for (without their
   * watch for crashes after it), within its health timeout. Starting a service waits for this of each service it
   * depends on (engine/dependencies.ts). Holds no lock: it only reads the container.
   */
  async waitHealthy(serviceId: string): Promise<GateResult> {
    const app = this.#app
    const svc = getService(app, serviceId)
    if (!svc) return { ok: false, reason: 'Service not found' }
    const { active, container, spec } = this.#activeContainer(svc)
    const info = await container.inspect()
    const say = (m: string) => app.log.debug({ service: svc.slug }, m)
    return healthGate({
      app,
      docker: app.docker.get().docker,
      containerId: container.id,
      spec: { ...spec, deploy: { ...spec.deploy, watchSeconds: 0 } },
      probeHost: probeHostOf(app, spec),
      // the image's HEALTHCHECK is in the container's config when it has one
      imageHasHealthcheck: hasHealthcheck(info.Config),
      redact: deploymentMask(app, svc.id)(active),
      log: { sys: say, out: say, err: say },
      signal: new AbortController().signal,
    })
  }

  async restart(serviceId: string, actor: string): Promise<void> {
    await this.#action(serviceId, async () => {
      const svc = getService(this.#app, serviceId)
      if (!svc) throw new DeployError('Service not found')
      const { container, spec } = this.#activeContainer(svc)
      this.#app.db.run(`UPDATE services SET desired_state = 'running' WHERE id = :id`, { id: serviceId })
      await this.#setRestartPolicy(container, restartPolicyFor(spec))
      await this.#startActive(container, () => container.restart({ t: spec.deploy.stopTimeoutSeconds }))
      await this.states.inspect(container.id)
      audit(this.#app.db, { actor, action: 'service.restart', target: serviceLabel(this.#app, serviceId) })
    })
  }

  /**
   * Removes each of these volumes that no service of any project uses (core/usage.ts volumeUsers: their settings,
   * staged changes or current deployment mount it or its folder, read afresh for each volume and once more under its
   * lock), with its folder (removeVolume): what deleting services with their volumes does once the services' rows are
   * gone, so they no longer count as users. Kept: one a service uses, every one while a service's settings cannot be
   * read (it may use them), one this install did not create, one a download reads, one whose folder a container mounts
   * as a host folder. What goes wrong with one volume is logged and reported, never thrown, as the services it
   * belonged to are already deleted. Returns what became of each volume, in order (reportVolumes words it as the
   * deletes report it).
   */
  async removeUnusedVolumes(volumes: Iterable<string>): Promise<VolumeOutcome[]> {
    const app = this.#app
    const mine = [...new Set(volumes)]
    const out: VolumeOutcome[] = []
    if (!mine.length) return out
    // where Docker sees the volumes' folders, for the services with a host folder mount of one; unknown, removeVolume
    // refuses each volume anyway
    const host = await hostDataDir(app).catch(() => null)
    /**
     * Why the volume stays, read afresh for each volume: the folder of an earlier one can take minutes to delete, and
     * a service of another project may start to use a later one meanwhile.
     */
    const keptBecause = (volume: string): string | null => {
      let users: ResourceUse[] | null = null
      try {
        users = volumeUsers(
          usage(app, { strict: true }),
          volume,
          host ? volumeFolders(app, host, volume) : [],
        )
      } catch (err) {
        if (!(err instanceof UsageUnknownError)) throw err
        app.log.warn({ err, volume }, 'keeping a volume of deleted services: another service may use it')
      }
      return volumeKeptBecause(users)
    }
    for (const volume of mine) {
      // before anything of it is removed (releaseVolume removes stopped containers), then again right before the
      // removal, under the volume's lock (removeVolume)
      const because = keptBecause(volume)
      if (because) {
        out.push({ volume, removed: false, kept: because })
        continue
      }
      try {
        const { removed, folderError, folderNote } = await this.removeVolume(volume, {
          keep: () => keptBecause(volume),
        })
        if (folderError) app.log.warn({ volume, error: folderError }, 'cannot remove the folder of a volume')
        if (folderNote) app.log.info({ volume, note: folderNote }, 'removed a volume without a folder')
        out.push({
          volume,
          removed,
          ...(folderError ? { failed: `its folder: ${folderError}` } : {}),
          ...(folderNote ? { note: folderNote } : {}),
        })
      } catch (err) {
        if (err instanceof VolumeRefusedError) {
          // why in a few words: not its own, or a download of it runs
          out.push({ volume, removed: false, kept: err.reason })
          app.log.warn({ volume, reason: err.message }, 'kept a volume of a deleted service')
          continue
        }
        out.push({ volume, removed: false, failed: dockerErrorMessage(err) })
        app.log.warn({ err, volume }, 'cannot remove volume')
      }
    }
    return out
  }

  /**
   * Removes the service's containers (stopped gracefully first), the tags of the images built for it, and, when
   * asked, the volumes it was deployed with that no other service uses, with their folders (removeUnusedVolumes).
   * Volumes are server-wide, so a service of any project that uses one keeps it (core/usage.ts); so does a service
   * whose settings cannot be read, as it may. Only objects this install labelled are touched: a same-named volume it
   * did not create is kept. Once the service's row is gone, nothing is thrown, as the callers would report a service
   * that is still there: a volume that cannot be removed is logged and reported in the result and the audit entry,
   * its deployment logs and built images are logged (the clean-up removes built images that no deployment uses).
   * Returns the volumes kept and those that could not be removed, each as `<volume> (<why>)`. Takes the service's own
   * lock: never call it under that lock (KeyedMutex is not reentrant); the project delete (engine/projects.ts) calls
   * it under the project's lock only.
   *
   * `staged`: an apply runs a staged deletion. Until the lock is there (the other deletes of the apply and a deploy of
   * this service can take minutes) the user may take it back (Keep service) or stage it again, with its volumes or
   * without. So the row decides then, not `withVolumes`, and a service that is kept is left alone. From that moment
   * `deleting` is true, and staging refuses what it could no longer hold to.
   */
  async deleteService(
    serviceId: string,
    withVolumes: boolean,
    actor: string,
    opts: { staged?: boolean } = {},
  ): Promise<DeleteResult> {
    const app = this.#app
    let result: DeleteResult = { keptVolumes: [], failedVolumes: [] }
    const run = async () => {
      const svc = getService(app, serviceId)
      if (!svc || (opts.staged && !svc.pendingDelete)) return
      if (opts.staged) withVolumes = svc.pendingDelete === 2
      this.#deleting.add(serviceId)
      const project = getProject(app, svc.projectId)
      const { docker } = app.docker.get()
      // read while its deployments are still there: the names its references resolved to when deployed count
      const volumesToRemove = withVolumes ? deployedVolumes(app, svc) : []
      // Only the containers the panel created for it (role service). A container started by hand from an image the
      // panel built carries that image's labels (managed, instance, service id, role image) and is not the panel's.
      const containers = await docker.listContainers({
        all: true,
        filters: {
          label: [
            `${LABEL.instance}=${app.instanceId}`,
            `${LABEL.serviceId}=${serviceId}`,
            `${LABEL.role}=service`,
          ],
        },
      })
      for (const c of containers) {
        if (
          !isOurs(c.Labels, app.instanceId) ||
          c.Labels[LABEL.serviceId] !== serviceId ||
          c.Labels[LABEL.role] !== 'service'
        )
          continue
        const container = docker.getContainer(c.Id)
        // the container's own stop signal and timeout, so a kept volume is shut down cleanly
        if (c.State === 'running' || c.State === 'restarting') {
          await container.update({ RestartPolicy: { Name: 'no' } }).catch(() => {})
          await container.stop().catch(() => {})
        }
        // with its anonymous volumes (image VOLUMEs no mount covers: unlabelled, nothing else would remove them);
        // named volumes stay, see below
        await container.remove({ v: true }).catch(async (err) => {
          if (isNotFound(err)) return
          // still running (its stop failed): removed by force as a last resort
          await container.remove({ force: true, v: true }).catch((e) => {
            if (!isNotFound(e)) throw e
          })
        })
      }
      const refs = new Set(
        app.db
          .all<{ image_ref: string }>(
            'SELECT DISTINCT image_ref FROM deployments WHERE service_id = :s AND image_ref IS NOT NULL',
            { s: serviceId },
          )
          .map((r) => r.image_ref),
      )
      const deploymentIds = app.db.all<{ id: string }>('SELECT id FROM deployments WHERE service_id = :s', {
        s: serviceId,
      })
      recordSecretNames(app)
      app.db.run('DELETE FROM services WHERE id = :id', { id: serviceId })
      for (const d of deploymentIds) {
        try {
          removeDeploymentLogs(app, d.id)
        } catch (err) {
          app.log.warn({ err, deployment: d.id }, 'cannot remove a log of a deleted service')
        }
      }
      if (project)
        await this.#untagBuiltImages(docker, serviceId, builtImageRepo(project.slug, svc.slug), refs).catch(
          (err) =>
            app.log.warn({ err, service: svc.slug }, 'cannot remove the built images of a deleted service'),
        )
      // only volumes it was deployed with: a mount that was only staged never held its data. The service's row is
      // gone, so it no longer counts as a user of them.
      const { kept, failed } = reportVolumes(
        withVolumes ? await this.removeUnusedVolumes(volumesToRemove) : [],
      )
      audit(app.db, {
        actor,
        action: 'service.delete',
        target: `${project?.slug}/${svc.slug}`,
        detail: withVolumes
          ? [
              'with volumes',
              kept.length ? `kept ${kept.join(', ')}` : '',
              failed.length ? `could not remove ${failed.join(', ')}` : '',
            ]
              .filter(Boolean)
              .join('; ')
          : '',
      })
      result = { keptVolumes: kept, failedVolumes: failed }
      app.bus.change({ kind: 'project', projectId: svc.projectId })
      app.bus.change({ kind: 'volumes' })
      await this.routesChanged()
    }
    // the mark goes under the lock, before another delete of the service could set its own
    await this.#action(serviceId, () => run().finally(() => this.#deleting.delete(serviceId)))
    return result
  }

  /**
   * On startup (and when Docker comes back): deployments that were in progress when the panel stopped are failed and
   * the previous container restored, then containers of inactive deployments that still run are stopped, the active
   * ones put on their names networks, and the containers of inactive deployments removed as after a deploy
   * (#retainAll).
   *
   * The interrupted deployments are claimed before this returns: the recovery of each of their services is queued on
   * the service's lock at once, so a deploy or action asked for later waits for it, and the service shows as
   * recovering until then. The rest runs in the background (a container that ignores its stop signal can take its whole
   * stop timeout); the promise settles once everything is done, and never rejects. A row that cannot be fully
   * recovered is still failed, and the others are still recovered.
   */
  recoverInterrupted(): Promise<void> {
    const app = this.#app
    // deployments this process runs are not interrupted (Docker reconnected while the panel was up)
    const rows = app.db
      .all<DeploymentRow>(`SELECT * FROM deployments WHERE status IN (${IN_PROGRESS_SQL}) ORDER BY seq`)
      .filter((d) => !this.#done.has(d.id) && !this.#claimed.has(d.id))
    const byService = new Map<string, DeploymentRow[]>()
    for (const d of rows) {
      byService.set(d.service_id, [...(byService.get(d.service_id) ?? []), d])
      this.#claimed.add(d.id)
    }
    this.#recoveries++
    const recoveries = [...byService].map(([serviceId, list]) => {
      this.#recovering.set(serviceId, (this.#recovering.get(serviceId) ?? 0) + 1)
      // KeyedMutex.run takes the lock before its first await: whatever asks for it from now on comes after
      return (
        this.#locks
          .run(serviceId, () => this.#recover(list))
          .finally(() => {
            const n = (this.#recovering.get(serviceId) ?? 1) - 1
            if (n > 0) this.#recovering.set(serviceId, n)
            else this.#recovering.delete(serviceId)
            for (const d of list) this.#claimed.delete(d.id)
            this.#changedById(serviceId)
            this.#syncPendingNames(serviceId)
          })
          // e.g. the panel closed its database meanwhile: what is left is recovered at the next start
          .catch((err) => app.log.warn({ err, service: serviceId }, 'cannot recover interrupted deployments'))
      )
    })
    for (const serviceId of byService.keys()) this.#changedById(serviceId)
    return (async () => {
      try {
        // first, so a deploy asked for once the panel listens already gets a free container name
        await this.#raiseNextSeq().catch((err) =>
          app.log.warn({ err }, 'cannot check the deployment numbers of the existing containers'),
        )
        await Promise.all(recoveries)
        if (rows.length) app.log.warn({ count: rows.length }, 'recovered interrupted deployments')
        await this.#stopStrays().catch((err) =>
          app.log.warn({ err }, 'cannot check for containers of inactive deployments'),
        )
        await this.#syncActiveNames().catch((err) =>
          app.log.warn({ err }, 'cannot put the active containers on their names networks'),
        )
        await this.#retainAll().catch((err) =>
          app.log.warn({ err }, 'cannot remove the containers of inactive deployments'),
        )
      } finally {
        this.#recoveries--
      }
    })()
  }

  /** Fails a service's interrupted deployments (oldest first) and puts its active container back as it was. */
  async #recover(rows: DeploymentRow[]): Promise<void> {
    const app = this.#app
    for (const d of rows) {
      // the rest is left for the next start
      if (this.#closing) return
      // e.g. cancelled while it waited for this recovery
      if (!IN_PROGRESS_DEPLOYMENT.has(getDeployment(app, d.id)?.status ?? 'failed')) continue
      let log: DeploymentLogger | null = null
      try {
        const mask = deploymentMask(app, d.service_id)
        let redact = mask(d)
        log = new DeploymentLogger(app, d.id, (text) => redact(text))
        log.err('Interrupted: Space station stopped while this deployment was running')
        const { docker } = app.docker.get()
        const svc = getService(app, d.service_id)
        const active = svc?.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null
        // what Docker refuses from here on is mostly to start the active one's container
        redact = mask(d, active)
        if (d.container_id && d.container_id !== active?.container_id)
          await this.#stopInactive(docker, d.container_id, d)
        if (svc && active?.container_id) await this.#restoreActive(docker, svc, active, d, log)
      } catch (err) {
        app.log.warn({ err, deployment: d.id }, 'cannot fully recover an interrupted deployment')
        log?.err(`Recovery failed: ${dockerErrorMessage(err)}`)
      } finally {
        updateDeployment(app, d.id, {
          status: 'failed',
          error: INTERRUPTED_ERROR,
          finished_at: Date.now(),
        })
        log?.close()
        app.bus.deploymentDone(d.id)
        this.#changedById(d.service_id, d.id)
        this.deploymentEnded(d.id)
      }
    }
  }

  /**
   * After the deployment `interrupted` was cut short: puts the service's active container back as the service wants
   * it. It gets its deployment's restart policy ('no' when the service is stopped, as stop() leaves it), whatever its
   * state, and runs again when the service should run. A recreate's stop-previous step sets 'no' and then stops it;
   * Docker carries that stop out even after the panel is gone, and reports the container running until it has
   * stopped. So a container that still runs with 'no' where its deployment says otherwise, or whose stop step was cut
   * short, is waited for (at most its stop timeout and a margin) and then started again.
   */
  async #restoreActive(
    docker: Docker,
    svc: Service,
    active: DeploymentRow,
    interrupted: DeploymentRow,
    log: DeploymentLogger,
  ): Promise<void> {
    const app = this.#app
    const id = active.container_id
    if (!id) return
    const spec = deploymentSpec(app, active)
    const run = svc.desiredState === 'running'
    const policy = run ? restartPolicyFor(spec) : { Name: 'no' }
    const info = await this.states.details(id, performance.now())
    // gone: the drift check reports that
    if (!info) return
    const c = docker.getContainer(id)
    const stopping =
      run &&
      info.State?.Status === 'running' &&
      (((info.HostConfig?.RestartPolicy?.Name || 'no') === 'no' && policy.Name !== 'no') ||
        !!app.db.get(
          `SELECT 1 AS x FROM deployment_steps WHERE deployment_id = :d AND step = 'stop-previous' AND status = 'running'`,
          { d: interrupted.id },
        ))
    try {
      await c.update({ RestartPolicy: policy })
    } catch (err) {
      app.log.warn({ err, container: id }, 'cannot restore the restart policy of an active container')
      log.err(`Could not restore the restart policy of deployment #${active.seq}: ${dockerErrorMessage(err)}`)
    }
    if (!run) return
    let state: string | undefined = info.State?.Status
    if (stopping) {
      const seconds = spec.deploy.stopTimeoutSeconds + STOP_WAIT_MARGIN_SECONDS
      log.sys(
        `Waiting up to ${seconds}s for deployment #${active.seq} to finish stopping, as this deployment began`,
      )
      const timeout = AbortSignal.timeout(seconds * 1000)
      await c.wait({ condition: 'not-running', abortSignal: timeout }).catch((err) => {
        if (!timeout.aborted) log.err(`Could not wait for it to stop: ${dockerErrorMessage(err)}`)
      })
      state = (await this.states.inspect(id))?.state
      if (state === 'running') {
        log.sys(`Deployment #${active.seq} still runs: it was left running`)
        return
      }
    }
    if (!state || state === 'running' || state === 'restarting') return
    try {
      await c.start().catch(ignoreRunning)
      log.sys(`Restarted the previous deployment #${active.seq}`)
    } catch (err) {
      app.log.warn({ err, container: id }, 'cannot start the active container again')
      log.err(`Could not start the previous deployment #${active.seq}: ${dockerErrorMessage(err)}`)
      await this.states.startRefused(id, err)
    }
  }

  /**
   * Raises each service's next deployment number above those of its existing containers. After a restore of an older
   * database, the containers deployed since that copy are still there, unknown to it: a new container must not get
   * the name of one of them (`<project>-<service>-<seq>`), which Docker would refuse.
   */
  async #raiseNextSeq(): Promise<void> {
    const app = this.#app
    const { docker } = app.docker.get()
    const list = await docker.listContainers({
      all: true,
      filters: { label: [`${LABEL.instance}=${app.instanceId}`, `${LABEL.role}=service`] },
    })
    const highest = new Map<string, number>()
    for (const c of list) {
      const serviceId = c.Labels?.[LABEL.serviceId]
      if (!isOurs(c.Labels, app.instanceId) || c.Labels[LABEL.role] !== 'service' || !serviceId) continue
      const seq = Number(c.Labels[LABEL.seq])
      if (Number.isSafeInteger(seq) && seq > (highest.get(serviceId) ?? 0)) highest.set(serviceId, seq)
    }
    if (!highest.size) return
    app.db.run(
      `UPDATE services SET next_seq = MAX(next_seq, m.value + 1) FROM json_each(:m) AS m WHERE services.id = m.key`,
      { m: JSON.stringify(Object.fromEntries(highest)) },
    )
  }

  /**
   * Services with a deployment, a start/stop/restart/delete, a recovery or an exclusive() hold in flight in this
   * process.
   */
  #busyServices(): Set<string> {
    const busy = new Set([...this.#actions.keys(), ...this.#recovering.keys(), ...this.#exclusive.keys()])
    for (const id of this.#done.keys()) {
      const serviceId = getDeployment(this.#app, id)?.service_id
      if (serviceId) busy.add(serviceId)
    }
    return busy
  }

  /**
   * Puts every service's active container on its names networks (live, nothing restarts): one whose activation a
   * panel restart cut short joins them here. Each under its service's lock; a service with a deployment, action or
   * recovery in flight is synced once that is done (#syncPendingNames).
   */
  async #syncActiveNames(): Promise<void> {
    const rows = this.#app.db.all<{ service_id: string; id: string }>(
      `SELECT s.id AS service_id, d.id FROM services s JOIN deployments d ON d.id = s.active_deployment_id
       WHERE d.container_id IS NOT NULL`,
    )
    for (const d of rows) {
      // checked and locked in one go: a deploy enqueued after this waits for the lock taken here
      if (this.#busyServices().has(d.service_id)) {
        this.#namesPending.add(d.service_id)
        continue
      }
      await this.#locks.run(d.service_id, () => this.#syncActiveNamesOf(d.service_id, d.id))
    }
  }

  /**
   * Puts the service's active container on its names networks (and off the others); run under the service's lock,
   * never throws. With `deploymentId`, only while that deployment is still the active one: a deploy that ended
   * meanwhile has activated (and named) another container.
   */
  async #syncActiveNamesOf(serviceId: string, deploymentId?: string): Promise<void> {
    const app = this.#app
    try {
      const d = app.db.get<DeploymentRow & { project_slug: string; service_slug: string }>(
        `SELECT d.*, p.slug AS project_slug, s.slug AS service_slug FROM services s
         JOIN projects p ON p.id = s.project_id JOIN deployments d ON d.id = s.active_deployment_id
         WHERE s.id = :s`,
        { s: serviceId },
      )
      if (!d?.container_id || (deploymentId && d.id !== deploymentId)) return
      const r = await syncNames(app, d.container_id, {
        spec: deploymentSpec(app, d),
        projectSlug: d.project_slug,
        serviceSlug: d.service_slug,
      })
      if (r.joined.length || r.left.length)
        app.log.info(
          { container: d.container_name, joined: r.joined, left: r.left },
          'updated the names networks of an active container',
        )
      if (r.failed.length)
        app.log.warn(
          { container: d.container_name, failed: r.failed },
          'cannot put an active container on its names networks',
        )
    } catch (err) {
      app.log.warn({ err, service: serviceId }, 'cannot put an active container on its names networks')
    }
  }

  /**
   * Syncs the names networks of a service #syncActiveNames left out because it was busy, once nothing is in flight for
   * it any more: an action, or a deployment that failed or was cancelled, leaves its active container as it was.
   * Queued on the service's lock at once, so a deploy or action asked for from now on waits for it.
   */
  #syncPendingNames(serviceId: string): void {
    if (!this.#namesPending.has(serviceId) || this.#closing || this.busy(serviceId)) return
    this.#namesPending.delete(serviceId)
    void this.#locks.run(serviceId, () => this.#syncActiveNamesOf(serviceId))
  }

  /**
   * Stops running service containers that are not their service's active one. The panel stopping between a
   * start-first cutover and the stop of the old container leaves it running next to the new one (and coming back
   * after every reboot). Services with a deployment or action in flight in this process are left alone, as are
   * containers of deployments the database does not know: after a restore of an older database, those deployed since
   * the copy may be what serves the service now, and only the user can tell.
   */
  async #stopStrays(): Promise<void> {
    const app = this.#app
    const { docker } = app.docker.get()
    const running = await docker.listContainers({
      all: true,
      filters: {
        label: [`${LABEL.instance}=${app.instanceId}`, `${LABEL.role}=service`],
        status: ['running', 'restarting'],
      },
    })
    const busy = this.#busyServices()
    const strays = running.filter((c) => {
      const serviceId = c.Labels?.[LABEL.serviceId]
      if (!isOurs(c.Labels, app.instanceId) || c.Labels[LABEL.role] !== 'service' || !serviceId) return false
      if (busy.has(serviceId)) return false
      const svc = app.db.get<{ container_id: string | null }>(
        `SELECT d.container_id FROM services s LEFT JOIN deployments d ON d.id = s.active_deployment_id
         WHERE s.id = :id`,
        { id: serviceId },
      )
      return !!svc && svc.container_id !== c.Id
    })
    await Promise.all(
      strays.map(async (c) => {
        const d = getDeployment(app, c.Labels[LABEL.deployment] ?? '')
        const container = c.Names?.[0]?.replace(/^\//, '')
        if (!d) {
          app.log.warn(
            { container, deployment: c.Labels[LABEL.deployment] },
            'left running a container of a deployment the database does not know (was an older database restored?)',
          )
          return
        }
        app.log.warn(
          { container, deployment: d.id },
          'stopping the container of an inactive deployment that was still running',
        )
        await this.#stopInactive(docker, c.Id, d)
        this.#changedById(c.Labels[LABEL.serviceId] ?? '', d.id)
      }),
    )
  }

  /** #changed for a service known only by id (it may have been deleted meanwhile). */
  #changedById(serviceId: string, deploymentId?: string): void {
    const row = this.#app.db.get<{ project_id: string }>('SELECT project_id FROM services WHERE id = :id', {
      id: serviceId,
    })
    if (row) this.#changed({ id: serviceId, projectId: row.project_id }, deploymentId)
  }
}
