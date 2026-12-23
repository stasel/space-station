import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DOCKER_PREFIX } from '#/core/naming.ts'

export interface Config {
  production: boolean
  /** SQLite DB, master key (unless moved), deployment logs, backups, and the service volumes' folders (`volumes/`). */
  dataDir: string
  /**
   * Where Docker finds the data dir: the folder on the server that is mounted at the data dir when Space station runs
   * in a container. Volumes are bind-backed Docker volumes, so Docker needs that path. Null: found out at run time
   * (core/volume-storage.ts resolveHostDataDir).
   */
  hostDataDir: string | null
  masterKeyFile: string
  host: string
  port: number
  /** Built web app to serve, or null in development (Vite serves it). */
  webDist: string | null
  /** Extra Host header values to accept besides IP literals, localhost and configured panel hostnames. */
  allowedHosts: string[]
  logLevel: string
  /** Docker endpoint override, e.g. unix:///var/run/docker.sock. Defaults to DOCKER_HOST or the docker CLI context. */
  dockerHost: string | undefined
  /** Name of the managed Caddy container. */
  caddyContainer: string
  /** Host ports Caddy publishes (80/443 on a server; higher ports when 80/443 are taken, e.g. in development). */
  caddyHttpPort: number
  caddyHttpsPort: number
  /** ACME directory for DNS-01 certificates; null = Let's Encrypt production. Set the staging URL to try things out. */
  acmeCa: string | null
  /**
   * Schedule the automatic cleanup (engine/cleanup.ts): on a server, and in development only with
   * SPACE_STATION_AUTO_CLEANUP=1, so a development start never removes images the developer pulled for other work.
   * The Automatic switch on the System page still turns it off; StartOptions.autoCleanup: false overrides both.
   */
  autoCleanup: boolean
}

/**
 * A variable's value, or undefined when it is not set. Empty or blank counts as not set: that is what `NAME=` in an
 * .env file and `${NAME:-}` in a compose file give, and as a value it would mean port 0 or a data dir of ''.
 */
const setting = (value: string | undefined): string | undefined => value?.trim() || undefined

function portFrom(name: string, value: string | undefined, fallback: number, allowZero = false): number {
  const port = Number(setting(value) ?? fallback)
  if (!Number.isInteger(port) || port < (allowZero ? 0 : 1) || port > 65535)
    throw new Error(`${name} must be a port number, got ${value}`)
  return port
}

const here = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === 'production'
  const dataDir = setting(env.SPACE_STATION_DATA_DIR) ?? (production ? '/data' : here('../data'))
  const webDistDefault = here('../../web/dist')
  const webDist =
    setting(env.SPACE_STATION_WEB_DIST) ?? (existsSync(webDistDefault) && production ? webDistDefault : null)
  const port = portFrom('SPACE_STATION_PORT', env.SPACE_STATION_PORT, 3000, true)
  const acmeCa = setting(env.SPACE_STATION_ACME_CA) ?? null
  const hostDataDir = setting(env.SPACE_STATION_HOST_DATA_DIR) ?? null
  if (hostDataDir && !isAbsolute(hostDataDir))
    throw new Error(`SPACE_STATION_HOST_DATA_DIR must be an absolute path, got ${hostDataDir}`)
  if (acmeCa && !/^https:\/\/[^\s]+$/.test(acmeCa))
    throw new Error('SPACE_STATION_ACME_CA must be an https:// URL')
  return {
    production,
    dataDir,
    hostDataDir: hostDataDir && resolve(hostDataDir),
    masterKeyFile: setting(env.SPACE_STATION_MASTER_KEY_FILE) ?? `${dataDir}/master.key`,
    host: setting(env.SPACE_STATION_HOST) ?? (production ? '0.0.0.0' : '127.0.0.1'),
    port,
    webDist,
    allowedHosts: (env.SPACE_STATION_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    logLevel: setting(env.SPACE_STATION_LOG_LEVEL) ?? (production ? 'info' : 'debug'),
    dockerHost: setting(env.SPACE_STATION_DOCKER_HOST) ?? setting(env.DOCKER_HOST),
    caddyContainer: setting(env.SPACE_STATION_CADDY_CONTAINER) ?? `${DOCKER_PREFIX}-caddy`,
    caddyHttpPort: portFrom('SPACE_STATION_CADDY_HTTP_PORT', env.SPACE_STATION_CADDY_HTTP_PORT, 80),
    caddyHttpsPort: portFrom('SPACE_STATION_CADDY_HTTPS_PORT', env.SPACE_STATION_CADDY_HTTPS_PORT, 443),
    acmeCa,
    autoCleanup: production || env.SPACE_STATION_AUTO_CLEANUP === '1',
  }
}
