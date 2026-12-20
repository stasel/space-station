/**
 * Image updates: whether what a service's settings name has moved on since its active deployment, what is newer beyond
 * it, the Update action, automatic updates and their schedule.
 *
 * An update within the tag is found by digest: a publisher re-points `postgres:17` when 17.7 comes out, so the digest
 * the registry gives for the tag (docker/registry.ts, a HEAD that costs no pull) differs from every digest of the image
 * the deployment runs. Update deploys it: a redeploy under its own trigger ('update'), pulled, health-checked and
 * rolled back like any. What is newer beyond the tag (`18` for `17`) comes from the repository's tag list
 * (engine/versions.ts), less the tags last pushed long before the current one, and is only told: moving to it is a
 * change of the tag, by hand. A service built from GitHub has an update when its branch has a newer commit than the
 * one it runs. A reference pinned to a digest, and a pinned commit, never change and are not checked.
 *
 * What a check found is kept per service (`service_updates`, migration 005) with the deployment it compared with, and
 * counts only while that deployment is active: a deploy or a rollback makes it stale until the next check, which the
 * engine's `activeChanged` hook starts at once for a service checked before.
 *
 * The schedule (`startUpdateSchedule`) checks every service every `updateCheckHours`, and once a day at
 * `autoUpdateHour` (in `updateTimeZone`) updates the services whose "Update automatically" switch is on, one at a time.
 * An automatic update tries each new version once: one that fails its health check (and rolls back) is not tried again
 * every night, nor is one a rollback undid; the Update button still installs it.
 */
import { hasReferences, normalizeImageRef, type ServiceSpec } from '@space-station/shared'
import type { App } from '#/app.ts'
import { resolveAppliedImage } from '#/core/env.ts'
import {
  type DeploymentRow,
  deploymentSpec,
  getDeployment,
  getService,
  listAllServices,
  type Service,
} from '#/core/records.ts'
import { RegistryClient, RegistryError, type RegistryTarget, registryTarget } from '#/docker/registry.ts'
import { getCommit } from '#/github/api.ts'
import { lsRemoteHeads } from '#/github/git.ts'
import { MAX_DATED, MAX_NEWER, newerBeyond, newerByDate, specificTags } from './versions.ts'

/** The intervals the Settings page offers, in hours; 0 = no checks on their own. */
export const UPDATE_CHECK_HOURS = [0, 1, 6, 12, 24] as const
/** How often the schedule looks whether a check or the automatic pass is due. */
const TICK_MS = 60_000
/** A start leaves Docker and the recovery a moment before the first check. */
export const FIRST_CHECK_DELAY_MS = 2 * 60_000

interface UpdateRow {
  service_id: string
  auto_update: number
  deployment_id: string | null
  source: string
  checked_at: number | null
  remote: string | null
  installable: number
  detail: string
  error: string | null
  auto_attempted: string | null
}

/** What a check found beyond the digest itself (the `detail` column). */
export interface UpdateDetail {
  /** What the tag names now: a version a more specific tag names ("1.2.10"), or a commit (short SHA). */
  version: string | null
  /** The digest or commit `version` was found for: it is looked up again only when that moves. */
  versionOf: string | null
  /** What the active deployment runs, when known: a version, or a commit (short SHA). */
  running: string | null
  /** Newer versions beyond the tag, newest first. */
  newer: string[]
  /** The newest commit's message (first line), for a service built from GitHub. */
  message: string | null
}

const NO_DETAIL: UpdateDetail = { version: null, versionOf: null, running: null, newer: [], message: null }

function readDetail(text: string | undefined): UpdateDetail {
  try {
    return { ...NO_DETAIL, ...(JSON.parse(text ?? '{}') as Partial<UpdateDetail>) }
  } catch {
    return NO_DETAIL
  }
}

function readRow(app: App, serviceId: string): UpdateRow | null {
  return (
    app.db.get<UpdateRow>('SELECT * FROM service_updates WHERE service_id = :s', { s: serviceId }) ?? null
  )
}

/** What a check looks at: the image reference as Docker reads it, or repo@branch. */
export function sourceKey(spec: ServiceSpec): string {
  const s = spec.source
  return s.type === 'image' ? normalizeImageRef(s.image) : `${s.repo.toLowerCase()}@${s.branch}`
}

/**
 * A service's applied settings as a check reads them: an image name with `${{…}}` references as a deploy of them
 * resolves it (core/env.ts), so the check and its key follow what a variable says now. `error`: why it does not
 * resolve (the settings as written then).
 */
