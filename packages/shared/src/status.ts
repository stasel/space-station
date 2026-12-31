/** One mapping from Docker state to what the panel shows, used by the server and the UI alike. */

export const serviceStatuses = [
  'new',
  'recovering',
  'deploying',
  'online',
  'unhealthy',
  'crashing',
  'crashed',
  'oom',
  'stopped',
  'missing',
  'failed',
] as const
export type ServiceStatus = (typeof serviceStatuses)[number]

export const deploymentStatuses = [
  'queued',
  'building',
  'deploying',
  'active',
  'superseded',
  'failed',
  'cancelled',
  'removed',
] as const
export type DeploymentStatus = (typeof deploymentStatuses)[number]

export const IN_PROGRESS_DEPLOYMENT: ReadonlySet<DeploymentStatus> = new Set([
  'queued',
  'building',
  'deploying',
])

export type ContainerState = 'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead'
export type ContainerHealth = 'none' | 'starting' | 'healthy' | 'unhealthy'

export interface ContainerSnapshot {
  id: string
  name: string
  state: ContainerState
  health: ContainerHealth
  exitCode: number | null
  oomKilled: boolean
  restartCount: number
  startedAt: number | null
  finishedAt: number | null
  /**
   * Restarts by the restart policy in the last few minutes. Docker restarts a container that ran 10 s or more
   * after only 100 ms, so a crash loop mostly looks 'running'; this is what still tells it apart.
   */
  recentRestarts?: number
  /** The latest of those restarts followed an out-of-memory kill (Docker clears OOMKilled on the restart). */
  lastRestartOom?: boolean
  /**
   * How the last run ended, also while the container runs again, when Docker itself says 0; null when that is not known
   * (it never ended, it was started, restarted or given another memory limit since, or events of Docker were missed).
   * `exitCode` is Docker's, for one that is down.
   */
  lastExitCode?: number | null
  /**
   * Docker refused the last start (a host port that is taken, say). `exitCode` and `finishedAt` are then not about it:
   * they are those of the run before, though Docker can put 128 in place of an exit code 0.
   */
  startFailed?: boolean
}

export interface ServiceStatusInput {
  /**
   * The panel restarted while a deployment of the service was running, and is still putting its previous container
   * back. Deploys and actions of the service wait for that.
   */
  recovering?: boolean
  /** The service has been deployed at least once. */
  hasActiveDeployment: boolean
  desiredState: 'running' | 'stopped'
  /** A deployment for the service is queued, building or deploying. */
  deploying: boolean
  /** The latest deployment failed (and nothing is active). */
  latestFailed: boolean
  /** The active deployment's container, or null when Docker no longer has it. */
  container: ContainerSnapshot | null
}

export function serviceStatus(s: ServiceStatusInput): ServiceStatus {
  // the interrupted deployment still reads as in progress until its recovery is done
  if (s.recovering) return 'recovering'
  if (s.deploying) return 'deploying'
  if (!s.hasActiveDeployment) return s.latestFailed ? 'failed' : 'new'
  const c = s.container
  if (!c) return 'missing'
  switch (c.state) {
    case 'running':
      if ((c.recentRestarts ?? 0) > 0) return c.lastRestartOom ? 'oom' : 'crashing'
      return c.health === 'unhealthy' ? 'unhealthy' : 'online'
    case 'restarting':
      return c.oomKilled || c.lastRestartOom ? 'oom' : 'crashing'
    case 'exited':
    case 'dead':
      if (s.desiredState === 'stopped') return 'stopped'
      // a start that Docker refused is no end that was meant, nor one for memory, whatever the run before ended with
      if (c.startFailed) return 'crashed'
      if (c.oomKilled) return 'oom'
      return c.exitCode === 0 ? 'stopped' : 'crashed'
    default:
      // one that never ran, as Docker refused its first start
      return c.startFailed && s.desiredState === 'running' ? 'crashed' : 'stopped'
  }
}

export type Tone = 'success' | 'warning' | 'danger' | 'muted' | 'info' | 'staged'

export const SERVICE_STATUS_META: Record<ServiceStatus, { label: string; tone: Tone; pulse?: boolean }> = {
  new: { label: 'Not deployed', tone: 'muted' },
  recovering: { label: 'Recovering', tone: 'info', pulse: true },
  deploying: { label: 'Deploying', tone: 'info', pulse: true },
  online: { label: 'Online', tone: 'success' },
  unhealthy: { label: 'Unhealthy', tone: 'warning' },
  crashing: { label: 'Crashing', tone: 'danger', pulse: true },
  crashed: { label: 'Crashed', tone: 'danger' },
  oom: { label: 'Crashed (out of memory)', tone: 'danger' },
  stopped: { label: 'Stopped', tone: 'muted' },
  missing: { label: 'Container missing', tone: 'warning' },
  failed: { label: 'Deploy failed', tone: 'danger' },
}

export const DEPLOYMENT_STATUS_META: Record<
  DeploymentStatus,
  { label: string; tone: Tone; pulse?: boolean }
> = {
  queued: { label: 'Queued', tone: 'muted', pulse: true },
  building: { label: 'Building', tone: 'info', pulse: true },
  deploying: { label: 'Deploying', tone: 'info', pulse: true },
  active: { label: 'Active', tone: 'success' },
  superseded: { label: 'Superseded', tone: 'muted' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'muted' },
  removed: { label: 'Removed', tone: 'muted' },
}

/** Docker's health string from `docker ps` Status, e.g. "Up 3 minutes (healthy)". */
export function healthFromStatusText(status: string | undefined): ContainerHealth {
  if (!status) return 'none'
  if (status.includes('(healthy)')) return 'healthy'
  if (status.includes('(unhealthy)')) return 'unhealthy'
  if (status.includes('(health: starting)')) return 'starting'
  return 'none'
}
