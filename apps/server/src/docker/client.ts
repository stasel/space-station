import { existsSync } from 'node:fs'
import Docker from 'dockerode'
import { run } from '#/security/spawn.ts'

/** The API version the panel speaks. 1.52 dropped the top-level NetworkSettings fields; code reads Networks only. */
export const API_PIN = '1.52'
/** Multiple networks at container create time and BindOptions.CreateMountpoint need 1.44 (Engine 25). */
export const API_MIN = '1.44'

export function compareApiVersions(a: string, b: string): number {
  const [aMaj = 0, aMin = 0] = a.split('.').map(Number)
  const [bMaj = 0, bMin = 0] = b.split('.').map(Number)
  return aMaj - bMaj || aMin - bMin
}

export interface DockerEndpoint {
  options: Docker.DockerOptions
  describe: string
}

/**
 * docker-modem fills every option left out from the process's own DOCKER_HOST (and DOCKER_CERT_PATH), and a host
 * wins over a socket path: with DOCKER_HOST=tcp://… or ssh://… a bare `{ socketPath }` would talk to that daemon
 * instead. So a socket endpoint sets the network and TLS options explicitly, to nothing.
 */
const socketOptions = (socketPath: string): Docker.DockerOptions => ({
  socketPath,
  host: undefined,
  port: undefined,
  protocol: 'http',
  username: undefined,
  ca: undefined,
  cert: undefined,
  key: undefined,
})

/**
 * dockerode ignores docker contexts, so resolve the endpoint like the CLI does:
 * an explicit DOCKER_HOST, then the current docker context, then the usual socket paths.
 */
export async function resolveEndpoint(dockerHost: string | undefined): Promise<DockerEndpoint> {
  const fromUrl = (url: string): DockerEndpoint | null => {
    if (url.startsWith('unix://')) return { options: socketOptions(url.slice(7)), describe: url }
    if (url.startsWith('tcp://')) {
      const u = new URL(url.replace(/^tcp:/, 'http:'))
      return { options: { host: u.hostname, port: Number(u.port || 2375), protocol: 'http' }, describe: url }
    }
    return null
  }
  if (dockerHost) {
    const ep = fromUrl(dockerHost)
    if (!ep) throw new Error(`Unsupported DOCKER_HOST ${dockerHost} (use unix:// or tcp://)`)
    return ep
  }
  try {
    const r = await run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
      capture: true,
      timeoutMs: 5000,
    })
    const ep = r.code === 0 ? fromUrl(r.stdout.trim()) : null
    if (ep) return ep
  } catch {
    // no docker CLI: fall through to the default socket paths
  }
  for (const p of ['/var/run/docker.sock', `${process.env.HOME}/.docker/run/docker.sock`])
    if (existsSync(p)) return { options: socketOptions(p), describe: `unix://${p}` }
  throw new Error('No Docker socket found. Set DOCKER_HOST or mount /var/run/docker.sock')
}

export interface DockerConnection {
  docker: Docker
  endpoint: string
  apiVersion: string
  daemon: {
    version: string
    apiVersion: string
    minApiVersion: string
    os: string
    arch: string
    kernel: string
  }
}

/**
 * How long the one-shot Docker calls may take that something waits on for the whole server: the panel's start (the
 * version, and the container states' list and inspects), and the checks that repeat and wait for the last one (the
 * metrics, the drift check). A daemon that takes the connection but never answers, or an inspect that waits for a
 * container whose start hangs (Docker holds the container's lock meanwhile), must not keep the panel from listening,
 * nor end the metrics of every service.
 * Streams (events, logs, archives) have no deadline: a modem-wide timeout would cut them.
 */
export const CALL_TIMEOUT_MS = 15_000

/** A Docker call that ran past its deadline (an `abortSignal` from AbortSignal.timeout). */
export function isTimeout(err: unknown): boolean {
  const e = err as { name?: string; cause?: { name?: string } } | null
  return e?.name === 'TimeoutError' || (e?.name === 'AbortError' && e.cause?.name === 'TimeoutError')
}

/** What an error says of a call that ran past CALL_TIMEOUT_MS. */
export const noAnswerInTime = `Docker did not answer within ${CALL_TIMEOUT_MS / 1000} s`

export async function connectDocker(dockerHost: string | undefined): Promise<DockerConnection> {
  const ep = await resolveEndpoint(dockerHost)
  const probe = new Docker(ep.options)
  // @types/dockerode leaves out version()'s options; dockerode passes the abortSignal on like everywhere else
  const version = probe.version.bind(probe) as (o: {
    abortSignal: AbortSignal
  }) => Promise<Docker.DockerVersion>
  const v = await version({ abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) }).catch((err: unknown) => {
    if (isTimeout(err)) throw new Error(noAnswerInTime, { cause: err })
    throw err
  })
  if (compareApiVersions(v.ApiVersion, API_MIN) < 0)
    throw new Error(
      `Docker Engine ${v.Version} (API ${v.ApiVersion}) is too old; Space station needs API ${API_MIN} or newer`,
    )
  const apiVersion = compareApiVersions(v.ApiVersion, API_PIN) < 0 ? v.ApiVersion : API_PIN
  const docker = new Docker({ ...ep.options, version: `v${apiVersion}` })
  return {
    docker,
    endpoint: ep.describe,
    apiVersion,
    daemon: {
      version: v.Version,
      apiVersion: v.ApiVersion,
      minApiVersion: v.MinAPIVersion ?? '',
      os: v.Os,
      arch: v.Arch,
      kernel: v.KernelVersion,
    },
  }
}

/** Docker API errors carry the HTTP status as statusCode. */
export function isNotFound(err: unknown): boolean {
  return (err as { statusCode?: number } | null)?.statusCode === 404
}

export function isConflict(err: unknown): boolean {
  return (err as { statusCode?: number } | null)?.statusCode === 409
}

/**
 * Why a call got no answer from Docker at all (no connection, a connection that broke, a deadline that passed); null for
 * an error Docker answered with, which carries the HTTP status, and for one that is not about the connection.
 */
export function noAnswerReason(err: unknown): string | null {
  if (isTimeout(err)) return noAnswerInTime
  const e = err as { statusCode?: number; code?: unknown } | null
  // the system's own codes (ECONNREFUSED, ENOENT for a socket that is gone…), not Node's ERR_…
  if (e?.statusCode !== undefined || typeof e?.code !== 'string' || !/^E(?!RR_)/.test(e.code)) return null
  // a connection tried at several addresses fails with an error without a message of its own
  return dockerErrorMessage(err) || e.code
}

/** An image id as Docker's own tools print it: its first 12 characters, without `sha256:`. */
export const shortId = (id: string): string => id.replace(/^sha256:/, '').slice(0, 12)

export function dockerErrorMessage(err: unknown): string {
  const e = err as { json?: { message?: string }; reason?: string; message?: string } | null
  return e?.json?.message ?? e?.message ?? e?.reason ?? String(err)
}
