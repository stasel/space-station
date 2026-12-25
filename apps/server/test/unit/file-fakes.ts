/**
 * What the unit tests of the Files page's server side share (file-saves.test.ts, files-api.test.ts): a store that
 * keeps the files of volumes in memory, and a throwaway Space station around it, with a database, a project `shop`
 * and an engine that only says which status a test gave a service.
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultSpec,
  FILE_EDIT_MAX,
  type FileEntry,
  fileParent,
  type ServiceSpec,
  type ServiceStatus,
  sortFileEntries,
} from '@space-station/shared'
import type { App } from '#/app.ts'
import { Bus, type Change } from '#/bus.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import {
  type FileRead,
  type FileStat,
  type FileWritten,
  type FolderList,
  sha256Of,
  VolumeFileError,
  type VolumeFileStore,
} from '#/docker/volume-files.ts'
import { FileSaves } from '#/engine/file-saves.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => quiet }

const stat = (kind: FileStat['kind'], size: number): FileStat => ({
  kind,
  size,
  modifiedAt: 1_700_000_000_000,
  mode: kind === 'folder' ? '755' : '644',
  uid: 0,
  gid: 0,
})
const gone = (path: string) => new VolumeFileError('not-found', `${path} is not there any more`)

/** The files of volumes, kept in memory: what the Docker store does to a folder, without Docker. */
export class MemoryFiles implements VolumeFileStore {
  /** By `volume:path`. */
  readonly files = new Map<string, Buffer>()
  readonly folders = new Set<string>()
  /** Every write, as `volume:path`, in order. */
  readonly writes: string[] = []
  /** Thrown by the next write, once: a disk that is full. */
  failWrite: Error | null = null

  /** Puts a file there as something other than the Files page would (the app, a shell); returns its SHA-256. */
  put(volume: string, path: string, content: string | Buffer): string {
    const bytes = Buffer.from(content)
    for (let folder = fileParent(path); folder !== ''; folder = fileParent(folder))
      this.folders.add(`${volume}:${folder}`)
    this.files.set(`${volume}:${path}`, bytes)
    return sha256Of(bytes)
  }

  text(volume: string, path: string): string | null {
    return this.files.get(`${volume}:${path}`)?.toString('utf8') ?? null
  }

  #has(key: string): boolean {
    return this.files.has(key) || this.folders.has(key)
  }

  async list(volume: string, path: string): Promise<FolderList> {
    if (path !== '' && !this.folders.has(`${volume}:${path}`)) throw gone(path)
    const prefix = path === '' ? `${volume}:` : `${volume}:${path}/`
    const inFolder = (key: string) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/')
    const entries: FileEntry[] = [
      ...[...this.folders]
        .filter(inFolder)
        .map((k) => ({ name: k.slice(prefix.length), ...stat('folder', 0) })),
      ...[...this.files]
        .filter(([k]) => inFolder(k))
        .map(([k, bytes]) => ({ name: k.slice(prefix.length), ...stat('file', bytes.length) })),
    ]
    return { path, entries: sortFileEntries(entries), truncated: false, hidden: 0 }
  }

  async read(volume: string, path: string): Promise<FileRead> {
    const key = `${volume}:${path}`
    const bytes = this.files.get(key)
    if (bytes) {
      const small = bytes.length <= FILE_EDIT_MAX
      return {
        path,
        stat: stat('file', bytes.length),
        bytes: small ? bytes : null,
        sha256: small ? sha256Of(bytes) : null,
      }
    }
    if (this.folders.has(key)) return { path, stat: stat('folder', 0), bytes: null, sha256: null }
    throw gone(path)
  }

  async write(volume: string, path: string, bytes: Buffer, expect: string): Promise<FileWritten> {
    const failure = this.failWrite
    this.failWrite = null
    if (failure) throw failure
    const key = `${volume}:${path}`
    const folder = fileParent(path)
    if (folder !== '' && !this.folders.has(`${volume}:${folder}`)) throw gone(folder)
    const now = this.files.get(key)
    if (expect === 'new') {
      if (this.#has(key)) throw new VolumeFileError('exists', `${path} exists already`)
    } else if (!now) throw gone(path)
    else if (sha256Of(now) !== expect)
      throw new VolumeFileError('changed', `${path} changed on the server since it was opened`)
    this.files.set(key, Buffer.from(bytes))
    this.writes.push(key)
    return { stat: stat('file', bytes.length), sha256: sha256Of(bytes) }
  }

  async createFolder(volume: string, path: string): Promise<void> {
    const key = `${volume}:${path}`
    if (this.#has(key)) throw new VolumeFileError('exists', `${path} exists already`)
    this.folders.add(key)
  }

  async rename(volume: string, from: string, to: string): Promise<void> {
    const a = `${volume}:${from}`
    const b = `${volume}:${to}`
    if (!this.#has(a)) throw gone(from)
    if (this.#has(b)) throw new VolumeFileError('exists', `${to} exists already`)
    const moved = (key: string) => (key === a ? b : key.startsWith(`${a}/`) ? b + key.slice(a.length) : null)
    for (const [key, bytes] of [...this.files]) {
      const next = moved(key)
      if (next === null) continue
      this.files.delete(key)
      this.files.set(next, bytes)
    }
    for (const key of [...this.folders]) {
      const next = moved(key)
      if (next === null) continue
      this.folders.delete(key)
      this.folders.add(next)
    }
  }

  async remove(volume: string, path: string): Promise<void> {
    const key = `${volume}:${path}`
    if (!this.#has(key)) throw gone(path)
    for (const k of [...this.files.keys()]) if (k === key || k.startsWith(`${key}/`)) this.files.delete(k)
    for (const k of [...this.folders]) if (k === key || k.startsWith(`${key}/`)) this.folders.delete(k)
  }

  async count(volume: string, path: string): Promise<{ entries: number; more: boolean }> {
    const under = `${volume}:${path}/`
    const entries = [...this.files.keys(), ...this.folders].filter((k) => k.startsWith(under)).length
    return { entries, more: false }
  }

  async close(): Promise<void> {}
}

/** The engine as the Files page's server side uses it: the statuses a test sets. */
export class FakeEngine {
  /** By service id; a service not listed is online. */
  readonly statuses = new Map<string, ServiceStatus>()

  status(svc: { id: string }): { status: ServiceStatus } {
    return { status: this.statuses.get(svc.id) ?? 'online' }
  }
}

/** A spec that mounts volumes at `/<volume>`, and host folders at `/host<n>`. */
export const mounting = (volumes: string[], hostFolders: string[] = []): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'nginx:alpine' }),
  mounts: [
    ...volumes.map((v) => ({ type: 'volume' as const, volume: v, target: `/${v}`, readOnly: false })),
    ...hostFolders.map((source, i) => ({
      type: 'bind' as const,
      source,
      target: `/host${i}`,
      readOnly: true,
    })),
  ],
})