function checkedSpec(app: App, svc: Service): { spec: ServiceSpec; error: string | null } | null {
  const spec = svc.spec
  if (!spec) return null
  if (spec.source.type !== 'image' || !hasReferences(spec.source.image)) return { spec, error: null }
  const r = resolveAppliedImage(app, svc)
  return r.image === null
    ? { spec, error: r.error }
    : { spec: { ...spec, source: { ...spec.source, image: r.image } }, error: null }
}

/** Pinned to a digest or a commit: it never changes, so there is nothing to check. */
export function isPinned(spec: ServiceSpec): boolean {
  return spec.source.type === 'image' ? spec.source.image.includes('@') : spec.source.commit !== null
}

/** What the service sheet and its card know of a service's updates. */
export interface ServiceUpdate {
  kind: 'image' | 'github'
  pinned: boolean
  /** The "Update automatically" switch. */
  auto: boolean
  /** When it was last checked; null before the first check of its current source. */
  checkedAt: number | null
  /** The active deployment does not run what the tag (or branch) names now: Update installs it. */
  available: boolean
  /** What Update installs, when known: a version ("1.2.10"), or a commit (short SHA). */
  version: string | null
  /** The newest commit's message, for a service built from GitHub. */
  message: string | null
  /** What runs now, when known. */
  running: string | null
  /** Newer versions beyond the tag, newest first: a change of the tag, by hand. */
  newer: string[]
  /** Why the last check failed; null when it did not. */
  error: string | null
  /** The image reference checked, its references resolved; null for a service built from GitHub. */
  ref: string | null
}

/**
 * The service's updates as its last check found them, for the deployment that is active now (`active`); null for a
 * service never applied. Facts about another source (its tag changed since) are not shown, nor, for another deployment
 * (deployed or rolled back since), whether an update is available.
 */
export function serviceUpdate(app: App, svc: Service, active: DeploymentRow | null): ServiceUpdate | null {
  const spec = checkedSpec(app, svc)?.spec
  if (!spec) return null
  const row = readRow(app, svc.id)
  const pinned = isPinned(spec)
  const same = row !== null && row.source === sourceKey(spec)
  const current = same && row.deployment_id !== null && row.deployment_id === active?.id
  const d = same ? readDetail(row.detail) : NO_DETAIL
  return {
    kind: spec.source.type,
    pinned,
    auto: row?.auto_update === 1,
    // a check of another deployment says nothing about this one: "Not checked yet" until the check after the deploy
    checkedAt: current ? row.checked_at : null,
    available: !pinned && current && row.installable === 1,
    version: current ? d.version : null,
    message: current ? d.message : null,
    running: current ? d.running : null,
    newer: pinned ? [] : d.newer,
    error: same ? row.error : null,
    ref: spec.source.type === 'image' ? normalizeImageRef(spec.source.image) : null,
  }
}

/** Per app: the pass running, the checks a deploy started, and what stops them when the panel closes. */
interface UpdateWork {
  ac: AbortController
  pass: Promise<CheckSummary> | null
  running: Set<Promise<unknown>>
  /** Per service, the check after a deploy that runs or waits: the next one waits for it. */
  afterDeploy: Map<string, Promise<void>>
}
const works = new WeakMap<App, UpdateWork>()

function work(app: App): UpdateWork {
  let w = works.get(app)
  if (!w) {
    w = { ac: new AbortController(), pass: null, running: new Set(), afterDeploy: new Map() }
    works.set(app, w)
  }
  return w
}

/** Runs `p` as update work of the app: it is awaited (and its requests aborted) when the panel closes. */
function track<T>(app: App, p: Promise<T>): Promise<T> {
  const w = work(app)
  w.running.add(p)
  void p.finally(() => w.running.delete(p)).catch(() => {})
  return p
}

/** Ends the update work of a closing panel: requests are aborted, then what runs is awaited. */
export async function stopUpdateWork(app: App): Promise<void> {
  const w = works.get(app)
  if (!w) return
  w.ac.abort()
  await Promise.allSettled([...w.running])
}

/**
 * What one pass of checks shares: the registry client, whose tokens serve every service of a repository, and each
 * question's answer, so two services on one repository ask the registry once.
 */
export class CheckPass {
  readonly client: RegistryClient
  readonly signal: AbortSignal | undefined
  readonly #answers = new Map<string, Promise<unknown>>()

  constructor(signal?: AbortSignal) {
    this.signal = signal
    this.client = new RegistryClient({ signal })
  }

