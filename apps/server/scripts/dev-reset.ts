/**
 * Development only: removes every Docker object of this checkout's dev instance (service containers, Caddy, volumes,
 * built images, networks: everything labelled with its instance id), so the next `npm run dev` starts clean.
 *
 *   npm run dev:reset                    lists what would be removed
 *   npm run dev:reset -- --yes           removes it
 *   npm run dev:reset -- --yes --data    also deletes the dev data folder (database, master key, logs)
 *
 * Objects without this instance's label (anything you created yourself, other panels, the shared Caddy DNS image)
 * are never touched, nor are containers you started from an image the panel built (they carry its labels, with role
 * image). When something cannot be removed, the data folder is kept, so a run after you freed it still finds it.
 */
import { existsSync, rmSync } from 'node:fs'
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
for (const v of volumes) await attempt(`volume ${v.Name}`, () => docker.getVolume(v.Name).remove())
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