/** Where the fake Space station's Docker sees its data folder (SPACE_STATION_HOST_DATA_DIR). */
export const HOST_DATA_DIR = '/srv/space-station'

/**
 * A throwaway Space station for the Files page's server side. Call the function it returns under `close` when the
 * test is over.
 */
export function filesApp() {
  const dir = mkdtempSync(join(tmpdir(), 'panel-files-'))
  migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
  const db = new Db(join(dir, 'space-station.db'))
  const files = new MemoryFiles()
  const engine = new FakeEngine()
  const bus = new Bus()
  const changes: Change[] = []
  bus.onChange((c) => changes.push(c))
  const settings = new Settings(db)
  const app = {
    cfg: { dataDir: dir, hostDataDir: HOST_DATA_DIR },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus,
    settings,
    instanceId: settings.get('instanceId'),
    files,
    engine,
  } as unknown as App
  const saves = new FileSaves(app)
  ;(app as { fileSaves: FileSaves }).fileSaves = saves
  db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', 1, 1)`,
  )
  const api = appRouter.createCaller({
    app,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '10.0.0.9',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  } as never)

  let created = 0
  /**
   * A service of the project shop and its id. `spec`: its applied settings; `live`: what its running deployment
   * was deployed with (the applied settings unless given, none for `null`); `draft`: its staged changes.
   */
  function service(
    slug: string,
    o: { spec?: ServiceSpec; live?: ServiceSpec | null; draft?: ServiceSpec } = {},
  ): string {
    const id = `svc_${slug.padEnd(10, '0')}`
    const t = ++created
    db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, draft, created_at, updated_at)
       VALUES (:id, 'prj_shop', :slug, :slug, :spec, :draft, :t, :t)`,
      {
        id,
        slug,
        spec: o.spec ? storeSpec(app.box, o.spec) : null,
        draft: o.draft ? storeSpec(app.box, o.draft) : null,
        t,
      },
    )
    const live = o.live === undefined ? o.spec : o.live
    if (live) {
      db.run(
        `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, container_name, created_at)
         VALUES (:id, :s, 1, 'active', 'apply', :spec, :c, :t)`,
        { id: `dep_${slug}`, s: id, spec: storeSpec(app.box, live), c: `shop-${slug}-1`, t },
      )
      db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: `dep_${slug}`, s: id })
    }
    return id
  }

  return {
    app,
    api,
    db,
    files,
    engine,
    saves,
    changes,
    service,
    /** Who asks, as the API passes it on. */
    by: { actor: 'admin', ip: '10.0.0.9' },
    async close() {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
export type FilesApp = ReturnType<typeof filesApp>
