import { randomBytes } from 'node:crypto'
import { DEFAULT_THEME_COLOR, type ThemeColor } from '@space-station/shared'
import type { Db } from './sqlite.ts'

export interface SettingsShape {
  /** Labels every Docker object of this install, so two panels (or a dev copy) never touch each other's objects. */
  instanceId: string
  /** Host IP that "expose on host" ports bind to by default; empty = 0.0.0.0. */
  serverLanIp: string
  /** The accent colour of the web app (core/theme.ts reads it, falling back to the default). */
  themeColor: ThemeColor
  /**
   * The panel's own hostname through Caddy (Domains → Space station address), on an HTTPS domain: domains.setPanelRoute
   * refuses others. One saved on plain HTTP before that rule is still served.
   */
  panelRoute: { domainId: string; subdomain: string } | null
  /** Sealed fine-grained GitHub token. */
  githubToken: string | null
  githubLogin: string | null
  lastBackupAt: number | null
  /** Why the last nightly database copy failed; null once one succeeds. */
  lastBackupError: string | null
  /** A constant sealed with the master key: a key file that doesn't belong to this database is refused at start. */
  keyCheck: string | null
}

const DEFAULTS: { [K in keyof SettingsShape]: () => SettingsShape[K] } = {
  instanceId: () => randomBytes(6).toString('hex'),
  serverLanIp: () => '',
  themeColor: () => DEFAULT_THEME_COLOR,
  panelRoute: () => null,
  githubToken: () => null,
  githubLogin: () => null,
  lastBackupAt: () => null,
  lastBackupError: () => null,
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
