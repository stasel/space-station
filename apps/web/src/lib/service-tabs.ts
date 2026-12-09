/**
 * The service sheet's tabs: their order and labels, the `?tab=` parameter (old links included), and which tab holds a
 * staged change or a risky-settings warning. Pure, so the unit tests import it (no imports from the web app).
 */
import type { SpecChange } from '@space-station/shared'

export const SERVICE_TABS = [
  'general',
  'networking',
  'environment',
  'volumes',
  'deployments',
  'metrics',
  'logs',
  'advanced',
] as const
export type ServiceTab = (typeof SERVICE_TABS)[number]

export const SERVICE_TAB_LABELS: Record<ServiceTab, string> = {
  general: 'General',
  networking: 'Networking',
  environment: 'Environment',
  volumes: 'Volumes',
  deployments: 'Deployments',
  metrics: 'Metrics',
  logs: 'Logs',
  advanced: 'Advanced',
}

/** The tabs with settings to edit: they mount on their first visit and then stay mounted, keeping unsaved edits. */
export const EDIT_TABS: ReadonlySet<ServiceTab> = new Set([
  'general',
  'networking',
  'environment',
  'volumes',
  'advanced',
])

/** Tabs that were renamed, so links and bookmarks made before still open the tab that holds what they showed. */
const RENAMED_TABS: Record<string, ServiceTab> = { variables: 'environment', settings: 'general' }

/** The tab a `?tab=` value names, following renamed tabs; undefined for anything else (the sheet's default). */
export function serviceTabParam(value: unknown): ServiceTab | undefined {
  if (typeof value !== 'string') return undefined
  if ((SERVICE_TABS as readonly string[]).includes(value)) return value as ServiceTab
  return Object.hasOwn(RENAMED_TABS, value) ? RENAMED_TABS[value] : undefined
}

/**
 * The tab the sheet opens on, from the link's `?tab=` and `?deployment=`: General when there is no tab, except for a
 * link to a deployment. Those were made when Deployments was the default tab and carry no tab: they open Deployments,
 * which shows the deployment.
 */
export function sheetTab(search: { tab?: ServiceTab; deployment?: string }): ServiceTab {
  return search.tab ?? (search.deployment ? 'deployments' : 'general')
}

/**
 * The tab that shows each section of a service's settings, by the section names of staged changes (`SpecChange`,
 * a superset of the sections the sheet stages). Typed over every section, so a new one does not compile until it has
 * a tab. `service` is a new service as a whole: its General tab.
 */
export const CHANGE_TAB: Readonly<Record<SpecChange['section'], ServiceTab>> = {
  service: 'general',
  source: 'general',
  variables: 'environment',
  ports: 'networking',
  networking: 'networking',
  mounts: 'volumes',
  deploy: 'advanced',
  resources: 'advanced',
  advanced: 'advanced',
}

/** The section a path into the spec starts with (`advanced.capAdd` → `advanced`), if it is a known one. */
function sectionOf(path: string): SpecChange['section'] | undefined {
  const section = path.split('.')[0] ?? ''
  return Object.hasOwn(CHANGE_TAB, section) ? (section as SpecChange['section']) : undefined
}

/**
 * The tab a risky-settings warning belongs on, by its path into the spec (`SpecWarning.path`, such as
 * `advanced.privileged` or `mounts`). One the tabs don't know shows on General, which the sheet opens on, rather
 * than nowhere.
 */
export function warningTab(path: string): ServiceTab {
  const section = sectionOf(path)
  return section ? CHANGE_TAB[section] : 'general'
}

/**
 * The tabs whose settings have staged changes. A new service is staged as a whole, which its banner says, so no tab
 * is singled out; a staged deletion marks General, where the Danger zone is.
 */
export function stagedTabs(s: {
  isNew: boolean
  pendingDelete: number
  changes: readonly Pick<SpecChange, 'section'>[]
}): ReadonlySet<ServiceTab> {
  const tabs = new Set<ServiceTab>()
  if (s.pendingDelete > 0) tabs.add('general')
  if (s.isNew) return tabs
  for (const c of s.changes) tabs.add(CHANGE_TAB[c.section] ?? 'general')
  return tabs
}
