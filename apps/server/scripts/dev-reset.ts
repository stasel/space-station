/**
 * Development only: removes every Docker object of this checkout's dev instance (service containers, Caddy, volumes,
 * built images, networks: everything labelled with its instance id) and the volumes' folders in its data folder
 * (`volumes/<name>`), so the next `npm run dev` starts clean.
 *
 *   npm run dev:reset                    lists what would be removed
 *   npm run dev:reset -- --yes           removes it
 *   npm run dev:reset -- --yes --data    also deletes the dev data folder (database, master key, logs)
 *
 * Objects without this instance's label (anything you created yourself, other panels, the shared Caddy DNS image)
 * are never touched, nor are containers you started from an image the panel built (they carry its labels, with role
 * image), nor folders outside its own data folder. A volume's folder stays when its Docker volume could not be
 * removed, and so do files in it that containers wrote as root when SPACE_STATION_HOST_DATA_DIR says Docker sees the
 * data folder under another path (the helper that removes them as root would mount another folder). When something
 * cannot be removed, the data folder is kept, so a run after you freed it still finds it.
 */
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const args = new Set(process.argv.slice(2))
const yes = args.has('--yes')
const wipeData = args.has('--data')

// the same environment as `npm run dev` (node --env-file-if-exists=.env in apps/server), loaded before the
// modules that read it at import time
const envFile = fileURLToPath(new URL('../.env', import.meta.url))
if (existsSync(envFile)) process.loadEnvFile(envFile)

const { loadConfig } = await import('#/config.ts')
const { connectDocker, dockerErrorMessage } = await import('#/docker/client.ts')
const { instanceFilter, isOurs, LABEL } = await import('#/docker/labels.ts')
const { removeLocalFolder, rootHelperProblem } = await import('#/docker/folder-helper.ts')
const { DELETING_PREFIX, VOLUMES_FOLDER } = await import('#/core/volume-storage.ts')

const cfg = loadConfig()
if (cfg.production || resolve(cfg.dataDir) === '/data') {
  console.error('dev:reset is for development checkouts only (NODE_ENV=production or /data in use).')
  process.exit(1)
}

// a running dev panel would recreate what this removes
try {
  const res = await fetch(`http://127.0.0.1:${cfg.port}/api/health`, {
    headers: { host: 'localhost' },
    signal: AbortSignal.timeout(1000),
  })
  if (res.ok) {
    console.error(`The dev instance is running on port ${cfg.port}. Stop \`npm run dev\` first.`)
    process.exit(1)
  }
} catch {
  // not running: good
}

const dbFile = join(cfg.dataDir, 'space-station.db')
if (!existsSync(dbFile)) {
  console.log(`No dev database at ${dbFile}: nothing to reset.`)
  process.exit(0)
}
const db = new DatabaseSync(dbFile, { readOnly: true })
const row = db.prepare("SELECT value FROM settings WHERE key = 'instanceId'").get() as
  | { value: string }
  | undefined
db.close()
if (!row) {
  console.log('The dev database has no instance id yet, so Space station created no Docker objects.')
  process.exit(0)
}
const instanceId = JSON.parse(row.value) as string

let conn: Awaited<ReturnType<typeof connectDocker>>
try {
  conn = await connectDocker(cfg.dockerHost)
} catch (err) {
  console.error(`Cannot reach Docker: ${dockerErrorMessage(err)}`)
  process.exit(1)
}
const { docker } = conn
const filters = instanceFilter(instanceId)
/** The roles the panel gives the containers it creates; a container inherits role image from a built image. */
const CONTAINER_ROLES = new Set(['service', 'probe', 'caddy'])
const labelled = (await docker.listContainers({ all: true, filters })).filter((c) =>
  isOurs(c.Labels, instanceId),
)
const containers = labelled.filter((c) => CONTAINER_ROLES.has(c.Labels[LABEL.role] ?? ''))
const notOurs = labelled.filter((c) => !CONTAINER_ROLES.has(c.Labels[LABEL.role] ?? ''))
const volumes = ((await docker.listVolumes({ filters })).Volumes ?? []).filter((v) =>
  isOurs(v.Labels, instanceId),
)
const images = (await docker.listImages({ filters })).filter((i) => isOurs(i.Labels, instanceId))
const networks = (await docker.listNetworks({ filters })).filter((n) => isOurs(n.Labels, instanceId))
// the volumes' folders of this instance: in its own data folder, and nowhere else (Space station never makes one
// elsewhere), with the folders of deleted volumes whose removal did not finish. Other names starting with a dot are
// not volumes (the storage check's file).
const volumesDir = join(cfg.dataDir, VOLUMES_FOLDER)
const folders = existsSync(volumesDir)
  ? readdirSync(volumesDir)
      .filter((name) => !name.startsWith('.') || name.startsWith(DELETING_PREFIX))
      .sort()
  : []

