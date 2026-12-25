/**
 * Changes to the files of a volume from the Files page (trpc/routers/files.ts): a save, a new file or folder, a
 * rename and a delete. Each is audited (the path and the sizes, never the content) and told to the pages (`files` on
 * the bus), and a save keeps the file's history (core/file-history.ts).
 *
 * A save writes the file and nothing else: the services that read it are the user's to restart, once every file of a
 * change is saved. What keeps a save safe:
 * - one change of a volume's files at a time (a lock per volume);
 * - the content a save replaces is in the file's history before the write, so it survives a write that fails halfway;
 * - a save names the content it replaces (`expect`), so a file that changed since the editor opened it is never
 *   written over unseen.
 */
import {
  cleanAbsPath,
  decodeFileText,
  FILE_EDIT_MAX,
  isInFolder,
  type Mount,
  type ServiceStatus,
} from '@space-station/shared'
import type { App } from '#/app.ts'
import { liveDeployment } from '#/core/domains.ts'
import { mountResolver } from '#/core/env.ts'
import { dropVersions, keepVersion, latestVersion, moveVersions } from '#/core/file-history.ts'
import { getService } from '#/core/records.ts'
import { usage, volumeUsers } from '#/core/usage.ts'
import { hostDataDir, volumeFolders } from '#/core/volume-storage.ts'
import { audit } from '#/db/audit.ts'
import { type FileStat, sha256Of, VolumeFileError } from '#/docker/volume-files.ts'
import { KeyedMutex } from './locks.ts'

/** Where a service's container has a volume, or a folder in it. */
export interface FileMount {
  /** The path in the container. */
  target: string
  readOnly: boolean
  /** The folder of the volume that is mounted there: empty for the volume's own, a path in it for a host folder mount. */
  from: string
}

/** A service that uses a volume, as the Files page names it. */
export interface FileService {
  serviceId: string
  projectId: string
  projectSlug: string
  serviceSlug: string
  /** `project/service`. */
  label: string
  status: ServiceStatus
  /**
   * Where its container has the volume: by its running deployment when it has one, else by its settings (which a
   * deploy has yet to give it).
   */
  mounts: FileMount[]
}

/** What a save answers with. */
export interface FileSaved {
  /** The path of the file written: the one asked for, or where a link there leads. */
  path: string
  sha256: string
  stat: FileStat
}

/** A change the Files page asked for, with who asked. */
interface Asked {
  volume: string
  actor: string
  ip: string
}

export class FileSaves {
  readonly #app: App
  /** One change of a volume's files at a time. */
  readonly #locks = new KeyedMutex()

  constructor(app: App) {
    this.#app = app
  }

  /**
   * The services that use a volume, in the order they were created: those whose settings, staged changes or running
   * deployment mount it, or mount its folder or one in it as a host folder (core/usage.ts volumeUsers).
   */
  async services(volume: string): Promise<FileService[]> {
    const app = this.#app
    // where Docker sees the folder, for the host folder mounts of it; unknown, only the volume's mounts are told
    const host = await hostDataDir(app).catch(() => null)
    const folders = host ? volumeFolders(app, host, volume) : []
    const resolve = mountResolver(app)
    /** The mounts of a list that are of this volume. */
    const ofVolume = (mounts: readonly Mount[]): FileMount[] =>
      mounts.flatMap((m): FileMount[] => {
        if (m.type === 'volume')
          return m.volume === volume ? [{ target: m.target, readOnly: m.readOnly, from: '' }] : []
        const source = cleanAbsPath(m.source)
        const folder = folders.find((f) => isInFolder(source, f))
        if (folder === undefined) return []
        return [
          { target: m.target, readOnly: m.readOnly, from: source.slice(cleanAbsPath(folder).length + 1) },
        ]
      })
    return volumeUsers(usage(app), volume, folders).flatMap((use): FileService[] => {
      const svc = getService(app, use.serviceId)
      if (!svc) return []
      let live: FileMount[] = []
      try {
        const deployment = liveDeployment(app, svc)
        live = deployment ? ofVolume(deployment.spec.mounts) : []
      } catch {
        // a deployment that cannot be read: its settings say where the volume is meant to be
      }
      return [
        {
          serviceId: svc.id,
          projectId: svc.projectId,
          projectSlug: use.projectSlug,
          serviceSlug: use.serviceSlug,
          label: use.label,
          status: app.engine.status(svc).status,
          mounts: live.length ? live : ofVolume(resolve(svc, svc.draft ?? svc.spec, true)?.mounts ?? []),
        },
      ]
    })
  }

