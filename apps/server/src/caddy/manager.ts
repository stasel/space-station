import { createHash } from 'node:crypto'
import { hostnameFor, type ServiceSpec } from '@space-station/shared'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import {
  type CredentialRow,
  type DomainRow,
  dnsTokenRedactor,
  listDomains,
  liveDeployment,
  UnreadableDeploymentError,
} from '#/core/domains.ts'
import { listExternalRoutes } from '#/core/external-routes.ts'
import { CADDY_CONFIG_VOLUME, CADDY_DATA_VOLUME, EDGE_NETWORK, INTERNAL_NETWORK } from '#/core/naming.ts'
import { listAllServices } from '#/core/records.ts'
import { dnsProvider } from '#/dns/providers.ts'
import { putFile } from '#/docker/archive.ts'
import { dockerErrorMessage, isNotFound } from '#/docker/client.ts'
import { execCollect } from '#/docker/exec.ts'
import { baseLabels, isOurs, LABEL } from '#/docker/labels.ts'
import { tailContainerLogs } from '#/docker/logs.ts'
import { findSelfContainer } from '#/docker/self.ts'
import { ensureNetwork } from '#/engine/infra.ts'
import { sleep } from '#/engine/locks.ts'
import {
  caddyErrorText,
  certErrorFrom,
  certFor,
  type OpenCertErrors,
  parseStoredCert,
  type StoredCert,
  storageName,
} from './certs.ts'
import { DNS_IMAGE, imageExists, prepareImage, STOCK_IMAGE } from './image.ts'
import {
  acmeIssuerKey,
  certificateSubjects,
  type RenderDomain,
  type RenderRoute,
  renderCaddyConfig,
} from './render.ts'

const CONFIG_DIR = '/config'
const CONFIG_FILE = 'space-station.json'
const NEXT_FILE = 'space-station.next.json'
const FINGERPRINT_LABEL = 'space-station.caddy-fingerprint'
/** Name suffix of the old Caddy container while a new one takes over. */
const ASIDE_SUFFIX = '-previous'
const LOG_LINES = 300
/** Images built with the DNS provider modules (any version): they can load DNS-01 policies. */
const DNS_REPO = DNS_IMAGE.slice(0, DNS_IMAGE.lastIndexOf(':'))
/** A failed apply is tried again after this, then twice as long each time up to RETRY_MAX_MS. */
const RETRY_FIRST_MS = 15_000
const RETRY_MAX_MS = 5 * 60_000
/** Automatic tries in a row; after that only the next change (or Retry) applies again. */
const RETRY_LIMIT = 8
/** How long stop() waits for the step that runs now (it may still use the database); main.ts allows 10 s. */
const STOP_WAIT_MS = 3_000
const NO_LAN_IP_WARNING =
  'No server LAN IP is set, so ports 80 and 443 are published on every interface of the server, past ufw. Set it in Settings.'
/** What check() reports when a Caddy that was running no longer does. */
const NOT_RUNNING =
  "The proxy's container is not running, so its hostnames do not answer. Press Retry to start it."
const RESTARTING =
  "The proxy's container keeps restarting, so its hostnames do not answer. The Caddy log on the proxy card says why. Press Retry to start it afresh with the current config."

/**
 * What an apply achieved. live: Caddy now routes by the database, or serves nothing at all; false while a running
 * Caddy may still send a hostname to an upstream the database no longer names (its new config did not go through).
 */
export interface ApplyResult {
  live: boolean
  error?: string
}

export type CaddyState = 'off' | 'preparing' | 'starting' | 'running' | 'stopped' | 'error'

export interface CaddyStatus {
  state: CaddyState
  /** What it is busy with (pulling or building the image), shown next to the state. */
  activity: string | null
  containerName: string
  /** The image Caddy runs; with no domains, the one it starts on next (once that is here, or being prepared). */
  image: string | null
  /** The configured server LAN IP that 80/443 are published on; '' = every interface. */
  hostIp: string
  httpPort: number
  httpsPort: number
  appliedAt: number | null
  error: string | null
  warnings: string[]
  /** Hostnames Caddy currently routes. */
  routes: number
  /** Image pull/build output, newest last. */
  log: string[]
  /**
   * What `log` is the output of: a pull (the stock image) or a build (the image with the DNS modules); null before
   * any. Not `image`, which names the image Caddy runs, e.g. the stock one while a failed build's log shows.
   */
  logKind: 'pull' | 'build' | null
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const preparing = (image: string) =>
  image === DNS_IMAGE ? 'Building the Caddy image with DNS modules' : `Pulling ${image}`

/** A new Caddy (image, address or ports) did not start, and the old one is back and serves again (see #kept). */
class PreviousKept extends Error {}

/**
 * Runs the managed Caddy: one container on 80/443 (plus 443/udp), on the edge network with every service that has
 * an HTTP address and on the internal network with the panel. Its config is rendered from the database, uploaded
 * through the Docker archive API, checked with `caddy validate` and applied with `caddy reload`, so a bad config
 * never goes live and a reload never drops the listener. A new image, address or ports need a new container: the
 * config is checked with the new image first, and the old container stays (stopped) until the new one runs. Caddy
 * runs only while at least one domain exists. Which image it runs: see #image.
 */
export class CaddyManager {
  readonly #app: App
  #status: CaddyStatus
  #chain: Promise<void> = Promise.resolve()
  #pending: Promise<ApplyResult> | null = null
  #wiring: Promise<void> | null = null
  /** The certificate check that runs now, if any. */
  #certCheck: Promise<void> | null = null
  #applied: { hash: string; containerId: string } | null = null
  /** The image pull or build that runs now. */
  #preparing: { image: string; abort: AbortController } | null = null
  #certTimer: NodeJS.Timeout | undefined
  #retryTimer: NodeJS.Timeout | undefined
  #retries = 0
  /**
   * After a new Caddy (image, address or ports) did not start and the old one was put back, running: the new one's
   * fingerprint, the old container and the error. Applies then keep the old one's routes current with a reload,
   * instead of stopping it again for the same failure. A change of image, address or ports, or Retry, tries again.
   */
  #kept: { fingerprint: string; containerId: string; error: string } | null = null
  /** Retry was pressed: the next apply reloads Caddy even with the config it has (see apply()). */
  #force = false
  /** The check of the container that is queued or runs now, if any. */
  #checking: Promise<void> | null = null
  /**
   * Per domain id, what the certificate checks saw since its settings or key last changed (`since`): the errors no
   * success replaced, and each name's latest expiry. In memory only: after a restart of Space station the log says.
   */
  readonly #certsSeen = new Map<
    string,
    { since: number; open: OpenCertErrors; notAfter: Map<string, number> }
  >()
  #closed = false
  /** The panel's own container when it runs in Docker (null on the host, as in development). */
  #self: { id: string; name: string } | null | undefined
  #lastEmit = 0

