import type { FastifyBaseLogger } from 'fastify'
import type { SetupToken } from '#/auth/setup-token.ts'
import type { Bus } from '#/bus.ts'
import type { CaddyManager } from '#/caddy/manager.ts'
import type { Config } from '#/config.ts'
import type { Settings } from '#/db/settings.ts'
import type { Db } from '#/db/sqlite.ts'
import type { DockerConnection } from '#/docker/client.ts'
import type { VolumeFileStore } from '#/docker/volume-files.ts'
import type { Engine } from '#/engine/engine.ts'
import type { FileSaves } from '#/engine/file-saves.ts'
import type { HostSampler } from '#/metrics/host.ts'
import type { LiveMetrics } from '#/metrics/live.ts'
import type { MetricsSampler } from '#/metrics/sampler.ts'
import type { Notifier } from '#/notify/notifier.ts'
import type { SecretBox } from '#/security/secretbox.ts'

/**
 * Docker may be down when the panel starts; requests that need it fail with a clear message until it is back. Once
 * connected, `conn` stays: each call finds out for itself whether Docker answers.
 */
export class DockerHolder {
  conn: DockerConnection | null = null
  error: string | null = 'Not connected yet'
  /** Why Docker, once connected, gives no answer any more; null while it does. ContainerStates keeps it. */
  unreachable: string | null = null

  get(): DockerConnection {
    if (!this.conn) throw new DockerUnavailableError(this.error ?? 'Docker is not connected')
    return this.conn
  }

  /**
   * Refuses while Docker is known not to answer, for what must not begin without it (an apply, a project's delete).
   * get() does not: a deploy calls it many times, and must not fail halfway for a connection that dropped for a moment.
   */
  requireReachable(): void {
    this.get()
    if (this.unreachable !== null) throw new DockerUnavailableError(this.unreachable)
  }
}

export class DockerUnavailableError extends Error {
  override name = 'DockerUnavailableError'
}

/** Everything a request handler or background job needs. Built once in startPanel (bootstrap.ts). */
export interface App {
  readonly cfg: Config
  readonly log: FastifyBaseLogger
  readonly db: Db
  readonly box: SecretBox
  readonly bus: Bus
  readonly settings: Settings
  readonly docker: DockerHolder
  readonly setupToken: SetupToken
  readonly instanceId: string
  /** Remote addresses whose X-Forwarded-* headers are trusted (the managed Caddy). */
  readonly trustedProxies: Set<string>
  /** Extra hostnames accepted in the Host header (the panel's own routes through Caddy). */
  readonly allowedHosts: Set<string>
  readonly startedAt: number
  readonly version: string
  /**
   * Whether the manual cleanup may offer what reaches beyond Space station's own objects: the whole Docker host's
   * build cache and untagged images (engine/cleanup.ts). False for test and smoke starts (StartOptions.daemonCleanup),
   * which share the developer's Docker: the server then refuses both before asking Docker anything.
   */
  readonly daemonCleanup: boolean
  /**
   * Whether this start schedules the automatic cleanup (Config.autoCleanup and StartOptions.autoCleanup): a
   * development, test or smoke start does not, whatever the Automatic switch says, and the System page says so.
   */
  readonly autoCleanupScheduled: boolean
  /**
   * Whether this start checks for image updates on its own and runs automatic updates (engine/updates.ts): test, e2e
   * and smoke starts do not (StartOptions.updateSchedule), so they never ask a registry unless a test does.
   */
  readonly updateScheduled: boolean
  /** Set right after the App object is built (the engine needs the App). */
  engine: Engine
  metrics: MetricsSampler
  /** The server's own load and disks (the System page). */
  hostMetrics: HostSampler
  /** The Metrics tab's live range: a reading a second of the services someone watches. */
  liveMetrics: LiveMetrics
  caddy: CaddyManager
  /**
   * Tells what happened: keeps it in the notification center, and sends it to the channels of Settings → Notifications.
   * Its hooks never throw or wait.
   */
  notify: Notifier
  /** The files of volumes, read and written through a helper container per volume (the Files page). */
  files: VolumeFileStore
  /** Changes to those files (a save, a new file or folder, a rename, a delete), one at a time per volume. */
  fileSaves: FileSaves
}
