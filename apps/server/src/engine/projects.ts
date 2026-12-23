/**
 * Deleting a project, with its services and their volumes when asked, and what such a delete would do (the delete
 * dialog's preview, from the same rules). The delete runs under the project's lock (withProjectLocks), like an apply
 * or a rollback of the project: one asked for meanwhile waits, then finds the project gone. Each service goes through
 * Engine.deleteService, which takes that service's own lock (never taken here: KeyedMutex is not reentrant).
 *
 * Volumes are server-wide (core/usage.ts). With its volumes, the delete removes each service's right after that
 * service, as deleting it alone would. One another service of the project still uses (in its settings, or only in its
 * staged changes) is kept then and looked at again once that one is gone, so two services of the project that share a
 * volume do not keep it for each other, while a service of another project that uses one keeps it. Before the first
 * service goes, the volumes it looks at are recorded on the project's row (`projects.delete_volumes`): a delete cut
 * short (a restart) leaves the project and the record, and the next delete with volumes looks at those too, the
 * volumes of the services already gone and one they kept for a service still there included, which it would no
 * longer know of otherwise. The last look comes before the row goes, so the record never goes before it.
 */
import { type App, DockerUnavailableError } from '#/app.ts'
import { mountResolver } from '#/core/env.ts'
import { projectNamesNetwork, projectNetwork } from '#/core/naming.ts'
import { getProject, listServices, type Project, readServices, type Service } from '#/core/records.ts'
import {
  deployedVolumes,
  type ResourceUse,
  type Usage,
  UsageUnknownError,
  usage,
  volumeKeptBecause,
  volumeUsers,
} from '#/core/usage.ts'
import { listVolumes, type VolumeRow } from '#/core/volume-list.ts'
import { hostDataDir, volumeFolders } from '#/core/volume-storage.ts'
import { audit } from '#/db/audit.ts'
import { dockerErrorMessage } from '#/docker/client.ts'
import { redactUrls } from '#/security/redact.ts'
import { reportVolumes, type VolumeOutcome } from './engine.ts'
import { removeProjectNetworks } from './infra.ts'
import { withNetworkLocks, withProjectLocks } from './locks.ts'
import { forgetNetworkRecreate } from './network-recreate.ts'

/** A delete refused before anything was deleted, or stopped halfway; the message says why and what is left. */
export class ProjectDeleteError extends Error {
  override name = 'ProjectDeleteError'
  readonly code: 'BAD_REQUEST' | 'NOT_FOUND' | 'PRECONDITION_FAILED'

  constructor(message: string, code: ProjectDeleteError['code'] = 'BAD_REQUEST') {
    super(message)
    this.code = code
  }
}

/** What a project delete removed and kept. */
export interface ProjectDeleteResult {
  /** The services deleted, by slug, in the order they went. */
  services: string[]
  /** With volumes: the volumes removed, with their folders. */
  removedVolumes: string[]
  /** `<volume> (<why>)`: in use by a service of another project, not created by this install, being downloaded. */
  keptVolumes: string[]
  /** `<volume> (<why>)`: Docker or the file system refused. */
  failedVolumes: string[]
}

export interface ProjectDeleteOptions {
  /** Delete the project's services too; without it, a project that has services is refused. */
  deleteServices: boolean
  /** Also delete the volumes its services were deployed with that no service of another project uses. */
  withVolumes: boolean
  /** The project's slug, typed by the user. */
  confirm: string
  actor: string
  ip?: string
}

/**
 * The volumes services were deployed with (their applied settings and current deployments, by the names their
 * references resolved to), in order: a mount only staged never held data.
 */
const volumesDeployed = (app: App, services: readonly Service[]): string[] => {
  const resolve = mountResolver(app)
  return [...new Set(services.flatMap((s) => deployedVolumes(app, s, resolve)))]
}