console.log(`Dev instance ${instanceId} on ${conn.endpoint}:`)
const show = (title: string, names: string[]) => {
  console.log(`  ${title}: ${names.length ? '' : 'none'}`)
  for (const n of names) console.log(`    ${n}`)
}
const containerName = (c: (typeof labelled)[number]) => c.Names[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12)
show(
  'containers',
  containers.map((c) => `${containerName(c)} (${c.State})`),
)
if (notOurs.length)
  show(
    'kept, started from an image Space station built but not created by it',
    notOurs.map((c) => `${containerName(c)} (${c.State})`),
  )
show(
  'volumes',
  volumes.map((v) => (v.Labels?.[LABEL.role] === 'caddy' ? `${v.Name} (proxy certificates)` : v.Name)),
)
show(
  'images',
  images.map((i) => i.RepoTags?.[0] ?? i.Id.slice(7, 19)),
)
show(
  'networks',
  networks.map((n) => n.Name),
)
show(`volume folders in ${volumesDir}`, folders)
if (wipeData) console.log(`  data folder: ${cfg.dataDir} (database, master key, deployment logs)`)

if (!yes) {
  console.log('\nNothing was removed. Run `npm run dev:reset -- --yes` to remove these.')
  process.exit(0)
}

const failed: string[] = []
const attempt = async (what: string, fn: () => Promise<unknown>) => {
  try {
    await fn()
  } catch (err) {
    failed.push(what)
    console.error(`  could not remove ${what}: ${dockerErrorMessage(err)}`)
  }
}
for (const c of containers)
  await attempt(`container ${containerName(c)}`, () => docker.getContainer(c.Id).remove({ force: true }))
// files containers wrote as root go through a root helper that mounts the folder by this path: only when Docker sees
// the data folder here too (SPACE_STATION_HOST_DATA_DIR names another path for it when it does not)
const noRootHelper = rootHelperProblem(cfg.dataDir, cfg.hostDataDir)
/** Volumes (by the name mounts use) whose Docker volume is still there: their folders stay with them. */
const keptVolumes = new Set<string>()
for (const v of volumes)
  await attempt(`volume ${v.Name}`, () =>
    docker
      .getVolume(v.Name)
      .remove()
      .catch((err: unknown) => {
        keptVolumes.add(v.Labels?.[LABEL.volume] ?? '')
        throw err
      }),
  )
for (const name of folders) {
  if (keptVolumes.has(name)) {
    failed.push(`volume folder ${name}`)
    console.error(`  kept the folder of volume ${name}: its Docker volume is still there`)
    continue
  }
  await attempt(`volume folder ${name}`, () =>
    removeLocalFolder(docker, instanceId, join(volumesDir, name), undefined, { noRootHelper }),
  )
}
for (const i of images) await attempt(`image ${i.Id}`, () => docker.getImage(i.Id).remove({ force: true }))
for (const n of networks) await attempt(`network ${n.Name}`, () => docker.getNetwork(n.Id).remove())

if (failed.length) {
  console.error(`\nNot removed: ${failed.join(', ')}.`)
  if (wipeData)
    // the instance id lives only in the database: without it nothing could find (or adopt) what is left
    console.error(
      `Kept ${cfg.dataDir}, so dev:reset can still find these. Remove what holds them (your own containers on the network or using the volume, say) and run it again.`,
    )
  console.log(`\nDone, with ${failed.length} errors.`)
  process.exit(1)
}
if (wipeData) {
  rmSync(cfg.dataDir, { recursive: true, force: true })
  console.log(`Deleted ${cfg.dataDir}. The next start creates a new database, master key and setup token.`)
}
console.log('\nDone.')
process.exit(0)
