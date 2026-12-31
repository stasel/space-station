import { stripVTControlCharacters } from 'node:util'
import { describeHealthcheck, type ServiceSpec } from '@space-station/shared'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { dockerErrorMessage, isConflict, isNotFound } from '#/docker/client.ts'
import { execCollect } from '#/docker/exec.ts'
import { baseLabels, LABEL } from '#/docker/labels.ts'
import { redactUrls } from '#/security/redact.ts'
import { ensureImage } from './images.ts'
import { sleep } from './locks.ts'
import type { LogSink } from './logger.ts'

export interface GateResult {
  ok: boolean
  reason?: string
}

/** Raw HTTP/1.0 GET through busybox nc: works against any image (distroless included) because it runs in a helper. */
const HTTP_PROBE = `printf 'GET %s HTTP/1.0\\r\\nHost: %s\\r\\nUser-Agent: space-station-healthcheck\\r\\nConnection: close\\r\\n\\r\\n' "$P_PATH" "$P_HOST" | nc -w 5 127.0.0.1 "$P_PORT" 2>/dev/null | head -n 1`

/**
 * A throwaway busybox container that shares the target's network namespace, so 127.0.0.1:<port> is the app.
 * Recreated when the target restarts (a restart gives it a new namespace) and when it is gone. It sleeps a little
 * longer than the gate can last, so it outlives the gate but not a panel that crashed before removing it.
 */
export class HttpProber {
  readonly #app: App
  readonly #docker: Docker
  readonly #targetId: string
  readonly #lifetimeSeconds: number
  #helper: Docker.Container | null = null
  #targetStartedAt = ''

  constructor(app: App, docker: Docker, targetId: string, lifetimeSeconds: number) {
    this.#app = app
    this.#docker = docker
    this.#targetId = targetId
    this.#lifetimeSeconds = lifetimeSeconds
  }