  once<T>(key: string, ask: () => Promise<T>): Promise<T> {
    let answer = this.#answers.get(key) as Promise<T> | undefined
    if (!answer) {
      answer = ask()
      this.#answers.set(key, answer)
    }
    return answer
  }

  digest(t: RegistryTarget, tag = t.tag): Promise<string> {
    return this.once(`digest ${t.host}/${t.repository}:${tag}`, () => this.client.digest(t, tag))
  }

  /**
   * The repository's tags. A list longer than the client reads (MAX_TAG_PAGES) is read again from the target's tag:
   * a registry that lists tags in the order they were pushed (GHCR, a tag per commit) has the newest beyond the
   * pages read, and those pushed after the tag are the ones a newer version can be among.
   */
  tags(t: RegistryTarget): Promise<string[]> {
    return this.once(`tags ${t.host}/${t.repository}:${t.tag}`, async () => {
      const head = await this.once(`tags ${t.host}/${t.repository}`, () => this.client.tags(t))
      if (head.complete) return head.tags
      const after = await this.client.tags(t, t.tag)
      return [...new Set([...head.tags, ...after.tags])]
    })
  }

  /** When the tag's image was made, or null when the registry does not say or cannot answer. */
  createdAt(t: RegistryTarget, tag = t.tag): Promise<number | null> {
    return this.once(`created ${t.host}/${t.repository}:${tag}`, () =>
      this.client.createdAt(t, tag).catch((err: unknown) => {
        if (this.signal?.aborted) throw err
        return null
      }),
    )
  }
}

interface Found {
  remote: string | null
  installable: boolean
  detail: UpdateDetail
}

/** The source of the active deployment's own spec, which a failed deploy of changed settings leaves behind. */
function deployedSource(app: App, active: DeploymentRow): string | null {
  try {
    return sourceKey(deploymentSpec(app, active))
  } catch {
    return null
  }
}

/** Digests of the image the deployment runs: the one it recorded, and those Docker knows the image by. */
async function runningDigests(app: App, active: DeploymentRow): Promise<Set<string>> {
  const out = new Set<string>()
  const at = (ref: string) => ref.slice(ref.indexOf('@') + 1)
  if (active.repo_digest) out.add(at(active.repo_digest))
  if (!active.image_id) return out
  // on the containerd image store an image's id is the digest of its index, which the registry gives for the tag
  out.add(active.image_id)
  const docker = app.docker.conn?.docker
  if (!docker) return out
  try {
    const info = await docker.getImage(active.image_id).inspect()
    for (const d of (info.RepoDigests ?? []) as string[]) out.add(at(d))
  } catch {
    // the image is gone (cleaned up): the recorded digest is all there is
  }
  return out
}

/**
 * The newer versions beyond the tag, newest first, at most MAX_NEWER: of the newest of each major version the tag list
 * has (newerBeyond, MAX_DATED of them), those not last pushed long before the current tag (newerByDate). Dates are
 * asked only when there is a tag beyond, and of the current tag first: when it has none, nothing can be left out.
 */
async function newerReleases(pass: CheckPass, t: RegistryTarget, tags: string[]): Promise<string[]> {
  const candidates = newerBeyond(t.tag, tags, MAX_DATED)
  if (candidates.length === 0) return []
  const current = await pass.createdAt(t)
  if (current === null) return candidates.slice(0, MAX_NEWER)
  const out: string[] = []
  for (const tag of candidates) {
    if (out.length === MAX_NEWER) break
    if (newerByDate(await pass.createdAt(t, tag), current)) out.push(tag)
  }
  return out
}

/** The first of `candidates` whose digest is `digest`: the version a floating tag names now. */
async function nameDigest(
  pass: CheckPass,
  t: RegistryTarget,
  digest: string,
  candidates: string[],
): Promise<string | null> {
  for (const tag of candidates) {
    try {
      if ((await pass.digest(t, tag)) === digest) return tag
    } catch (err) {
      if (pass.signal?.aborted) throw err
    }
  }
  return null
}

