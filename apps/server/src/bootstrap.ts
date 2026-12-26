import { mkdirSync, readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { type App, DockerHolder } from '#/app.ts'
import { purgeExpiredSessions } from '#/auth/sessions.ts'
import { SetupToken } from '#/auth/setup-token.ts'
import { Bus } from '#/bus.ts'
import { CaddyManager } from '#/caddy/manager.ts'
import type { Config } from '#/config.ts'
import { syncAllowedHosts } from '#/core/domains.ts'
import { getService } from '#/core/records.ts'
import { removeLeftoverFolders } from '#/core/volume-storage.ts'
import { pruneAudit } from '#/db/audit.ts'
import { type DataFolderLock, lockDataFolder } from '#/db/data-lock.ts'
import { existingNightlyBackup, migrate, NIGHTLY_KEEP, nightlyBackup } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { connectDocker, dockerErrorMessage } from '#/docker/client.ts'
import { ContainerStates } from '#/docker/state.ts'
import { removeStaleHelpers } from '#/docker/volume-backup.ts'
import { DockerVolumeFiles } from '#/docker/volume-files.ts'
import { startCleanupSchedule } from '#/engine/cleanup.ts'
import { Engine } from '#/engine/engine.ts'
import { FileSaves } from '#/engine/file-saves.ts'
import { sleep } from '#/engine/locks.ts'
import { resumeNetworkRecreates } from '#/engine/network-recreate.ts'
import { checkAfterDeploy, startUpdateSchedule, stopUpdateWork } from '#/engine/updates.ts'
import { createFastify, registerHttp } from '#/http/server.ts'
import { type HostReader, HostSampler, hostReader } from '#/metrics/host.ts'
import { LiveMetrics } from '#/metrics/live.ts'
import { MetricsSampler } from '#/metrics/sampler.ts'
import { pruneInbox } from '#/notify/inbox.ts'
import { Notifier } from '#/notify/notifier.ts'
import { ServiceWatch } from '#/notify/watch.ts'
import { openSecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

/** How long close() waits for a recovery still running (main.ts allows 10 s for the whole shutdown). */
const RECOVERY_WAIT_MS = 3_000

export interface Panel {
  app: App
  fastify: FastifyInstance
  /** http://host:port the panel listens on. */
  url: string
  close(): Promise<void>
}

export interface StartOptions {
  setupToken?: string
  /** Keep retrying the Docker connection in the background (off for smoke tests). */
  retryDocker?: boolean
  /**
   * Let the manual cleanup offer the whole Docker host's build cache and untagged images (default true). Test, e2e
   * and smoke starts pass false: they share the developer's Docker, whose other work those options would reach.
   */
  daemonCleanup?: boolean
  /**
   * Schedule the automatic cleanup when the config allows it (default true; Config.autoCleanup). Test, e2e and smoke
   * starts pass false, whatever the environment says: their Docker is the developer's.
   */
  autoCleanup?: boolean
  /**
   * Check for image updates on a schedule and run automatic updates (default true; engine/updates.ts). Test, e2e and
   * smoke starts pass false: they never ask a registry on their own, and never update a service unasked.
   */
  updateSchedule?: boolean
  /**
   * What reads the server's load and disks (default: the machine itself; metrics/host.ts). Test, e2e and smoke starts
   * pass one with fixed numbers (fixedHostReader), so a developer's full disk fails no test.
   */
  hostReader?: HostReader
}

/**
 * Starts Space station on its data folder. Refused (DataFolderInUseError) while another process runs on the same one,
 * before anything there is touched: a start migrates the database and recovers the deployments it finds unfinished.
 */
export async function startPanel(cfg: Config, opts: StartOptions = {}): Promise<Panel> {
  mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 })
  const lock = lockDataFolder(cfg.dataDir)
  try {
    return await startLocked(cfg, opts, lock)
  } catch (err) {
    lock.release()
    throw err
  }
}

