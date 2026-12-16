import { randomBytes } from 'node:crypto'
import { DEFAULT_THEME_COLOR, type ThemeColor, type Variables } from '@space-station/shared'
import type { Db } from './sqlite.ts'

export interface StoredExternalRoute {
  id: string
  domainId: string
  subdomain: string
  /** host:port, as normalizeExternalTarget leaves it. */
  target: string
  upstreamTls: boolean
  createdAt: number
}

export interface SettingsShape {
  /** Labels every Docker object of this install, so two panels (or a dev copy) never touch each other's objects. */
  instanceId: string
  /** Host IP that port mappings without an address of their own bind to; empty = 0.0.0.0. */
  serverLanIp: string
  /** The accent colour of the web app (core/theme.ts reads it, falling back to the default). */
  themeColor: ThemeColor
  /**
   * The panel's own hostname through Caddy (Domains → Space station address), on an HTTPS domain: domains.setPanelRoute
   * refuses others, and domains.update keeps its domain on HTTPS.
   */
  panelRoute: { domainId: string; subdomain: string } | null
  /**
   * Hostnames the proxy forwards to an address outside Docker (Domains → LAN hosts, core/external-routes.ts). Kept
   * here like panelRoute: a domain is not removed while one uses it (domains.delete checks).
   */
  externalRoutes: StoredExternalRoute[]
  /**
   * The server-wide variables (Settings → Variables, core/global-vars.ts), every value sealed like a project's shared
   * variables. Not staged: a deploy resolves them as they are then.
   */
  globalVars: Variables
  /** When each server-wide variable last changed (ms), by name: a rolled-back service redeploys after a change. */
  globalVarsChangedAt: Record<string, number>
  /** Sealed fine-grained GitHub token. */
  githubToken: string | null
  githubLogin: string | null
  lastBackupAt: number | null
  /** Why the last nightly database copy failed; null once one succeeds. */
  lastBackupError: string | null
  /**
   * The last automatic cleanup (engine/cleanup.ts runAutomaticCleanup): when it ran, how many objects it removed and
   * the bytes that freed.
   */
  lastCleanup: { at: number; removed: number; freed: number } | null
  /**
   * Whether the daily automatic cleanup runs (System → Clean up, engine/cleanup.ts). On by default; the manual
   * "Clean up now" works either way.
   */
  autoCleanup: boolean
  /**
   * How often the update checks run (engine/updates.ts), in hours; 0 = never on their own (Check now still works).
   * One of UPDATE_CHECK_HOURS.
   */
  updateCheckHours: number
  /** The hour (0-23, in updateTimeZone) at which services that update automatically are updated. */
  autoUpdateHour: number
  /**
   * The time zone autoUpdateHour is in (an IANA name), as the browser that saved it was; null = the server's own,
   * which in a container is usually UTC.
   */
  updateTimeZone: string | null
  /** The last pass of the update checks: when it ended, and how many services it checked, found updatable or failed. */
  lastUpdateCheck: { at: number; checked: number; available: number; failed: number } | null
  /** The last automatic update pass: when it ran, on which day (YYYY-MM-DD in its time zone), and what it started. */
  lastAutoUpdate: { at: number; day: string; started: number } | null
  /** A constant sealed with the master key: a key file that doesn't belong to this database is refused at start. */
  keyCheck: string | null
}

const DEFAULTS: { [K in keyof SettingsShape]: () => SettingsShape[K] } = {
  instanceId: () => randomBytes(6).toString('hex'),
  serverLanIp: () => '',
  themeColor: () => DEFAULT_THEME_COLOR,
  panelRoute: () => null,
  externalRoutes: () => [],
  globalVars: () => ({}),
  globalVarsChangedAt: () => ({}),
  githubToken: () => null,
  githubLogin: () => null,
  lastBackupAt: () => null,
  lastBackupError: () => null,
  lastCleanup: () => null,
  autoCleanup: () => true,
  updateCheckHours: () => 6,
  autoUpdateHour: () => 4,
  updateTimeZone: () => null,
  lastUpdateCheck: () => null,
  lastAutoUpdate: () => null,
  keyCheck: () => null,
}

export class Settings {
  readonly #db: Db
  readonly #cache = new Map<string, unknown>()

  constructor(db: Db) {
    this.#db = db
  }

  get<K extends keyof SettingsShape>(key: K): SettingsShape[K] {
    if (this.#cache.has(key)) return this.#cache.get(key) as SettingsShape[K]
    const row = this.#db.get<{ value: string }>('SELECT value FROM settings WHERE key = :key', { key })
    let value: SettingsShape[K]
    if (row) value = JSON.parse(row.value) as SettingsShape[K]
    else {
      value = DEFAULTS[key]()
      // persist generated defaults (instanceId) so they stay stable
      if (key === 'instanceId') this.set(key, value)
    }
    this.#cache.set(key, value)
    return value
  }

  set<K extends keyof SettingsShape>(key: K, value: SettingsShape[K]): void {
    this.#db.run(
      'INSERT INTO settings (key, value) VALUES (:key, :value) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      { key, value: JSON.stringify(value) },
    )
    this.#cache.set(key, value)
  }
}