async function checkImage(
  app: App,
  image: string,
  active: DeploymentRow,
  deployedSame: boolean,
  pass: CheckPass,
  prev: { detail: UpdateDetail; sameDeployment: boolean },
): Promise<Found> {
  const t = registryTarget(image)
  if (!t) return { remote: null, installable: false, detail: NO_DETAIL }
  const remote = await pass.digest(t)
  // the tag list only adds what is newer and the version's name: a registry that will not list it still has a digest
  let tags: string[] | null = null
  try {
    tags = await pass.tags(t)
  } catch (err) {
    if (pass.signal?.aborted) throw err
  }
  const installable = deployedSame && !(await runningDigests(app, active)).has(remote)
  let version = prev.detail.versionOf === remote ? prev.detail.version : null
  let versionOf = prev.detail.versionOf === remote ? remote : null
  if (versionOf === null && tags) {
    version = await nameDigest(pass, t, remote, specificTags(t.tag, tags))
    versionOf = remote
  }
  return {
    remote,
    installable,
    detail: {
      version,
      versionOf,
      // what the tag named while the deployment ran it, kept once the tag moves on
      running: installable ? (prev.sameDeployment ? prev.detail.running : null) : version,
      newer: tags ? await newerReleases(pass, t, tags) : prev.detail.newer,
      message: null,
    },
  }
}

async function checkGithub(
  app: App,
  spec: ServiceSpec,
  active: DeploymentRow,
  deployedSame: boolean,
  pass: CheckPass,
  prev: { detail: UpdateDetail },
): Promise<Found> {
  if (spec.source.type !== 'github') throw new Error('Not a GitHub source')
  const { repo, branch } = spec.source
  const sealed = app.settings.get('githubToken')
  const token = sealed ? app.box.open(sealed) : null
  // git itself, not the API: it has no hourly quota
  const heads = await pass.once(`git ${repo.toLowerCase()}`, () => lsRemoteHeads(repo, token, pass.signal))
  const head = heads.find((h) => h.name === branch)
  if (!head) throw new Error(`There is no branch ${branch} in ${repo}`)
  const installable = deployedSame && head.sha !== active.git_sha
  let message = prev.detail.versionOf === head.sha ? prev.detail.message : null
  if (installable && message === null) {
    const commit = await getCommit(repo, head.sha, token, pass.signal).catch(() => null)
    message = commit?.message || null
  }
  return {
    remote: head.sha,
    installable,
    detail: {
      version: head.sha.slice(0, 7),
      versionOf: head.sha,
      running: active.git_sha?.slice(0, 7) ?? null,
      newer: [],
      message,
    },
  }
}

export type CheckOutcome = 'available' | 'current' | 'failed' | 'skipped'

/**
 * Checks one service against its registry or its branch, and stores what it found. Skipped: a service never applied,
 * staged for deletion, or that has no active deployment to compare with. A failed check keeps what the one before it
 * found and stores why. Throws only when the pass's signal aborts.
 */
export async function checkService(
  app: App,
  serviceId: string,
  pass = new CheckPass(),
): Promise<CheckOutcome> {
  const svc = getService(app, serviceId)
  const checked = svc ? checkedSpec(app, svc) : null
  const spec = checked?.spec
  if (!svc || !spec || svc.pendingDelete) return 'skipped'
  const active = svc.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null
  if (!active) return 'skipped'
  const source = sourceKey(spec)
  const row = readRow(app, svc.id)
  const prev = {
    detail: row?.source === source ? readDetail(row.detail) : NO_DETAIL,
    sameDeployment: row?.source === source && row.deployment_id === active.id,
  }
  // a deploy of changed settings that failed leaves the deployment of the old ones active: Update would not install
  // the version the check finds, but deploy the new settings
  const deployedSame = deployedSource(app, active) === source
  let found: Found
  let error: string | null = null
  try {
    if (checked?.error) throw new Error(checked.error)
    if (isPinned(spec)) found = { remote: null, installable: false, detail: NO_DETAIL }
    else if (spec.source.type === 'image')
      found = await checkImage(app, spec.source.image, active, deployedSame, pass, prev)
    else found = await checkGithub(app, spec, active, deployedSame, pass, prev)
  } catch (err) {
    if (pass.signal?.aborted) throw err
    error = err instanceof RegistryError || err instanceof Error ? err.message : String(err)
    found = {
      remote: row?.source === source ? row.remote : null,
      installable: prev.sameDeployment && row?.installable === 1,
      detail: prev.detail,
    }
  }
  app.db.run(
    `INSERT INTO service_updates (service_id, deployment_id, source, checked_at, remote, installable, detail, error)
     VALUES (:s, :d, :source, :t, :remote, :installable, :detail, :error)
     ON CONFLICT (service_id) DO UPDATE SET deployment_id = excluded.deployment_id, source = excluded.source,
       checked_at = excluded.checked_at, remote = excluded.remote, installable = excluded.installable,
       detail = excluded.detail, error = excluded.error`,
    {
      s: svc.id,
      d: active.id,
      source,
      t: Date.now(),
      remote: found.remote,
      installable: found.installable ? 1 : 0,
      detail: JSON.stringify(found.detail),
      error,
    },
  )
  if (error) return 'failed'
  return found.installable ? 'available' : 'current'
}