  /**
   * Saves a text file that is there: `bytes` in place of the content with the SHA-256 `expect`, which is what the
   * editor opened. Refused when the file holds something else by now (`changed`), is no text file, or would not
   * change.
   */
  async save(asked: Asked & { path: string; bytes: Buffer; expect: string }): Promise<FileSaved> {
    const app = this.#app
    const { volume, actor } = asked
    if (asked.bytes.length > FILE_EDIT_MAX)
      throw new VolumeFileError('refused', `A file the editor saves is at most ${FILE_EDIT_MAX / 1024} KB`)
    return this.#locks.run(volume, async () => {
      const current = await app.files.read(volume, asked.path)
      // a link opens the file it leads to: that file is the one saved, and the one with a history
      const path = current.path
      if (current.stat.kind !== 'file') throw new VolumeFileError('wrong-kind', `${path} is not a file`)
      if (current.bytes === null || current.sha256 === null || decodeFileText(current.bytes) === null)
        throw new VolumeFileError('refused', `${path} is not a text file the editor can save`)
      if (current.sha256 !== asked.expect)
        throw new VolumeFileError('changed', `${path} changed on the server since it was opened`)
      if (sha256Of(asked.bytes) === current.sha256)
        throw new VolumeFileError('refused', `${path} holds this text already`)
      const before = { bytes: current.bytes, sha256: current.sha256 }
      // What is there goes into the history first: written by the app or in a shell, it is in no other place. Not
      // when its newest version is it, nor when it is empty (a file just made): there is nothing to take back
      if (before.bytes.length > 0 && latestVersion(app, volume, path)?.sha256 !== before.sha256)
        keepVersion(app, { volume, path, kind: 'found', actor: '', ...before })
      let written: { stat: FileStat; sha256: string }
      try {
        written = await app.files.write(volume, path, asked.bytes, before.sha256)
      } catch (err) {
        if (err instanceof VolumeFileError && err.code === 'damaged')
          throw new VolumeFileError(
            'damaged',
            `${err.message}. What it held before the save is the newest version in its history`,
          )
        throw err
      }
      keepVersion(app, { volume, path, kind: 'saved', actor, bytes: asked.bytes, sha256: written.sha256 })
      this.#done(asked, 'file.save', path, `${before.bytes.length} to ${asked.bytes.length} bytes`)
      return { path, sha256: written.sha256, stat: written.stat }
    })
  }

  /** Makes an empty file, with its folder's owner: the editor then opens it like any other. */
  async createFile(asked: Asked & { path: string }): Promise<void> {
    await this.#locks.run(asked.volume, async () => {
      await this.#app.files.write(asked.volume, asked.path, Buffer.alloc(0), 'new')
      // what a file of this name had of history was of one that is gone
      dropVersions(this.#app, asked.volume, asked.path)
      this.#done(asked, 'file.create', asked.path)
    })
  }

  async createFolder(asked: Asked & { path: string }): Promise<void> {
    await this.#locks.run(asked.volume, async () => {
      await this.#app.files.createFolder(asked.volume, asked.path)
      dropVersions(this.#app, asked.volume, asked.path)
      this.#done(asked, 'file.create', asked.path, 'a folder')
    })
  }

  /** Renames or moves a file or folder; its history, and that of the files in it, goes with it. */
  async rename(asked: Asked & { from: string; to: string }): Promise<void> {
    await this.#locks.run(asked.volume, async () => {
      await this.#app.files.rename(asked.volume, asked.from, asked.to)
      moveVersions(this.#app, asked.volume, asked.from, asked.to)
      this.#done(asked, 'file.rename', asked.from, `to ${asked.to}`)
    })
  }

  /** Deletes a file, a link or a folder with everything in it, and the history of what went. */
  async remove(asked: Asked & { path: string }): Promise<void> {
    await this.#locks.run(asked.volume, async () => {
      // counted before it goes: the audit log says how much a folder held
      const { entries, more } = await this.#app.files.count(asked.volume, asked.path)
      try {
        await this.#app.files.remove(asked.volume, asked.path)
      } finally {
        // also when only part of a folder went: what is left is listed again
        this.#app.bus.change({ kind: 'files', volume: asked.volume })
      }
      dropVersions(this.#app, asked.volume, asked.path)
      this.#done(
        asked,
        'file.delete',
        asked.path,
        entries ? `with ${more ? 'more than ' : ''}${entries} files and folders in it` : undefined,
      )
    })
  }

  /** Audits a change and tells the pages. */
  #done(asked: Asked, action: string, path: string, detail?: string): void {
    audit(this.#app.db, {
      actor: asked.actor,
      action,
      target: `${asked.volume}:${path}`,
      detail,
      ip: asked.ip,
    })
    this.#app.bus.change({ kind: 'files', volume: asked.volume })
  }
}
