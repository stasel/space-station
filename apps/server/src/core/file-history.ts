/**
 * The history of the files edited on the Files page: for each file, what it held before a save and what the save
 * wrote, newest first, so a change can be read again, compared and taken back (engine/file-saves.ts keeps them, the
 * `files.*` procedures show them). A file is named by its volume and its path in it.
 *
 * The content is the file's text, sealed with the master key like a secret variable: config files hold passwords,
 * and a copy of the database alone must not give them away. Only text has a history, as only text is edited.
 *
 * It is kept small: FILE_VERSIONS_KEEP versions a file, and FILE_HISTORY_MAX_BYTES of content over all files, the
 * oldest going first. A file's history moves with it when the Files page renames it and goes when the page deletes
 * it or the volume is deleted (Engine.removeVolume). What happens to a file outside Space station is not seen here:
 * the next save finds what the file holds then, and keeps it as a `found` version.
 */
import { FILE_VERSIONS_KEEP, type FileVersion, type FileVersionKind } from '@space-station/shared'
import type { App } from '#/app.ts'
import { now } from '#/db/sqlite.ts'

/** Bytes of content the history keeps over all files: beyond it the oldest versions go, whatever file they are of. */
export const FILE_HISTORY_MAX_BYTES = 64 * 1024 * 1024

interface VersionRow {
  id: number
  at: number
  kind: string
  actor: string
  sha256: string
  size: number
}

const COLUMNS = 'id, at, kind, actor, sha256, size'

const toVersion = (r: VersionRow): FileVersion => ({
  id: r.id,
  at: r.at,
  kind: r.kind === 'found' ? 'found' : 'saved',
  actor: r.actor,
  sha256: r.sha256,
  size: r.size,
})

/** Whether `path` is the file or folder `:p`, or inside it: no LIKE, whose wildcards a path may hold. */
const AT_OR_UNDER = `(path = :p OR substr(path, 1, length(:p) + 1) = :p || '/')`

/**
 * Keeps a version of a file and returns its id. `bytes` must be text (UTF-8), which is all the Files page edits.
 * Versions beyond what the history keeps go, the oldest first, never the one just kept.
 */
export function keepVersion(
  app: App,
  v: {
    volume: string
    path: string
    kind: FileVersionKind
    actor: string
    bytes: Buffer
    sha256: string
    /** For tests: the bytes of content kept over all files. */
    maxBytes?: number
  },
): number {
  const text = v.bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(v.bytes)) throw new Error('Only text files have a history')
  return app.db.tx(() => {
    const id = app.db.run(
      `INSERT INTO file_versions (volume, path, at, kind, actor, sha256, size, content)
       VALUES (:volume, :path, :at, :kind, :actor, :sha256, :size, :content)`,
      {
        volume: v.volume,
        path: v.path,
        at: now(),
        kind: v.kind,
        actor: v.actor,
        sha256: v.sha256,
        size: v.bytes.length,
        content: app.box.seal(text),
      },
    ).lastInsertRowid
    app.db.run(
      `DELETE FROM file_versions WHERE volume = :volume AND path = :path AND id NOT IN (
         SELECT id FROM file_versions WHERE volume = :volume AND path = :path ORDER BY id DESC LIMIT :keep)`,
      { volume: v.volume, path: v.path, keep: FILE_VERSIONS_KEEP },
    )
    const max = v.maxBytes ?? FILE_HISTORY_MAX_BYTES
    let total = app.db.get<{ n: number }>('SELECT COALESCE(SUM(size), 0) AS n FROM file_versions')?.n ?? 0
    while (total > max) {
      const oldest = app.db.all<{ id: number; size: number }>(
        'SELECT id, size FROM file_versions WHERE id <> :id ORDER BY id LIMIT 20',
        { id },
      )
      if (!oldest.length) break
      for (const row of oldest) {
        if (total <= max) break
        app.db.run('DELETE FROM file_versions WHERE id = :id', { id: row.id })
        total -= row.size
      }
    }
    return id
  })
}

/** The versions of a file, newest first. */
export function listVersions(app: App, volume: string, path: string): FileVersion[] {
  return app.db
    .all<VersionRow>(
      `SELECT ${COLUMNS} FROM file_versions WHERE volume = :volume AND path = :path ORDER BY id DESC`,
      { volume, path },
    )
    .map(toVersion)
}

/** The newest version of a file; null when it has no history. */
export function latestVersion(app: App, volume: string, path: string): FileVersion | null {
  const r = app.db.get<VersionRow>(
    `SELECT ${COLUMNS} FROM file_versions WHERE volume = :volume AND path = :path ORDER BY id DESC LIMIT 1`,
    { volume, path },
  )
  return r ? toVersion(r) : null
}

/** A version of a file with its content; null when the file has no such version (any more). */
export function versionContent(
  app: App,
  volume: string,
  path: string,
  id: number,
): { version: FileVersion; bytes: Buffer } | null {
  const r = app.db.get<VersionRow & { content: string }>(
    `SELECT ${COLUMNS}, content FROM file_versions WHERE id = :id AND volume = :volume AND path = :path`,
    { id, volume, path },
  )
  return r ? { version: toVersion(r), bytes: Buffer.from(app.box.open(r.content), 'utf8') } : null
}

/**
 * A file or folder was renamed: its history, and that of every file in it, goes by the new path. What the new path
 * had of history was of something that is no longer there, and goes.
 */
export function moveVersions(app: App, volume: string, from: string, to: string): void {
  app.db.tx(() => {
    dropVersions(app, volume, to)
    app.db.run(
      `UPDATE file_versions SET path = :to || substr(path, length(:p) + 1) WHERE volume = :volume AND ${AT_OR_UNDER}`,
      { volume, p: from, to },
    )
  })
}

/**
 * Drops the history of a file, or of a folder with every file in it; without a path, of the whole volume. Returns how
 * many versions went.
 */
export function dropVersions(app: App, volume: string, path?: string): number {
  if (path === undefined || path === '')
    return app.db.run('DELETE FROM file_versions WHERE volume = :volume', { volume }).changes
  return app.db.run(`DELETE FROM file_versions WHERE volume = :volume AND ${AT_OR_UNDER}`, {
    volume,
    p: path,
  }).changes
}