/** The volumes a delete with volumes that did not finish recorded (`projects.delete_volumes`); none when unreadable. */
function recordedVolumes(app: App, projectId: string): string[] {
  const row = app.db.get<{ v: string | null }>('SELECT delete_volumes AS v FROM projects WHERE id = :id', {
    id: projectId,
  })
  if (!row?.v) return []
  try {
    const list: unknown = JSON.parse(row.v)
    return Array.isArray(list) ? list.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

const names = (items: readonly string[]): string =>
  items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`

/** `removed a; kept b (why); could not remove c (why)`, as the audit log and the messages list them. */
function volumesDetail(v: { removed: string[]; kept: string[]; failed: string[] }): string {
  return [
    v.removed.length ? `removed ${v.removed.join(', ')}` : '',
    v.kept.length ? `kept ${v.kept.join(', ')}` : '',
    v.failed.length ? `could not remove ${v.failed.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('; ')
}

/**
 * Deletes the project: its services first when `deleteServices` (each through Engine.deleteService: containers,
 * built images, HTTP addresses; with `withVolumes`, right after each, the volumes it was deployed with that nothing
 * else uses, Engine.removeUnusedVolumes), then the volumes kept on the way and those a delete cut short recorded,
 * once more (see the top of this file), then the project's row (its shared variables with it) and, under its
 * networks' locks, the marker of a recreate of them that did not finish and its Docker networks
 * (removeProjectNetworks, best-effort).
 *
 * Refused before anything is deleted: when `confirm` is not the project's slug, while the project has services and
 * `deleteServices` is off, while a service of it is busy (a deployment queued or running, a start, stop or restart, a
 * recovery: Engine.busy), when a service's settings cannot be read, and without Docker while it has services. A
 * service Docker refuses to delete stops the delete there: the services deleted before it stay deleted (their
 * volumes, with `withVolumes`, are removed as usual), the rest and the project stay, and the ProjectDeleteError says
 * which. A service staged in the project while the delete runs goes too. Audited as one `project.delete` entry
 * (`project.delete_failed` when it stopped halfway), next to deleteService's own entries.
 */
export async function deleteProject(
  app: App,
  projectId: string,
  opts: ProjectDeleteOptions,
): Promise<ProjectDeleteResult> {
  return withProjectLocks(projectId, async () => {
    const project = getProject(app, projectId)
    if (!project) throw new ProjectDeleteError('Project not found', 'NOT_FOUND')
    if (opts.confirm !== project.slug) throw new ProjectDeleteError(`Type ${project.slug} to confirm`)
    let services: Service[]
    try {
      // strict: a service whose settings cannot be read could not be deleted, and its volumes are unknown
      services = listServices(app, project.id, { strict: true })
    } catch (err) {
      throw new ProjectDeleteError(err instanceof Error ? err.message : String(err))
    }
    if (services.length && !opts.deleteServices)
      throw new ProjectDeleteError('Delete the services of this project first')
    const busy = services.filter((s) => app.engine.busy(s.id)).map((s) => s.slug)
    if (busy.length)
      throw new ProjectDeleteError(
        `${names(busy)} ${busy.length === 1 ? 'is' : 'are'} deploying or busy: try again once ${busy.length === 1 ? 'it is' : 'they are'} done`,
        'PRECONDITION_FAILED',
      )
    // Docker removes their containers: without it nothing is deleted (DockerUnavailableError, "Docker is unavailable")
    if (services.length) app.docker.requireReachable()
    // The volumes each was deployed with. Its applied settings change only under this lock (an apply, a rollback);
    // a service staged meanwhile was never deployed, so it has none.
    const resolve = mountResolver(app)
    const deployed = new Map(services.map((s) => [s.id, deployedVolumes(app, s, resolve)]))
    /** What became of each volume looked at, the latest word on it: one a later service uses is looked at again. */
    const volumes = new Map<string, VolumeOutcome>()
    const removeUnused = async (candidates: readonly string[]) => {
      for (const o of await app.engine.removeUnusedVolumes(candidates)) volumes.set(o.volume, o)
    }
    // every volume this delete looks at, those of a delete cut short included, recorded before the first service goes
    const candidates = opts.withVolumes
      ? [...new Set([...recordedVolumes(app, project.id), ...[...deployed.values()].flat()])]
      : []
    if (candidates.length)
      app.db.run('UPDATE projects SET delete_volumes = :v WHERE id = :id', {
        v: JSON.stringify(candidates),
        id: project.id,
      })
    const lookedAgain = new Set<string>()
    /**
     * The volumes to look at once more, each once: those kept on the way, and those recorded that no service gone in
     * this delete was deployed with. One kept for a service of the project that has gone since without mounting it in
     * its applied settings (only in its staged changes, say) is free now. `skip`: volumes left alone this time.
     */
    const toLookAgain = (skip: ReadonlySet<string> = new Set()): string[] => {
      const again = candidates.filter((v) => {
        const o = volumes.get(v)
        return !lookedAgain.has(v) && !skip.has(v) && (!o || !!o.kept)
      })
      for (const v of again) lookedAgain.add(v)
      return again
    }

    const deleted: string[] = []
    const goneIds = new Set<string>()
    let failure: { slug: string; why: string } | null = null
    const tried = new Set<string>()
    for (;;) {
      // read afresh each time: a service staged in the project meanwhile (another tab) goes too
      const next = app.db.get<{ id: string; slug: string }>(
        'SELECT id, slug FROM services WHERE project_id = :p ORDER BY position, created_at LIMIT 1',
        { p: project.id },
      )
      if (!next) {
        // every service is gone: the last look at the volumes, before the row (and the record) goes; then the check
        // for a service again, as one may have been staged meanwhile
        const again = toLookAgain()
        if (!again.length) break
        await removeUnused(again)
        continue
      }
      if (tried.has(next.id)) {
        failure = { slug: next.slug, why: 'it is still there after its delete' }
        break
      }
      tried.add(next.id)
      try {
        await app.engine.deleteService(next.id, false, opts.actor)
        deleted.push(next.slug)
        goneIds.add(next.id)
      } catch (err) {
        const why =
          err instanceof DockerUnavailableError
            ? `Docker is unavailable: ${err.message}`
            : dockerErrorMessage(err)
        failure = { slug: next.slug, why: redactUrls(why) }
        break
      }
      // its volumes now, not once every service is gone: see the top of this file
      if (opts.withVolumes) await removeUnused(deployed.get(next.id) ?? [])
    }
    // Right after the check above found no service left, with nothing awaited in between: a service staged from now
    // on finds the project gone (services.create), and the row cannot go while one is left (ON DELETE RESTRICT).
    if (!failure) {
      app.db.run('DELETE FROM projects WHERE id = :id', { id: project.id })
    } else {
      // Stopped halfway: one kept for a service gone before the failure is free now, and so is one a delete cut short
      // recorded that no service still here was deployed with. Those a service still here was deployed with are its
      // own, looked at when it goes: not now, where each would only read as kept for it, though this delete never
      // looked at it. The record stays for the retry.
      const stillThere = new Set([...deployed].flatMap(([id, vols]) => (goneIds.has(id) ? [] : vols)))
      await removeUnused(toLookAgain(stillThere))
    }
    const vols = reportVolumes(volumes.values())
    if (vols.failed.length)
      app.log.warn(
        { project: project.slug, failed: vols.failed },
        'volumes of the deleted project were not removed',
      )
    const volumeNote = opts.withVolumes ? volumesDetail(vols) : ''

    if (failure) {
      const left = app.db
        .all<{ slug: string }>(
          'SELECT slug FROM services WHERE project_id = :p ORDER BY position, created_at',
          {
            p: project.id,
          },
        )
        .map((s) => s.slug)
      audit(app.db, {
        actor: opts.actor,
        action: 'project.delete_failed',
        target: project.slug,
        detail: [
          `could not delete ${failure.slug}: ${failure.why}`,
          deleted.length ? `deleted ${deleted.join(', ')}` : '',
          volumeNote ? `volumes: ${volumeNote}` : '',
        ]
          .filter(Boolean)
          .join('; '),
        ip: opts.ip,
      })
      if (opts.withVolumes) app.bus.change({ kind: 'volumes' })
      throw new ProjectDeleteError(
        [
          `Could not delete the service ${failure.slug}: ${failure.why}`,
          `${deleted.length ? `Deleted ${names(deleted)}. ` : 'No service was deleted. '}Still there: ${names([...left, 'the project'])}. Delete the project again to go on.`,
          volumeNote ? `Volumes: ${volumeNote}.` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        'PRECONDITION_FAILED',
      )
    }

    audit(app.db, {
      actor: opts.actor,
      action: 'project.delete',
      target: project.slug,
      detail: [
        deleted.length ? `with its services ${deleted.join(', ')}` : '',
        opts.withVolumes ? ['with volumes', volumeNote].filter(Boolean).join(': ') : '',
      ]
        .filter(Boolean)
        .join('; '),
      ip: opts.ip,
    })
    app.bus.change({ kind: 'projects' })
    if (opts.withVolumes) app.bus.change({ kind: 'volumes' })
    // Under the network locks of its pair, which a recreate holds, and so does the resume of one at start, while it
    // reconnects containers this delete removes: that finishes or goes back first, and the marker it may leave (a
    // recreate that did not finish must not create the networks again at the next start) and the networks it may
    // create again are gone after this. Awaited, so a project created again with the same slug right after never
    // deploys onto a network on its way out.
    const pair = [projectNetwork(project.slug), projectNamesNetwork(project.slug)]
    await withNetworkLocks(pair, async () => {
      forgetNetworkRecreate(app, projectNetwork(project.slug))
      await removeProjectNetworks(app, project)
    })
    return {
      services: deleted,
      removedVolumes: vols.removed,
      keptVolumes: vols.kept,
      failedVolumes: vols.failed,
    }
  })
}

/** What deleting a project would delete, for its delete dialog. */
export interface ProjectDeletePreview {
  /**
   * Its services, in the order of its page; `busy` ones refuse the delete until they are done. So does one whose
   * applied settings cannot be read (`unreadable`: why), as deleteProject does: Space station cannot tell what such a
   * service uses (its volumes, say), and Engine.deleteService cannot read it either. The project page leaves it out.
   */
  services: { id: string; slug: string; name: string; busy: boolean; unreadable: string | null }[]
  /**
   * The volumes its services were deployed with that exist, each with why "Also delete its volumes" would keep it
   * (`used by other/db`, `not created by Space station`), or null when it would be removed with its folder.
   */
  volumes: { volume: string; keptBecause: string | null }[]
}

/**
 * The services a delete of the project would remove (and those whose settings cannot be read, which refuse it) and,
 * with its volumes, which volumes would go and which stay, by the rules deleteProject and removeUnusedVolumes follow:
 * the volumes its services were deployed with (and those a delete cut short recorded), kept while a service of
 * another project uses one, the volume or its folder as a host folder (core/usage.ts volumeUsers; or while a service's
 * settings cannot be read), and a same-named Docker volume this install did
 * not create (core/volume-list.ts: `taken`) is never removed. A volume that does not exist yet (`pending`) has nothing to remove and is left out. Without Docker
 * the list is from the services' settings alone.
 */
export async function projectDeletePreview(app: App, project: Project): Promise<ProjectDeletePreview> {
  const read = readServices(app, project.id)
  const services = read.flatMap((r) => (r.service ? [r.service] : []))
  // those a delete cut short recorded too: the next one looks at them (deleteProject)
  const candidates = [...new Set([...recordedVolumes(app, project.id), ...volumesDeployed(app, services)])]
  // what the delete would find once the project's own services are gone
  let found: Usage | null = null
  if (candidates.length)
    try {
      found = usage(app, { strict: true })
    } catch (err) {
      if (!(err instanceof UsageUnknownError)) throw err
    }
  // where Docker sees the volumes' folders, for a service with a host folder mount of one
  const host = candidates.length ? await hostDataDir(app).catch(() => null) : null
  const others = (volume: string): ResourceUse[] | null =>
    found &&
    volumeUsers(found, volume, host ? volumeFolders(app, host, volume) : []).filter(
      (u) => u.projectId !== project.id,
    )
  let rows: Map<string, VolumeRow> | null = null
  if (candidates.length)
    try {
      rows = new Map((await listVolumes(app)).map((r) => [r.volume, r]))
    } catch {
      // Docker is unavailable: what the settings say is all there is to show (the delete needs Docker anyway)
    }
  return {
    services: read.map((r) => ({
      id: r.id,
      slug: r.slug,
      name: r.name,
      busy: app.engine.busy(r.id),
      unreadable: r.error,
    })),
    volumes: candidates.flatMap((volume) => {
      const row = rows?.get(volume)
      if (rows && (!row || row.state === 'pending')) return []
      const keptBecause =
        volumeKeptBecause(others(volume)) ?? (row?.state === 'taken' ? 'not created by Space station' : null)
      return [{ volume, keptBecause }]
    }),
  }
}