  constructor(app: App) {
    this.#app = app
    this.#status = {
      state: 'off',
      activity: null,
      containerName: app.cfg.caddyContainer,
      image: null,
      hostIp: '',
      httpPort: app.cfg.caddyHttpPort,
      httpsPort: app.cfg.caddyHttpsPort,
      appliedAt: null,
      error: null,
      warnings: [],
      routes: 0,
      log: [],
      logKind: null,
    }
  }

  status(): CaddyStatus {
    // the configured address, so a missing LAN IP shows before Caddy runs too
    return { ...this.#status, hostIp: this.#app.settings.get('serverLanIp'), log: [...this.#status.log] }
  }

  /**
   * Brings Caddy in line with the database. Calls made while an apply runs fold into one more run, which starts
   * after it and reads the latest state. Never throws: problems end up in the status, and a failed apply is tried
   * again a few times, waiting longer each time. Resolves to whether the routes went live (see ApplyResult).
   * `recreate` (the Retry button): a new Caddy that did not start before is tried again (see #kept), one that crashes
   * in a loop is stopped and started with the current config, and a running one reloads its config even when nothing
   * in it changed. That makes Caddy request the certificates it does not have yet at once, instead of after its own
   * wait between tries. A renewal that fails is not hurried by a reload, only by a restart.
   */
  apply(opts: { recreate?: boolean } = {}): Promise<ApplyResult> {
    // a change or a Retry: the automatic tries start over
    this.#retries = 0
    if (opts.recreate) {
      this.#kept = null
      this.#force = true
    }
    return this.#apply()
  }

  #apply(): Promise<ApplyResult> {
    if (this.#pending) return this.#pending
    const pending = this.#queue('applying the Caddy config failed', async () => {
      this.#pending = null
      // taken here: a Retry pressed from now on counts for the run it queues
      const force = this.#force
      this.#force = false
      try {
        return await this.#sync(force)
      } catch (err) {
        // the automatic try that follows still owes the reload
        this.#force ||= force
        throw err
      }
    }).then((result) => result ?? this.#failed())
    this.#pending = pending
    return pending
  }

  start(): void {
    void this.#wirePanel()
    void this.apply()
    this.#scheduleCertCheck(15_000)
  }

  /**
   * Starts nothing new and waits, for a few seconds at most, for the work that runs now: the database it reads and
   * writes is closed next, and a Caddy it would create after the panel's cleanup would be left behind.
   */
  async stop(): Promise<void> {
    this.#closed = true
    this.#preparing?.abort.abort()
    clearTimeout(this.#certTimer)
    clearTimeout(this.#retryTimer)
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.allSettled([this.#chain, this.#wiring, this.#certCheck]),
      new Promise((r) => {
        timer = setTimeout(r, STOP_WAIT_MS)
      }),
    ])
    clearTimeout(timer)
  }

  /**
   * Restarts the Caddy container, then applies the config. Returns at once and runs in turn with apply(): the
   * request asking for it may come through this very Caddy, whose shutdown would wait for it. Progress and errors
   * show in the status.
   */
  restart(): void {
    const restarting = { state: 'starting', activity: 'Restarting Caddy', error: null } as const
    this.#set(restarting)
    void this.#queue('restarting Caddy failed', async () => {
      // again: an apply that ran before this one may have set its own state
      this.#set(restarting)
      const { docker } = this.#app.docker.get()
      const c = docker.getContainer(this.#app.cfg.caddyContainer)
      const info = await c.inspect().catch(() => null)
      if (info && isOurs(info.Config.Labels, this.#app.instanceId)) {
        await c.restart({ t: 3 })
        this.#applied = null
      }
      await this.#sync()
    })
  }

  /**
   * Looks whether the Caddy that was running still does (bootstrap.ts, every minute): between applies nothing else
   * notices that its container was stopped, removed or crashes in a loop. It then only says so in the status, and
   * does not start it: someone may have stopped it on purpose. Once it runs again, an apply brings the status back.
   * In turn with the applies and restarts, which stop Caddy themselves. Never throws.
   */
  check(): Promise<void> {
    this.#checking ??= this.#queue('checking the Caddy container failed', () => this.#checkContainer()).then(
      () => {
        this.#checking = null
      },
    )
    return this.#checking
  }

  async #checkContainer(): Promise<void> {
    const app = this.#app
    const { state, error } = this.#status
    const down = state === 'error' && (error === NOT_RUNNING || error === RESTARTING)
    if (!app.docker.conn || (state !== 'running' && !down)) return
    let info: Docker.ContainerInspectInfo | null = null
    try {
      info = await app.docker.get().docker.getContainer(app.cfg.caddyContainer).inspect()
    } catch (err) {
      // Docker did not answer, which says nothing about the container
      if (!isNotFound(err)) return
    }
    const problem =
      !info?.State.Running || !isOurs(info.Config.Labels, app.instanceId)
        ? NOT_RUNNING
        : info.State.Restarting
          ? RESTARTING
          : null
    if (problem) {
      if (problem !== error) this.#set({ state: 'error', error: problem, activity: this.#activity() })
      return
    }
    // started again by Docker or by hand, it may have another address on the internal network
    if (info) this.#trustProxies(info)
    if (down) void this.#apply()
  }