  async probe(port: number, path: string, host: string, targetStartedAt: string): Promise<number | null> {
    if (this.#helper && this.#targetStartedAt !== targetStartedAt) await this.dispose()
    if (!this.#helper) {
      await ensureImage(this.#docker, PROBE_IMAGE)
      const helper = await this.#docker.createContainer({
        Image: PROBE_IMAGE,
        Cmd: ['sleep', String(Math.ceil(this.#lifetimeSeconds))],
        Labels: { ...baseLabels(this.#app.instanceId, 'probe'), [LABEL.serviceId]: this.#targetId },
        StopTimeout: 1,
        HostConfig: {
          NetworkMode: `container:${this.#targetId}`,
          AutoRemove: true,
          LogConfig: { Type: 'none', Config: {} },
        },
      })
      await helper.start()
      this.#helper = helper
      this.#targetStartedAt = targetStartedAt
    }
    const r = await execCollect(this.#docker, this.#helper, ['sh', '-c', HTTP_PROBE], {
      env: [`P_PATH=${path}`, `P_HOST=${host}`, `P_PORT=${port}`],
      timeoutMs: 10_000,
    }).catch(async (err) => {
      // the helper exited or was removed (404) or is not running (409): the next probe makes a new one
      if (isNotFound(err) || isConflict(err)) await this.dispose()
      throw err
    })
    const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(r.stdout.trim())
    return m ? Number(m[1]) : null
  }

  async dispose(): Promise<void> {
    const h = this.#helper
    this.#helper = null
    if (h) await h.remove({ force: true }).catch(() => {})
  }
}

/** How much of what a check printed the reason quotes. */
const QUOTED_CHARS = 200

/**
 * The first line of what a failed check printed. A cut can leave a part of a secret that nothing recognises, so it is
 * masked before. A message hides the password of any address too (redactUrls), but only later, and it would not find it
 * in half an address: so a line that is cut has those hidden here.
 */
function firstLine(output: string, redact: (text: string) => string): string {
  const line =
    redact(stripVTControlCharacters(output))
      .trim()
      .split(/\r?\n|\r/)[0] ?? ''
  return line.length > QUOTED_CHARS ? redactUrls(line).slice(0, QUOTED_CHARS) : line
}

/** State.Health of a container inspect: Docker keeps the last few check results in Log. */
interface DockerHealth {
  Status?: string
  Log?: { ExitCode?: number; Output?: string }[]
}

export interface GateInput {
  app: App
  docker: Docker
  containerId: string
  spec: ServiceSpec
  /** Host header for HTTP probes (the hostname of the first HTTP address, else localhost). */
  probeHost: string
  imageHasHealthcheck: boolean
  /**
   * Whether the container's last restart followed an OOM kill, as the state tracker saw it: Docker drops the mark, and
   * the exit code, when it starts the next run.
   */
  lastRestartOom?: () => boolean
  /** Masks what the check printed (deploymentMask). */
  redact: (text: string) => string
  log: LogSink
  signal: AbortSignal
}

/**
 * Waits until the new container is healthy (by the service's health check), then watches it for crashes.
 * Fails fast on OOM kills and on exits the restart policy will not recover from.
 */
export async function healthGate(g: GateInput): Promise<GateResult> {
  const { spec, log, signal } = g
  const container = g.docker.getContainer(g.containerId)
  let hc = spec.deploy.healthcheck
  if (hc.type === 'image' && !g.imageHasHealthcheck) {
    log.sys('The image has no HEALTHCHECK; waiting for 10s of uptime instead')
    hc = { type: 'uptime', seconds: 10 }
  }
  const timeoutMs = spec.deploy.healthTimeoutSeconds * 1000
  const deadline = Date.now() + timeoutMs
  log.sys(`Health check: ${describeHealthcheck(hc)} (timeout ${spec.deploy.healthTimeoutSeconds}s)`)
  if (hc.type === 'http') {
    // the probe runs in a busybox helper: without its image no probe can answer, so say so now, not at the timeout
    try {
      await ensureImage(g.docker, PROBE_IMAGE, (l) => log.out(l))
    } catch (err) {
      return {
        ok: false,
        reason: `Cannot get the health-check helper image ${PROBE_IMAGE}: ${dockerErrorMessage(err)}`,
      }
    }
  }
  // the helper outlives the gate; the finally below removes it
  const prober =
    hc.type === 'http'
      ? new HttpProber(g.app, g.docker, g.containerId, spec.deploy.healthTimeoutSeconds + 60)
      : null
  let lastNote = ''
  const note = (s: string) => {
    if (s !== lastNote) log.sys(s)
    lastNote = s
  }

  try {
    let healthy = false
    /** The first line of what the last failed Docker health check printed, while it is the latest note's subject. */
    let checkOutput = ''
    while (!healthy) {
      if (signal.aborted) return { ok: false, reason: 'Cancelled' }
      checkOutput = ''
      const info = await container.inspect()
      const st = info.State
      if (st.OOMKilled) return { ok: false, reason: 'The container ran out of memory (OOM killed)' }
      // In the restart policy's backoff Docker reports Running *and* Restarting, with the last run's StartedAt and a
      // stale health status: Docker has already decided to restart it, so wait, and count nothing of it as uptime.
      if (st.Restarting) note(`The container exited with code ${st.ExitCode}; Docker is restarting it`)
      else if (!st.Running) {
        const policy = spec.deploy.restartPolicy
        const max = spec.deploy.maxRetries
        // on-failure restarts only while RestartCount (0 for a new container) is below the retry limit (0: none)
        const retriesLeft = max === 0 || info.RestartCount < max
        const willRestart =
          policy === 'always' ||
          policy === 'unless-stopped' ||
          (policy === 'on-failure' && st.ExitCode !== 0 && retriesLeft)
        if (!willRestart || st.Status === 'dead') {
          const gaveUp = policy === 'on-failure' && st.ExitCode !== 0 && !retriesLeft
          return {
            ok: false,
            reason: `The container exited with code ${st.ExitCode}${st.Error ? `: ${st.Error}` : ''}${
              gaveUp
                ? ` (Docker stopped restarting it after ${info.RestartCount} restart${info.RestartCount === 1 ? '' : 's'})`
                : ''
            }`,
          }
        }
        note(`The container exited with code ${st.ExitCode}; waiting for Docker to restart it`)
      } else {
        switch (hc.type) {
          case 'uptime': {
            // "running N seconds without restarts": outside the backoff StartedAt is this run's start, and every
            // restart (RestartCount going up) gives a new one
            const up = Date.now() - Date.parse(st.StartedAt)
            if (up >= hc.seconds * 1000) healthy = true
            break
          }
          case 'image':
          case 'command': {
            const health = (st as { Health?: DockerHealth }).Health
            const status = health?.Status ?? 'none'
            if (status === 'healthy') healthy = true
            else {
              // in its start period (a command check's lasts as long as this gate) Docker says 'starting' however
              // often the check fails: say that it does, and (only in the reason: it may vary) what it printed
              const last = health?.Log?.at(-1)
              const failing = last?.ExitCode !== undefined && last.ExitCode !== 0
              note(
                `Docker health status: ${status}${failing ? `; the last check exited with code ${last.ExitCode}` : ''}`,
              )
              if (failing) checkOutput = firstLine(last.Output ?? '', g.redact)
            }
            break
          }
          case 'http': {
            // a failed probe (the helper could not be made or run) is tried again, and shown: it is not the app
            let failed = ''
            const code = await prober
              ?.probe(hc.port, hc.path, g.probeHost, st.StartedAt)
              .catch((err: unknown) => {
                failed = dockerErrorMessage(err)
                return null
              })
            if (code !== null && code !== undefined && code >= 200 && code < 400) healthy = true
            else
              note(
                failed
                  ? `The health probe failed: ${failed}`
                  : code
                    ? // without its query, which can hold a key: this goes to a phone
                      `GET :${hc.port}${hc.path.split('?')[0]} answered ${code}`
                    : `Waiting for :${hc.port} to answer`,
              )
            break
          }
        }
      }
      if (healthy) break
      if (Date.now() > deadline)
        return {
          ok: false,
          reason: `Not healthy after ${spec.deploy.healthTimeoutSeconds}s${lastNote ? ` (${lastNote}${checkOutput ? `: ${checkOutput}` : ''})` : ''}`,
        }
      await sleep(hc.type === 'http' ? 2000 : 1000, signal)
    }
    log.sys('Health check passed')
  } finally {
    await prober?.dispose()
  }

  const watch = spec.deploy.watchSeconds
  if (watch <= 0) return { ok: true }
  log.sys(`Watching for crashes for ${watch}s`)
  const start = await container.inspect()
  const restarts = start.RestartCount
  const until = Date.now() + watch * 1000
  while (Date.now() < until) {
    if (signal.aborted) return { ok: false, reason: 'Cancelled' }
    await sleep(1000, signal)
    const info = await container.inspect()
    if (info.State.OOMKilled) return { ok: false, reason: 'The container ran out of memory (OOM killed)' }
    if (!info.State.Running || info.State.Restarting)
      return {
        ok: false,
        reason: `The container crashed during the watch period (exit code ${info.State.ExitCode})`,
      }
    // Docker runs it again already (after 100 ms when it had run for 10 s): the exit code it reports now is the new
    // run's, always 0
    if (info.RestartCount > restarts)
      return {
        ok: false,
        reason: g.lastRestartOom?.()
          ? 'The container ran out of memory (OOM killed)'
          : 'The container crashed during the watch period and Docker restarted it: see its output',
      }
  }
  log.sys('No crashes')
  return { ok: true }
}