/** The start itself, once the data folder is this process's; the panel's close() releases `lock`. */
async function startLocked(cfg: Config, opts: StartOptions, lock: DataFolderLock): Promise<Panel> {
  const trustedProxies = new Set<string>()
  const fastify = createFastify(cfg, trustedProxies)
  const log = fastify.log

  const dbFile = join(cfg.dataDir, 'space-station.db')
  const backupDir = join(cfg.dataDir, 'backups')
  migrate(dbFile, backupDir, log)
  const db = new Db(dbFile)
  const settings = new Settings(db)
  let secrets: ReturnType<typeof openSecretBox>
  try {
    secrets = openSecretBox(cfg.masterKeyFile, settings)
  } catch (err) {
    db.close()
    throw err
  }
  if (secrets.created)
    log.warn({ file: cfg.masterKeyFile }, 'created a new master key: back it up separately from the database')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version?: string
  }

  const app = {
    cfg,
    log,
    db,
    box: secrets.box,
    bus: new Bus(),
    settings,
    docker: new DockerHolder(),
    setupToken: new SetupToken(opts.setupToken ?? process.env.SPACE_STATION_SETUP_TOKEN),
    instanceId: settings.get('instanceId'),
    trustedProxies,
    allowedHosts: new Set(cfg.allowedHosts),
    startedAt: Date.now(),
    version: pkg.version ?? '0.0.0',
    daemonCleanup: opts.daemonCleanup !== false,
    autoCleanupScheduled: opts.autoCleanup !== false && cfg.autoCleanup,
    updateScheduled: opts.updateSchedule !== false,
  } as App
  syncAllowedHosts(app)
  const states = new ContainerStates(app)
  app.engine = new Engine(app, states)
  app.metrics = new MetricsSampler(app)
  app.hostMetrics = new HostSampler(app, opts.hostReader ?? hostReader(cfg.dataDir))
  app.liveMetrics = new LiveMetrics(app)
  app.caddy = new CaddyManager(app)
  app.notify = new Notifier(app)
  app.notify.prune()
  app.files = new DockerVolumeFiles(app)
  app.fileSaves = new FileSaves(app)
  /** Tells of services that go down and come back, once `recovered` says their statuses count. */
  const watch = new ServiceWatch(app)
  watch.start()
  app.engine.routesChanged = () => app.caddy.apply()
  app.engine.activeChanged = (serviceId) => {
    checkAfterDeploy(app, serviceId)
    watch.changed(serviceId)
  }
  app.engine.deploymentEnded = (deploymentId) => app.notify.deploymentEnded(deploymentId)
  states.onServiceChange = (serviceId) => {
    const svc = getService(app, serviceId)
    if (svc) app.bus.change({ kind: 'service', projectId: svc.projectId, serviceId })
  }
  states.onReachableChange = () => app.bus.change({ kind: 'system' })

  let closed = false
  let dockerRetry: NodeJS.Timeout | undefined
  /** The recovery of interrupted deployments and the drift check after it, running in the background. */
  let recovery: Promise<void> = Promise.resolve()
  const connect = async (): Promise<void> => {
    try {
      const conn = await connectDocker(cfg.dockerHost)
      app.docker.conn = conn
      app.docker.error = null
      log.info(
        { endpoint: conn.endpoint, engine: conn.daemon.version, api: conn.apiVersion },
        'connected to Docker',
      )
      await states.start()
      // Claimed before anything else is awaited: each service's recovery holds its lock from here on, so a deploy or
      // action asked for once the panel listens waits for it. The recovery itself runs on in the background, so a
      // container that ignores its stop signal cannot keep the panel unreachable for its whole stop timeout.
      const recovered = app.engine.recoverInterrupted()
      // then a network recreate a stop cut short is finished or rolled back: it takes the locks of those networks
      // before either awaits Docker, so the recovery's names sync and any deploy wait for it to create them
      const resumed = resumeNetworkRecreates(app)
      recovery = Promise.all([recovered, resumed]).then(() => {
        app.notify.tellCutShort()
        watch.recovered()
        return app.engine.drift.checkAll()
      })
      // backup helpers a restart left behind (created, never started, binding a volume's folder): nothing of this
      // process uses one yet. Awaited (it is quick), so on the first connect the panel listens only after it: a
      // download started meanwhile could lose its helper
      await removeStaleHelpers(app, conn.docker, { minAgeSeconds: 0 }).catch((err) =>
        log.warn({ error: dockerErrorMessage(err) }, 'removing leftover backup helpers failed'),
      )
      // the folders of deleted volumes that a stop left half removed: in the background, as a big one takes a while
      // (files a container wrote as root need a helper container, hence after connecting)
      void removeLeftoverFolders(app)
      void app.caddy.apply()
      app.bus.change({ kind: 'system' })
    } catch (err) {
      app.docker.error = dockerErrorMessage(err)
      log.error({ error: app.docker.error }, 'cannot reach Docker; retrying in 10s')
      if (opts.retryDocker !== false && !closed) dockerRetry = setTimeout(connect, 10_000)
    }
  }
  await connect()

  // Docker events can be missed (only the last 256 are replayable), so container states are re-read periodically.
  // Then the reconciler compares every active container with its deployment (read-only; it skips busy services).
  // Those are the services' containers: the proxy's is looked at by its own manager.
  const reconcile = setInterval(() => {
    if (!app.docker.conn) return
    void app.caddy.check()
    const since = performance.now()
    // a refresh that failed (Docker unreachable, say) would fail every service's check too: one warning is enough
    void states.refresh().then(
      () => {
        watch.sweep()
        app.notify.keepWaiting()
        return app.engine.drift.checkAll(since)
      },
      (err) => log.warn({ err }, 'reconcile failed'),
    )
  }, 60_000)
  reconcile.unref()

  const backup = () => {
    try {
      const at = new Date()
      const existing = existingNightlyBackup(backupDir, at)
      // e.g. on the first start after a restore: today's copy may be the only one of the state before it
      if (existing) {
        log.info({ file: existing }, 'kept the database copy made earlier today')
        if (settings.get('lastBackupError')) settings.set('lastBackupError', null)
        app.notify.backupDone(true)
        return
      }
      const file = nightlyBackup(db.raw, backupDir, NIGHTLY_KEEP, at)
      settings.set('lastBackupAt', Date.now())
      settings.set('lastBackupError', null)
      app.notify.backupDone(true)
      log.info({ file }, 'database backed up')
    } catch (err) {
      log.warn({ err }, 'the database backup failed')
      try {
        settings.set('lastBackupError', (err as Error).message || String(err))
      } catch {
        // a database that cannot even store this: the warning above and the notification are all there is
      }
      app.notify.backupDone(false)
    }
  }
  const lastBackup = settings.get('lastBackupAt')
  if (!lastBackup || Date.now() - lastBackup > 20 * 3_600_000) backup()

  // Expired sessions, year-old audit entries and old notifications. No timer prunes the build cache, the automatic cleanup included: the
  // panel shares the daemon's builder, so a prune also removes other projects' cache. Docker's own garbage collection
  // handles it, and the System page's "Clean up now" offers it only as an option the admin ticks (engine/cleanup.ts).
  const cleanUp = () => {
    try {
      const sessions = purgeExpiredSessions(db)
      const audits = pruneAudit(db)
      const notifications = pruneInbox(app)
      if (sessions || audits || notifications)
        log.info({ sessions, audits, notifications }, 'removed expired sessions and old entries')
    } catch (err) {
      log.warn({ err }, 'removing expired sessions and old entries failed')
    }
  }
  cleanUp()

  const housekeeping = setInterval(() => {
    backup()
    cleanUp()
  }, 24 * 3_600_000)
  housekeeping.unref()

  // The automatic cleanup of what Space station pulled, built or created and no longer uses: on a server only. A
  // development start (the developer's own instance, whose Docker holds their other work) and test or smoke starts
  // schedule nothing; the System page's Automatic switch is read at each run.
  const cleanupSchedule = app.autoCleanupScheduled ? startCleanupSchedule(app) : null
  // The update checks and the automatic updates at their hour (Settings → Updates); not for test or smoke starts.
  const updateSchedule = app.updateScheduled ? startUpdateSchedule(app) : null

  app.metrics.start()
  app.hostMetrics.start()
  app.caddy.start()

  await registerHttp(fastify, app, appRouter)
  await fastify.listen({ host: cfg.host, port: cfg.port })
  const addr = fastify.server.address() as AddressInfo
  const host = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address

  return {
    app,
    fastify,
    url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${addr.port}`,
    async close() {
      closed = true
      clearTimeout(dockerRetry)
      clearInterval(reconcile)
      clearInterval(housekeeping)
      // waits for a cleanup in flight: it would go on with a closed database
      await cleanupSchedule?.stop()
      // a check in flight would go on with a closed database: its requests are aborted, then it is awaited. Checks a
      // button or a deploy started run without the schedule too
      await (updateSchedule?.stop() ?? stopUpdateWork(app))
      app.metrics.stop()
      app.hostMetrics.stop()
      app.liveMetrics.stop()
      // a recovery still running would go on with a closed database; what it has not done yet, the next start does
      const wait = new AbortController()
      await Promise.race([recovery, sleep(RECOVERY_WAIT_MS, wait.signal)])
      wait.abort()
      // the file helpers go
      await app.files.close()
      // an apply still running (e.g. the one connect() started) would otherwise go on with a closed database
      await app.caddy.stop()
      states.stop()
      // last of what still tells something; what is queued is dropped, as nobody waits minutes for a next try
      watch.stop()
      await app.notify.stop()
      await fastify.close()
      db.close()
      lock.release()
    },
  }
}