export interface CheckSummary {
  at: number
  checked: number
  available: number
  failed: number
}

/**
 * Checks every service, one at a time, and records the pass (`lastUpdateCheck`). A pass already running, the
 * schedule's or another browser's, is the answer instead of a second one.
 */
export function checkAll(app: App): Promise<CheckSummary> {
  const w = work(app)
  if (w.pass) return w.pass
  const pass = track(
    app,
    (async () => {
      const checks = new CheckPass(w.ac.signal)
      const summary: CheckSummary = { at: 0, checked: 0, available: 0, failed: 0 }
      for (const svc of listAllServices(app)) {
        if (w.ac.signal.aborted) break
        const outcome = await checkService(app, svc.id, checks)
        if (outcome === 'skipped') continue
        summary.checked++
        if (outcome === 'available') summary.available++
        if (outcome === 'failed') summary.failed++
      }
      summary.at = Date.now()
      app.settings.set('lastUpdateCheck', summary)
      app.log.info(summary, 'checked the services for updates')
      app.bus.change({ kind: 'updates' })
      return summary
    })().finally(() => {
      w.pass = null
    }),
  )
  w.pass = pass
  return pass
}

/** Checks one service now (its sheet's Check now), and tells every browser. */
export async function checkOne(app: App, serviceId: string): Promise<CheckOutcome> {
  const outcome = await track(app, checkService(app, serviceId, new CheckPass(work(app).ac.signal)))
  app.bus.change({ kind: 'updates' })
  return outcome
}

/**
 * The engine's `activeChanged` hook: a service checked before whose active deployment is another one now (an update,
 * a redeploy, a rollback) is checked again in the background, so its arrow follows at once. The engine calls it on
 * activation and again at the deployment's end: a call while a check runs waits for it, and then finds nothing to do
 * unless the active deployment changed meanwhile.
 */
export function checkAfterDeploy(app: App, serviceId: string): void {
  const w = work(app)
  if (w.ac.signal.aborted) return
  const next = (w.afterDeploy.get(serviceId) ?? Promise.resolve()).then(async () => {
    const row = readRow(app, serviceId)
    if (!row?.checked_at || w.ac.signal.aborted) return
    if (getService(app, serviceId)?.activeDeploymentId === row.deployment_id) return
    await checkOne(app, serviceId).catch((err: unknown) => {
      if (!w.ac.signal.aborted) app.log.warn({ err, serviceId }, 'checking a service for updates failed')
    })
  })
  w.afterDeploy.set(serviceId, next)
  void next.finally(() => {
    if (w.afterDeploy.get(serviceId) === next) w.afterDeploy.delete(serviceId)
  })
}

/**
 * Starts the update of a service: a deployment with trigger 'update', which pulls the tag (or builds the branch head)
 * as a redeploy does. Records what it was started for, so the automatic pass never tries that version again.
 */
export function startUpdate(app: App, serviceId: string, actor: string): string {
  app.db.run(
    'UPDATE service_updates SET auto_attempted = remote WHERE service_id = :s AND remote IS NOT NULL',
    { s: serviceId },
  )
  return app.engine.enqueue(serviceId, { trigger: 'update', actor })
}

/** Switches a service's automatic updates on or off. */
export function setAutoUpdate(app: App, serviceId: string, enabled: boolean): void {
  app.db.run(
    `INSERT INTO service_updates (service_id, auto_update) VALUES (:s, :on)
     ON CONFLICT (service_id) DO UPDATE SET auto_update = excluded.auto_update`,
    { s: serviceId, on: enabled ? 1 : 0 },
  )
}

/**
 * The automatic pass: every service checked first, then those whose switch is on and that have an update they did not
 * try yet are updated, one at a time, each awaited before the next. A service that is stopped, busy, staged for
 * deletion or whose last check is about another deployment is left for the next day. Returns how many it started.
 */