  /** The internal CA's root certificate (PEM), for browsers and devices to trust. Null until Caddy made one. */
  async rootCertificate(): Promise<string | null> {
    const container = await this.#runningContainer()
    if (!container) return null
    const r = await execCollect(this.#app.docker.get().docker, container, [
      'cat',
      '/data/caddy/pki/authorities/local/root.crt',
    ])
    return r.code === 0 && r.stdout.includes('BEGIN CERTIFICATE') ? r.stdout : null
  }

  /**
   * Reads the certificates Caddy holds and its recent errors into each domain's certificate status: 'issued' (with
   * the earliest expiry) once every certificate the domain needs is valid, the wildcard and, when a route of the
   * domain uses it, the bare name; else 'error' or 'pending'. A valid one keeps 'issued' while its renewal fails,
   * with the error. Errors from before the domain's certificate settings or its DNS key last changed do not count.
   * An error stays until Caddy got the certificate, also when its log line is out of reach by then: Caddy tries a
   * failing certificate hours apart, and a busy proxy logs thousands of lines meanwhile (see #certsSeen).
   */
  async refreshCertificates(): Promise<void> {
    const app = this.#app
    const domains = listDomains(app)
    let changed = false
    const update = (
      id: string,
      prev: { cert_status: string; cert_expires_at: number | null; cert_error: string | null },
      next: { status: string; expiresAt: number | null; error: string | null },
    ) => {
      if (
        prev.cert_status === next.status &&
        prev.cert_expires_at === next.expiresAt &&
        prev.cert_error === next.error
      )
        return
      app.db.run(
        'UPDATE domains SET cert_status = :s, cert_expires_at = :e, cert_error = :err WHERE id = :id',
        {
          s: next.status,
          e: next.expiresAt,
          err: next.error,
          id,
        },
      )
      changed = true
    }
    for (const d of domains)
      if (d.cert_mode === 'http') update(d.id, d, { status: 'none', expiresAt: null, error: null })

    const tls = domains.filter((d) => d.cert_mode !== 'http')
    const container = tls.length ? await this.#runningContainer() : null
    if (container) {
      const { docker } = app.docker.get()
      const found = await execCollect(docker, container, [
        'find',
        '/data/caddy/certificates',
        '-type',
        'f',
        '-name',
        '*.crt',
      ])
      // from the routes #sync renders, so these are the names its config asks Caddy for
      const subjects = certificateSubjects(tls, this.#routes(domains, ''))
      const wanted = new Set([...subjects.values()].flat().map(storageName))
      const certs: StoredCert[] = []
      for (const path of found.stdout.split('\n').filter(Boolean)) {
        if (!wanted.has(path.split('/').at(-2) ?? '')) continue
        const pem = await execCollect(docker, container, ['cat', path])
        const cert = pem.code === 0 ? parseStoredCert(path, pem.stdout) : null
        if (cert) certs.push(cert)
      }
      const redact = dnsTokenRedactor(app)
      const logs = (await tailContainerLogs(docker, container.id, 3000).catch(() => [])).map((l) =>
        redact(l.m),
      )
      // a new token: errors from the old one are not this key's
      const keyChanged = new Map(
        app.db
          .all<{ id: string; updated_at: number }>('SELECT id, updated_at FROM dns_credentials')
          .map((c) => [c.id, c.updated_at] as const),
      )
      const now = Date.now()
      for (const id of this.#certsSeen.keys()) if (!subjects.has(id)) this.#certsSeen.delete(id)
      for (const d of tls) {
        if (d.cert_mode === 'dns01' && !d.credential_id) {
          update(d.id, d, { status: 'error', expiresAt: null, error: 'No DNS API key is selected' })
          continue
        }
        const names = subjects.get(d.id) ?? [`*.${d.name}`]
        const issuerKey = d.cert_mode === 'internal' ? 'local' : acmeIssuerKey(app.cfg.acmeCa)
        const held = names.map((n) => certFor(certs, n, issuerKey)?.notAfter ?? 0)
        const since = Math.max(d.updated_at, (d.credential_id && keyChanged.get(d.credential_id)) || 0)
        let seen = this.#certsSeen.get(d.id)
        if (seen?.since !== since) {
          seen = { since, open: new Map(), notAfter: new Map() }
          this.#certsSeen.set(d.id, seen)
        }
        for (const [i, name] of names.entries()) {
          const before = seen.notAfter.get(name)
          const notAfter = held[i] ?? 0
          // a newer certificate than at the last check: Caddy got it, even if the line that says so is gone already
          if (before !== undefined && notAfter > before) seen.open.delete(name)
          // the latest, so a file that could not be read once does not make the same certificate look new
          seen.notAfter.set(name, Math.max(before ?? 0, notAfter))
        }
        const err = certErrorFrom(logs, names, since, seen.open)
        if (held.every((notAfter) => notAfter > now))
          // still valid while a renewal fails: 'issued' and its date stay, and the error shows next to them
          update(d.id, d, { status: 'issued', expiresAt: Math.min(...held), error: err?.message ?? null })
        else
          update(
            d.id,
            d,
            err
              ? { status: 'error', expiresAt: null, error: err.message }
              : { status: 'pending', expiresAt: null, error: null },
          )
      }
    }
    if (changed) app.bus.change({ kind: 'domains' })
  }

  // ---------------------------------------------------------------------------------------------------------------

  /**
   * Runs a step after the ones queued before it; what it throws ends up in the status (and an apply is tried again
   * later). Null when it failed or the manager was stopped.
   */
  #queue<T>(failure: string, step: () => Promise<T>): Promise<T | null> {
    const next = this.#chain.then(async () => {
      if (this.#closed) return null
      try {
        return await step()
      } catch (err) {
        this.#app.log.error({ err }, failure)
        // an image pull or build goes on meanwhile: the clean-up keeps the build cache while the activity says so
        this.#set({ state: 'error', error: dockerErrorMessage(err), activity: this.#activity() })
        this.#scheduleRetry()
        return null
      }
    })
    this.#chain = next.then(() => {})
    return next
  }

  /**
   * The outcome of an apply that failed: live only when no Caddy of ours runs (it then serves nothing). When that
   * cannot be told, it may still be serving its old config.
   */
  async #failed(): Promise<ApplyResult> {
    if (this.#closed) return { live: false, error: 'Space station is shutting down' }
    const error = this.#status.error ?? 'Applying the proxy config failed'
    try {
      const info = await this.#app.docker.get().docker.getContainer(this.#app.cfg.caddyContainer).inspect()
      return { live: !(info.State.Running && isOurs(info.Config.Labels, this.#app.instanceId)), error }
    } catch (err) {
      return { live: isNotFound(err), error }
    }
  }

  /** Applies again after a failure, a few times, waiting longer each time. */
  #scheduleRetry(): void {
    if (this.#closed || this.#retryTimer || this.#retries >= RETRY_LIMIT) return
    const delay = Math.min(RETRY_FIRST_MS * 2 ** this.#retries, RETRY_MAX_MS)
    this.#retries++
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined
      void this.#apply()
    }, delay)
    this.#retryTimer.unref()
  }

  #retryDone(): void {
    clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
    this.#retries = 0
  }

  #set(patch: Partial<CaddyStatus>): void {
    this.#status = { ...this.#status, ...patch }
    this.#emit('domains')
  }

  /**
   * 'domains' for a change of state (the Domains page, service links and the proxy card refetch); 'caddy', at most
   * every 1.5 s, for image pull or build output, which only the proxy card shows.
   */
  #emit(kind: 'domains' | 'caddy'): void {
    const now = Date.now()
    if (kind === 'caddy' && now - this.#lastEmit < 1500) return
    this.#lastEmit = now
    this.#app.bus.change({ kind })
  }

  #logLine(line: string): void {
    const log = this.#status.log
    log.push(line)
    if (log.length > LOG_LINES) log.splice(0, log.length - LOG_LINES)
    this.#emit('caddy')
  }

  async #runningContainer(): Promise<Docker.Container | null> {
    if (!this.#app.docker.conn) return null
    const c = this.#app.docker.get().docker.getContainer(this.#app.cfg.caddyContainer)
    const info = await c.inspect().catch(() => null)
    return info?.State.Running && isOurs(info.Config.Labels, this.#app.instanceId) ? c : null
  }

  #scheduleCertCheck(ms: number): void {
    clearTimeout(this.#certTimer)
    if (this.#closed) return
    this.#certTimer = setTimeout(() => {
      this.#certCheck = this.#checkCertificates()
        .catch((err) => this.#app.log.warn({ err }, 'checking the certificates failed'))
        .finally(() => {
          this.#certCheck = null
        })
    }, ms)
    this.#certTimer.unref()
  }

  async #checkCertificates(): Promise<void> {
    await this.refreshCertificates().catch((err) =>
      this.#app.log.warn({ err }, 'reading the certificate status failed'),
    )
    // stop() closes the database next
    if (this.#closed) return
    const tls = listDomains(this.#app).filter((d) => d.cert_mode !== 'http')
    const waiting = tls.some((d) => d.cert_status !== 'issued')
    // a valid certificate whose renewal fails: the fix (a new token) shows sooner than hourly
    const renewing = tls.some((d) => d.cert_error !== null)
    this.#scheduleCertCheck(waiting ? 20_000 : renewing ? 5 * 60_000 : 3_600_000)
  }

  /** Detects the panel's own container (production) and keeps it on the internal network next to Caddy. */
  async #panelUpstream(docker: Docker): Promise<string> {
    const port = this.#app.cfg.port
    if (this.#self === undefined) {
      this.#self = null
      const info = await findSelfContainer(this.#app, docker)
      if (info) this.#self = { id: info.Id, name: info.Name.replace(/^\//, '') }
    }
    if (!this.#self) return `host.docker.internal:${port}`
    const info = await docker.getContainer(this.#self.id).inspect()
    if (!info.NetworkSettings.Networks[INTERNAL_NETWORK])
      await docker.getNetwork(INTERNAL_NETWORK).connect({ Container: this.#self.id })
    return `${this.#self.name}:${port}`
  }

  /**
   * Keeps the panel reachable through the Caddy that runs now: the panel's container on the internal network (a
   * recreated panel container loses it) and that Caddy's address trusted for X-Forwarded-*. #sync does this before
   * anything that can wait or fail (an image pull or build, validate, reload), start() right away. Problems are only
   * logged; concurrent calls share one run.
   */
  #wirePanel(): Promise<void> {
    this.#wiring ??= this.#wire().finally(() => {
      this.#wiring = null
    })
    return this.#wiring
  }

  async #wire(): Promise<void> {
    const app = this.#app
    try {
      if (!app.docker.conn || listDomains(app).length === 0) return
      const { docker } = app.docker.get()
      const applied = this.#applied
      try {
        await ensureNetwork(app, INTERNAL_NETWORK)
        await this.#panelUpstream(docker)
      } catch (err) {
        app.log.warn({ err }, 'connecting Space station to the proxy network failed')
      }
      const info = await docker
        .getContainer(app.cfg.caddyContainer)
        .inspect()
        .catch(() => null)
      // whether loopback may be trusted is unknown until #self is; a sync that finished meanwhile trusted its own
      if (this.#self === undefined || this.#applied !== applied) return
      if (info?.State.Running && isOurs(info.Config.Labels, app.instanceId)) this.#trustProxies(info)
    } catch (err) {
      app.log.warn({ err }, 'trusting the running Caddy failed')
    }
  }

  /** What the config is rendered from; `warnings`: what could not be read for it. */
  #renderInput(panelUpstream: string) {
    const app = this.#app
    const domains = listDomains(app)
    const creds = new Map(
      app.db.all<CredentialRow>('SELECT * FROM dns_credentials').map((c) => [c.id, c] as const),
    )
    const renderDomains: RenderDomain[] = domains.map((d) => {
      const cred = d.cert_mode === 'dns01' && d.credential_id ? creds.get(d.credential_id) : undefined
      return {
        id: d.id,
        name: d.name,
        certMode: d.cert_mode,
        dnsProvider: cred ? dnsProvider(cred.provider).caddyProvider(app.box.open(cred.token)) : null,
      }
    })
    const warnings: string[] = []
    return {
      domains: renderDomains,
      routes: this.#routes(domains, panelUpstream, warnings),
      acmeCa: app.cfg.acmeCa,
      publicHttpsPort: app.cfg.caddyHttpsPort,
      warnings,
    }
  }

  /**
   * Every hostname Caddy routes: the panel's own first (it wins a clash), then the LAN hosts, then those of the
   * running deployments. Clashes are refused where routes are made; this order only decides one that slipped through.
   * A service whose running deployment cannot be read gets the routes of its applied settings and a line in
   * `warnings`, so that it does not keep every other service's routes from going live.
   */
  #routes(domains: DomainRow[], panelUpstream: string, warnings: string[] = []): RenderRoute[] {
    const app = this.#app
    const names = new Map(domains.map((d) => [d.id, d.name]))
    const routes: RenderRoute[] = []
    const panelRoute = app.settings.get('panelRoute')
    const panelDomain = panelRoute ? names.get(panelRoute.domainId) : undefined
    if (panelRoute && panelDomain)
      routes.push({
        hostname: hostnameFor(panelRoute.subdomain, panelDomain),
        domainId: panelRoute.domainId,
        upstream: panelUpstream,
      })
    for (const r of listExternalRoutes(app, names))
      if (r.hostname)
        routes.push({
          hostname: r.hostname,
          domainId: r.domainId,
          upstream: r.target,
          upstreamTls: r.upstreamTls,
        })
    // what is running: the active deployment's snapshot, not a newer spec whose deploy failed
    for (const svc of listAllServices(app)) {
      let live: { containerName: string; spec: ServiceSpec } | null
      try {
        live = liveDeployment(app, svc)
      } catch (err) {
        if (!(err instanceof UnreadableDeploymentError)) throw err
        live = svc.spec ? { containerName: err.containerName, spec: svc.spec } : null
        warnings.push(
          `The current deployment of ${err.label} cannot be read, so the proxy serves the HTTP addresses of its settings instead.`,
        )
      }
      if (!live) continue
      const { containerName, spec } = live
      for (const r of spec.routes) {
        const domain = names.get(r.domainId)
        if (!domain) continue
        routes.push({
          hostname: hostnameFor(r.subdomain, domain),
          domainId: r.domainId,
          upstream:
            spec.networking.mode === 'host'
              ? `host.docker.internal:${r.containerPort}`
              : `${containerName}:${r.containerPort}`,
          bufferRequests: r.bufferRequests,
          http3: r.http3,
        })
      }
    }
    return routes
  }

  /**
   * The image Caddy runs, and whether it is here yet. The one with the DNS modules from the moment anything needs it
   * (a DNS-01 domain, a DNS key, or a Caddy created from an older build of it), and for good once it is built: adding
   * or removing a domain or a key then never changes the image, which would recreate Caddy. The stock image serves
   * installs that never needed DNS-01; one that starts needing it keeps its Caddy running while the build runs, and
   * switches once.
   */
  async #image(
    current: Docker.ContainerInspectInfo | null,
    domains: DomainRow[],
  ): Promise<{ image: string; ready: boolean }> {
    const app = this.#app
    if (await imageExists(app, DNS_IMAGE)) return { image: DNS_IMAGE, ready: true }
    const needsDns =
      !!current?.Config.Image.startsWith(`${DNS_REPO}:`) ||
      domains.some((d) => d.cert_mode === 'dns01') ||
      app.db.get('SELECT 1 AS one FROM dns_credentials LIMIT 1') !== undefined
    if (needsDns) return { image: DNS_IMAGE, ready: false }
    return { image: STOCK_IMAGE, ready: await imageExists(app, STOCK_IMAGE) }
  }

  /** What the pull or build that runs now does, for the status; null when none runs. */
  #activity(): string | null {
    return this.#preparing ? preparing(this.#preparing.image) : null
  }

  /** Pull or build in the background so deploys never wait minutes for it; the result triggers another apply. */
  #prepare(image: string): void {
    if (this.#preparing || this.#closed) return
    const abort = new AbortController()
    this.#preparing = { image, abort }
    this.#status.log = []
    this.#set({
      state: 'preparing',
      activity: preparing(image),
      error: null,
      logKind: image === DNS_IMAGE ? 'build' : 'pull',
    })
    prepareImage(this.#app, image, (l) => this.#logLine(l), abort.signal)
      .then(() => {
        this.#preparing = null
        this.#set({ activity: null })
        void this.apply()
      })
      .catch((err: unknown) => {
        this.#preparing = null
        if (this.#closed) return
        this.#app.log.error({ err }, 'preparing the Caddy image failed')
        this.#set({ state: 'error', activity: null, error: dockerErrorMessage(err) })
        this.#scheduleRetry()
      })
  }

  /** One apply. `force`: a running Caddy reloads the config even when it has it already (see apply()). */
  async #sync(force = false): Promise<ApplyResult> {
    const app = this.#app
    if (!app.docker.conn) return { live: false, error: app.docker.error ?? 'Docker is not connected' }
    const { docker } = app.docker.get()
    const name = app.cfg.caddyContainer
    const container = docker.getContainer(name)
    let info: Docker.ContainerInspectInfo | null = await container.inspect().catch((err: unknown) => {
      if (isNotFound(err)) return null
      throw err
    })
    if (info && !isOurs(info.Config.Labels, app.instanceId))
      throw new Error(
        `A container named ${name} exists and was not created by this Space station. Rename or remove it.`,
      )

    const domains = listDomains(app)
    if (domains.length === 0) {
      if (info?.State.Running) await container.stop({ t: 10 }).catch(() => {})
      app.trustedProxies.clear()
      this.#applied = null
      // a DNS key alone starts the build, so the image is usually there by the time a domain uses DNS-01
      const { image, ready } = await this.#image(info, domains)
      if (image === DNS_IMAGE && !ready) this.#prepare(image)
      this.#set({
        state: this.#preparing ? 'preparing' : info ? 'stopped' : 'off',
        activity: this.#activity(),
        error: null,
        warnings: [],
        routes: 0,
        image: this.#preparing?.image ?? (ready ? image : (info?.Config.Image ?? null)),
      })
      // a build that failed is tried again later, waiting longer each time
      if (!this.#preparing) this.#retryDone()
      return { live: true }
    }

    // before anything below can wait or fail, so the panel's own hostname works through the Caddy running now
    await this.#wirePanel()

    const { image, ready } = await this.#image(info, domains)
    if (!ready) {
      this.#prepare(image)
      // a stopped Caddy serves nothing; it is started on the new image once that is ready
      if (!info?.State.Running) {
        if (this.#preparing) this.#set({ state: 'preparing', activity: this.#activity(), error: null })
        return { live: true }
      }
      return this.#syncInterim(docker, container, info, { force })
    }

    await ensureNetwork(app, EDGE_NETWORK)
    await ensureNetwork(app, INTERNAL_NETWORK)
    const panelUpstream = await this.#panelUpstream(docker)
    const input = this.#renderInput(panelUpstream)
    const { config, warnings } = renderCaddyConfig(input)
    const json = `${JSON.stringify(config, null, 2)}\n`
    const hash = sha(json)

    const hostIp = app.settings.get('serverLanIp')
    warnings.push(...input.warnings)
    if (!hostIp) warnings.push(NO_LAN_IP_WARNING)
    const fingerprint = sha(
      JSON.stringify({
        v: 1,
        image,
        hostIp,
        http: app.cfg.caddyHttpPort,
        https: app.cfg.caddyHttpsPort,
        networks: [EDGE_NETWORK, INTERNAL_NETWORK],
      }),
    ).slice(0, 16)
    const kept = this.#kept
    this.#kept = null
    if (info && info.Config.Labels?.[FINGERPRINT_LABEL] !== fingerprint) {
      // the same new Caddy failed before, and the old one serves on: only its routes, not another stop for nothing
      if (kept?.fingerprint === fingerprint && kept.containerId === info.Id && info.State.Running) {
        this.#kept = kept
        return this.#syncInterim(docker, container, info, { kept: kept.error })
      }
      const oldId = info.Id
      try {
        info = await this.#recreate(docker, info, image, hostIp, fingerprint, json)
      } catch (err) {
        if (!(err instanceof PreviousKept)) throw err
        // routine applies (deploys, retries, domain changes) only reload it from now on
        this.#kept = { fingerprint, containerId: oldId, error: err.message }
        return this.#syncInterim(docker, container, await container.inspect(), { kept: err.message })
      }
    } else if (!info) {
      await this.#ensureVolumes(docker)
      await docker.createContainer(this.#createOptions(image, hostIp, fingerprint))
      info = await this.#startFresh(docker, container, json)
    } else if (!info.State.Running || (force && info.State.Restarting)) {
      // Retry on one that crashes in a loop: only once it is stopped does Docker start it with the current config
      if (info.State.Restarting) await container.stop({ t: 1 }).catch(() => {})
      info = await this.#startFresh(docker, container, json)
    } else if (info.State.Restarting) {
      // Docker calls a container that crashes in a loop running, also while it waits to start it again. A routine
      // apply leaves it to Docker, whose next start may go well (after a lack of memory, say).
      throw new Error(RESTARTING)
    } else if (force || this.#applied?.hash !== hash || this.#applied.containerId !== info.Id) {
      await this.#reload(docker, container, json, force)
    }

    this.#applied = { hash, containerId: info.Id }
    this.#trustProxies(info)
    this.#set({
      state: 'running',
      // the DNS image may still be built (its key was removed meanwhile); Caddy switches to it once it is there
      activity: this.#activity(),
      image,
      appliedAt: Date.now(),
      error: null,
      warnings,
      routes: new Set(input.routes.map((r) => r.hostname)).size,
    })
    this.#scheduleCertCheck(5_000)
    this.#retryDone()
    return { live: true }
  }

  /**
   * While the image Caddy needs is pulled or built, the Caddy that runs keeps up with the routes (deploys switch
   * their upstreams through it), with a config its own image can load: one without the DNS provider modules gets no
   * DNS-01 policies, so those domains have no certificate until the new image is ready. The image or address
   * changes wait for that: #prepare applies again when it is done, which recreates Caddy.
   * The same while a new Caddy could not be started (`kept`: why): the old one serves on its old address and ports,
   * and the status keeps the error until a change or Retry starts the new one (see #kept). `force`: as in #sync.
   */
  async #syncInterim(
    docker: Docker,
    container: Docker.Container,
    info: Docker.ContainerInspectInfo,
    { kept = null, force = false }: { kept?: string | null; force?: boolean },
  ): Promise<ApplyResult> {
    const running = info.Config.Image
    const input = this.#renderInput(await this.#panelUpstream(docker))
    const waiting = running.startsWith(`${DNS_REPO}:`)
      ? []
      : input.domains.filter((d) => d.certMode === 'dns01' && d.dnsProvider)
    const rendered = renderCaddyConfig({
      ...input,
      domains: input.domains.map((d) => (waiting.includes(d) ? { ...d, dnsProvider: null } : d)),
    })
    const names = waiting.map((d) => d.name)
    const warnings = rendered.warnings.filter(
      (w) => !names.some((n) => w.startsWith(`${n} has no DNS API key`)),
    )
    warnings.push(...input.warnings)
    if (!this.#app.settings.get('serverLanIp')) warnings.push(NO_LAN_IP_WARNING)
    if (names.length)
      warnings.push(
        kept
          ? `${names.join(', ')}: no certificate until the new Caddy, with the DNS modules, starts`
          : `${names.join(', ')}: no certificate until the Caddy image with the DNS modules is ready`,
      )
    const json = `${JSON.stringify(rendered.config, null, 2)}\n`
    const hash = sha(json)
    if (force || this.#applied?.hash !== hash || this.#applied.containerId !== info.Id)
      await this.#reload(docker, container, json, force)
    this.#applied = { hash, containerId: info.Id }
    this.#trustProxies(info)
    // the state is what preparing the image says: back to that after a failed apply, not over a failed pull or build
    const state = kept
      ? { state: 'error' as const, activity: this.#activity(), error: kept }
      : this.#preparing
        ? { state: 'preparing' as const, activity: this.#activity(), error: null }
        : {}
    this.#set({
      ...state,
      image: running,
      appliedAt: Date.now(),
      warnings,
      routes: new Set(input.routes.map((r) => r.hostname)).size,
    })
    if (kept) {
      this.#scheduleCertCheck(5_000)
      // nothing to try again automatically: that would only stop it again (see #kept)
      this.#retryDone()
    }
    return { live: true }
  }

  /**
   * What went wrong in Caddy's output. The DNS keys are masked before the text is cut to its useful part: the error
   * goes into the status and Space station's log, and a DNS module may quote the token it does not like.
   */
  #errorText(output: string): string {
    return caddyErrorText(dnsTokenRedactor(this.#app)(output))
  }

  /**
   * Checks a config with the running Caddy, then has it reload it (without dropping its listeners). Caddy skips a
   * config it already runs, unless `force`.
   */
  async #reload(docker: Docker, container: Docker.Container, json: string, force: boolean): Promise<void> {
    await putFile(container, CONFIG_DIR, NEXT_FILE, json, 0o600)
    const next = `${CONFIG_DIR}/${NEXT_FILE}`
    const check = await execCollect(docker, container, ['caddy', 'validate', '--config', next], {
      timeoutMs: 60_000,
    })
    if (check.code !== 0)
      throw new Error(
        `The new proxy config is invalid: ${this.#errorText(`${check.stderr}\n${check.stdout}`)}`,
      )
    const reload = await execCollect(
      docker,
      container,
      ['caddy', 'reload', '--config', next, ...(force ? ['--force'] : [])],
      { timeoutMs: 60_000 },
    )
    if (reload.code !== 0)
      throw new Error(
        `Caddy did not take the new config: ${this.#errorText(`${reload.stderr}\n${reload.stdout}`)}`,
      )
    // the file Caddy starts from after a restart or reboot
    await execCollect(docker, container, ['mv', '-f', next, `${CONFIG_DIR}/${CONFIG_FILE}`])
  }

  async #ensureVolumes(docker: Docker): Promise<void> {
    const app = this.#app
    for (const vol of [CADDY_DATA_VOLUME, CADDY_CONFIG_VOLUME]) {
      const existing = await docker
        .getVolume(vol)
        .inspect()
        .catch(() => null)
      if (existing && !isOurs(existing.Labels, app.instanceId))
        throw new Error(`A Docker volume named ${vol} exists and was not created by this Space station.`)
      if (!existing)
        await docker.createVolume({
          Name: vol,
          Labels: { ...baseLabels(app.instanceId, 'caddy'), [LABEL.volume]: vol },
        })
    }
  }

  /** Starts a new or stopped Caddy with the config. Throws with Caddy's own error when it does not stay up. */
  async #startFresh(
    docker: Docker,
    container: Docker.Container,
    json: string,
  ): Promise<Docker.ContainerInspectInfo> {
    this.#set({ state: 'starting', activity: 'Starting Caddy' })
    await putFile(container, CONFIG_DIR, CONFIG_FILE, json, 0o600)
    // e.g. an address the host does not have: "failed to bind host port …: cannot assign requested address"
    await container.start().catch((err: unknown) => {
      throw new Error(`Caddy could not start: ${dockerErrorMessage(err)}`)
    })
    await sleep(1500)
    const after = await container.inspect()
    if (!after.State.Running || after.State.Restarting) {
      const logs = await tailContainerLogs(docker, after.Id, 40).catch(() => [])
      await container.stop({ t: 1 }).catch(() => {})
      throw new Error(`Caddy did not start: ${this.#errorText(logs.map((l) => l.m).join('\n'))}`)
    }
    return after
  }

  /**
   * Replaces Caddy when its image, address or ports change, without losing the working proxy. The config is first
   * checked with the new image. The old container is then only stopped and set aside under another name; if the
   * new one cannot be created or does not stay up, it is removed and the old one comes back with its own config
   * (PreviousKept when it runs again: #sync then gives it the current routes, see #kept).
   */
  async #recreate(
    docker: Docker,
    old: Docker.ContainerInspectInfo,
    image: string,
    hostIp: string,
    fingerprint: string,
    json: string,
  ): Promise<Docker.ContainerInspectInfo> {
    const name = this.#app.cfg.caddyContainer
    const aside = `${name}${ASIDE_SUFFIX}`
    this.#set({ state: 'starting', activity: 'Checking the config with the new Caddy' })
    await this.#validateWith(docker, image, json)
    this.#set({ state: 'starting', activity: 'Recreating Caddy (image or ports changed)' })
    const prev = docker.getContainer(old.Id)
    // the new container overwrites the shared config file; the old one must come back with what it ran
    const prevJson = old.State.Running
      ? await execCollect(docker, prev, ['cat', `${CONFIG_DIR}/${CONFIG_FILE}`])
          .then((r) => (r.code === 0 ? r.stdout : null))
          .catch(() => null)
      : null
    await this.#removeIfOurs(docker, aside)
    this.#applied = null
    try {
      if (old.State.Running) await prev.stop({ t: 2 })
      await prev.rename({ name: aside })
      await this.#ensureVolumes(docker)
      await docker.createContainer(this.#createOptions(image, hostIp, fingerprint))
      const info = await this.#startFresh(docker, docker.getContainer(name), json)
      await prev
        .remove({ force: true })
        .catch((err: unknown) => this.#app.log.warn({ err }, 'removing the previous Caddy container failed'))
      return info
    } catch (err) {
      const reason = dockerErrorMessage(err)
      const back = await this.#putBack(docker, old, prevJson)
      if (back && old.State.Running)
        throw new PreviousKept(
          `${reason}\nThe previous proxy was kept and is running again. It serves on its previous address and ports, with the current routes. Fix the cause, then press Retry.`,
        )
      throw new Error(
        back
          ? `${reason}\nThe previous proxy was kept.`
          : `${reason}\nThe previous proxy could not be put back either (see Space station's log).`,
      )
    }
  }

  /** Undoes a failed #recreate: removes the new container and gives the old one back its name and config. */
  async #putBack(
    docker: Docker,
    old: Docker.ContainerInspectInfo,
    prevJson: string | null,
  ): Promise<boolean> {
    const app = this.#app
    const name = app.cfg.caddyContainer
    const prev = docker.getContainer(old.Id)
    try {
      const holder = await docker
        .getContainer(name)
        .inspect()
        .catch(() => null)
      if (holder && holder.Id !== old.Id) {
        if (!isOurs(holder.Config.Labels, app.instanceId)) return false
        await docker.getContainer(holder.Id).remove({ force: true })
      }
      if (holder?.Id !== old.Id) await prev.rename({ name })
      if (!old.State.Running) return true
      if (!(await prev.inspect()).State.Running) {
        if (prevJson) await putFile(prev, CONFIG_DIR, CONFIG_FILE, prevJson, 0o600)
        await prev.start()
        await sleep(1500)
      }
      const back = await prev.inspect()
      if (!back.State.Running || back.State.Restarting) return false
      // its address on the internal network may have changed
      this.#trustProxies(back)
      return true
    } catch (err) {
      app.log.error({ err }, 'putting the previous Caddy container back failed')
      return false
    }
  }

  async #removeIfOurs(docker: Docker, name: string): Promise<void> {
    const info = await docker
      .getContainer(name)
      .inspect()
      .catch(() => null)
    if (!info) return
    if (!isOurs(info.Config.Labels, this.#app.instanceId))
      throw new Error(
        `A container named ${name} exists and was not created by this Space station. Rename or remove it.`,
      )
    await docker.getContainer(info.Id).remove({ force: true })
  }

  /** Runs `caddy validate` on a config with the given image in a throwaway container, before anything changes. */
  async #validateWith(docker: Docker, image: string, json: string): Promise<void> {
    const file = `/tmp/${CONFIG_FILE}`
    const probe = await docker.createContainer({
      Image: image,
      Cmd: ['caddy', 'validate', '--config', file],
      Labels: baseLabels(this.#app.instanceId, 'probe'),
      HostConfig: {
        NetworkMode: 'none',
        // the image declares volumes at both; tmpfs, so no anonymous volumes stay behind
        Tmpfs: { '/data': '', [CONFIG_DIR]: '' },
      },
    })
    let timer: NodeJS.Timeout | undefined
    try {
      await putFile(probe, '/tmp', CONFIG_FILE, json, 0o600)
      await probe.start()
      const done = await Promise.race([
        probe.wait() as Promise<{ StatusCode: number }>,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 60_000)
        }),
      ])
      if (!done) throw new Error('Checking the new proxy config timed out')
      if (done.StatusCode !== 0) {
        const logs = await tailContainerLogs(docker, probe.id, 40).catch(() => [])
        throw new Error(
          `The new proxy config is invalid: ${this.#errorText(logs.map((l) => l.m).join('\n'))}`,
        )
      }
    } finally {
      clearTimeout(timer)
      await probe.remove({ force: true, v: true }).catch(() => {})
    }
  }

  /** X-Forwarded-* is trusted only from Caddy's address on the internal network (or loopback in development). */
  #trustProxies(info: Docker.ContainerInspectInfo): void {
    const proxies = this.#app.trustedProxies
    proxies.clear()
    const net = info.NetworkSettings.Networks[INTERNAL_NETWORK]
    if (net?.IPAddress) {
      proxies.add(net.IPAddress)
      proxies.add(`::ffff:${net.IPAddress}`)
    }
    if (net?.GlobalIPv6Address) proxies.add(net.GlobalIPv6Address)
    // on the host (development), Docker Desktop hands container connections over from 127.0.0.1
    if (!this.#self) for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) proxies.add(ip)
  }

  #createOptions(image: string, hostIp: string, fingerprint: string): Docker.ContainerCreateOptions {
    const app = this.#app
    const bind = (port: number) => [{ HostIp: hostIp, HostPort: String(port) }]
    return {
      name: app.cfg.caddyContainer,
      Image: image,
      Cmd: ['caddy', 'run', '--config', `${CONFIG_DIR}/${CONFIG_FILE}`],
      Labels: { ...baseLabels(app.instanceId, 'caddy'), [FINGERPRINT_LABEL]: fingerprint },
      ExposedPorts: { '80/tcp': {}, '443/tcp': {}, '443/udp': {} },
      HostConfig: {
        PortBindings: {
          '80/tcp': bind(app.cfg.caddyHttpPort),
          '443/tcp': bind(app.cfg.caddyHttpsPort),
          '443/udp': bind(app.cfg.caddyHttpsPort),
        },
        RestartPolicy: { Name: 'unless-stopped' },
        Mounts: [
          { Type: 'volume', Source: CADDY_DATA_VOLUME, Target: '/data' },
          { Type: 'volume', Source: CADDY_CONFIG_VOLUME, Target: CONFIG_DIR },
        ],
        // host-network services and the panel in development are reached through the host
        ExtraHosts: ['host.docker.internal:host-gateway'],
        LogConfig: { Type: 'local', Config: { 'max-size': '10m', 'max-file': '3' } },
        NetworkMode: EDGE_NETWORK,
      },
      NetworkingConfig: { EndpointsConfig: { [EDGE_NETWORK]: {}, [INTERNAL_NETWORK]: {} } },
    }
  }
}