export async function runAutoUpdates(app: App): Promise<number> {
  const signal = work(app).ac.signal
  await checkAll(app)
  const rows = app.db.all<UpdateRow>(
    'SELECT * FROM service_updates WHERE auto_update = 1 AND installable = 1 AND remote IS NOT NULL',
  )
  let started = 0
  for (const row of rows) {
    if (signal.aborted) break
    if (row.remote === row.auto_attempted) continue
    const svc = getService(app, row.service_id)
    if (!svc?.spec || svc.pendingDelete || svc.desiredState !== 'running' || app.engine.busy(svc.id)) continue
    const active = svc.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null
    if (!serviceUpdate(app, svc, active)?.available) continue
    const id = startUpdate(app, svc.id, 'auto-update')
    started++
    app.log.info({ serviceId: svc.id, deployment: id }, 'started an automatic update')
    await Promise.race([
      app.engine.whenDone(id),
      new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })),
    ])
  }
  return started
}

/** The server's own time zone (a container's is usually UTC). */
export function serverTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

export function validTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone })
    return true
  } catch {
    return false
  }
}

/** The time zone automatic updates follow: the one saved in Settings, else the server's. */
export function updateTimeZone(app: App): string {
  const saved = app.settings.get('updateTimeZone')
  return saved && validTimeZone(saved) ? saved : serverTimeZone()
}

/** The day (YYYY-MM-DD) and hour (0-23) a moment is in a time zone; summer time included. */
export function localClock(at: number, timeZone: string): { day: string; hour: number } {
  const parts = new Map(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  )
  return {
    day: `${parts.get('year')}-${parts.get('month')}-${parts.get('day')}`,
    hour: Number(parts.get('hour')),
  }
}

/**
 * What the schedule does at `now`: the automatic pass, during `autoUpdateHour` on a day it has not run yet when a
 * service updates automatically; else a check, once `updateCheckHours` have passed since the last (a clock set back
 * makes the last one look to come: it is due then too); else nothing. Pure, for the tests.
 */
export function dueWork(s: {
  now: number
  startedAt: number
  timeZone: string
  autoHour: number
  lastAutoDay: string | null
  anyAuto: boolean
  checkHours: number
  lastCheckAt: number | null
}): { kind: 'auto'; day: string } | { kind: 'check' } | null {
  const clock = localClock(s.now, s.timeZone)
  if (s.anyAuto && clock.hour === s.autoHour && s.lastAutoDay !== clock.day)
    return { kind: 'auto', day: clock.day }
  if (s.checkHours <= 0 || s.now - s.startedAt < FIRST_CHECK_DELAY_MS) return null
  const last = s.lastCheckAt
  if (last === null || last > s.now || s.now - last >= s.checkHours * 3_600_000) return { kind: 'check' }
  return null
}

/**
 * Checks for updates and runs the automatic pass when they are due (dueWork), looking once a minute. The settings are
 * read at every look, so a change in Settings needs no restart. The timer is unref'd; `stop()` ends the update work,
 * aborting its requests, and waits for what runs. bootstrap.ts starts it, except for test, e2e and smoke starts.
 */
export function startUpdateSchedule(app: App): { stop(): Promise<void> } {
  const startedAt = Date.now()
  let busy: Promise<unknown> | null = null
  const tick = () => {
    if (busy || !app.docker.conn || work(app).ac.signal.aborted) return
    const anyAuto = !!app.db.get('SELECT 1 AS x FROM service_updates WHERE auto_update = 1 LIMIT 1')
    const due = dueWork({
      now: Date.now(),
      startedAt,
      timeZone: updateTimeZone(app),
      autoHour: app.settings.get('autoUpdateHour'),
      lastAutoDay: app.settings.get('lastAutoUpdate')?.day ?? null,
      anyAuto,
      checkHours: app.settings.get('updateCheckHours'),
      lastCheckAt: app.settings.get('lastUpdateCheck')?.at ?? null,
    })
    if (!due) return
    const run: Promise<unknown> =
      due.kind === 'check'
        ? checkAll(app)
        : (async () => {
            // recorded first: a pass a restart cuts short is not run a second time that day
            app.settings.set('lastAutoUpdate', { at: Date.now(), day: due.day, started: 0 })
            const started = await runAutoUpdates(app)
            app.settings.set('lastAutoUpdate', { at: Date.now(), day: due.day, started })
            app.bus.change({ kind: 'updates' })
          })()
    busy = track(app, run)
      .catch((err: unknown) => {
        if (!work(app).ac.signal.aborted) app.log.warn({ err }, 'the update checks failed')
      })
      .finally(() => {
        busy = null
      })
  }
  const timer = setInterval(tick, TICK_MS)
  timer.unref()
  return {
    async stop() {
      clearInterval(timer)
      await stopUpdateWork(app)
    },
  }
}
