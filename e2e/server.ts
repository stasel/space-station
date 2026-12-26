/**
 * The throwaway panel the end-to-end tests drive; playwright.config.ts starts it as its web server. It boots like
 * the Docker test harness: its own temp data dir, Docker prefix and instance id, a fixed setup token, and the built
 * web app (run `npm run build` first; `npm run test:e2e` does). Its managed Caddy gets two free ports, which the state
 * file records for the specs; the DNS providers' APIs are answered in-process, refusing every token, and so is Docker
 * Hub's registry API, which the update checks ask (REGISTRY_FILE says what it answers). The server's load and disks are
 * fixed numbers, unless HOST_FILE gives others.
 *
 * On SIGTERM or SIGINT it removes every Docker object labelled with its instance id and its data dir. It also writes
 * a state file, so the global teardown can clean up if it was killed outright, and so can the next start.
 *
 *   node e2e/server.ts
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type Docker from 'dockerode'
import {
  DATA_DIR_PREFIX,
  DOCKER_PREFIX,
  type FakeRegistry,
  freePort,
  HOST_FILE,
  PORT,
  REGISTRY_FILE,
  SETUP_TOKEN,
} from './fixtures.ts'
import { type InstanceState, readState, removeInstance, removeState, writeState } from './instance.ts'

function canListen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const srv = createServer()
    srv.once('error', () => done(false))
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => srv.close(() => done(true)))
  })
}

/** When a file under `dir` last changed. */
function newestChange(dir: string): number {
  let newest = 0
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true }))
    if (e.isFile())
      newest = Math.max(newest, statSync(join(e.parentPath, e.name), { throwIfNoEntry: false })?.mtimeMs ?? 0)
  return newest
}

const webDist = fileURLToPath(new URL('../apps/web/dist', import.meta.url))
const builtAt = statSync(join(webDist, 'index.html'), { throwIfNoEntry: false })?.mtimeMs
if (builtAt === undefined) {
  console.error(`No built web app in ${webDist}. Run \`npm run build\` first (\`npm run test:e2e\` does).`)
  process.exit(1)
}
// `npx playwright test` on its own does not build: say so when the build is older than what it is built from
const sources = ['../apps/web/src', '../packages/shared/src'].map((p) =>
  fileURLToPath(new URL(p, import.meta.url)),
)
if (Math.max(...sources.map(newestChange)) > builtAt)
  console.warn(
    `The web app in ${webDist} is older than its sources, so the tests see the last build. Run \`npm run build\` first (\`npm run test:e2e\` does).`,
  )

if (!(await canListen(PORT))) {
  console.error(
    `Port ${PORT} is already in use. Stop what listens there (an e2e panel from another run?) and try again.`,
  )
  process.exit(1)
}

// naming.ts reads the prefix when it is first imported, so it is set before the panel's modules load (removeInstance
// below loads some of them too)
const dockerPrefix = DOCKER_PREFIX
process.env.SPACE_STATION_DOCKER_PREFIX = dockerPrefix

// A state file while the port is free: an earlier run was killed before it could clean up.
const stale = readState()
if (stale) {
  console.log(`Removing what an interrupted run left behind (instance ${stale.instanceId})`)
  const removed = await removeInstance(stale)
  removeState()
  if (removed.length) console.log(`  removed ${removed.join(', ')}`)
}
const { startPanel } = await import('../apps/server/src/bootstrap.ts')
const { loadConfig } = await import('../apps/server/src/config.ts')
const { IN_PROGRESS_SQL } = await import('../apps/server/src/core/records.ts')
const { fixedHostReader } = await import('../apps/server/src/metrics/host.ts')

// The specs add a DNS key with a made-up token. The providers' APIs are answered here, refusing every token the way
// they refuse a wrong one, so the token never leaves this machine and the run needs no internet.
const PROVIDER_REFUSALS: Record<string, unknown> = {
  'api.digitalocean.com': { id: 'Unauthorized', message: 'Unable to authenticate you' },
  'api.cloudflare.com': {
    success: false,
    errors: [{ code: 1000, message: 'Invalid API Token' }],
    result: null,
  },
}

// The update checks ask Docker Hub's registry API what a tag names (docker/registry.ts). It is answered here from
// REGISTRY_FILE, so a spec decides when a newer image is out, and the run needs no internet for it. The deploys' own
// pulls are Docker's and go to the real registry.
rmSync(REGISTRY_FILE, { force: true })
let dockerHere: (() => Docker) | null = null
function fakeRegistry(): FakeRegistry {
  try {
    return JSON.parse(readFileSync(REGISTRY_FILE, 'utf8')) as FakeRegistry
  } catch {
    return { digests: {}, tags: {} }
  }
}
async function localDigest(repository: string, tag: string): Promise<string | null> {
  const name = repository.replace(/^library\//, '')
  try {
    const info = await dockerHere?.().getImage(`${name}:${tag}`).inspect()
    const found = (info?.RepoDigests ?? []).find((d) => d.startsWith(`${name}@`))
    return found ? found.slice(name.length + 1) : null
  } catch {
    return null
  }
}
async function registryAnswer(url: URL): Promise<Response> {
  if (url.hostname === 'auth.docker.io') return Response.json({ token: 'e2e' })
  const m = /^\/v2\/(.+)\/(manifests|tags)\/(.+)$/.exec(url.pathname)
  if (!m) return new Response(null, { status: 404 })
  const [, repository = '', kind, rest = ''] = m
  const fake = fakeRegistry()
  if (kind === 'tags') return Response.json({ name: repository, tags: fake.tags[repository] ?? [] })
  const named = fake.digests[`${repository}:${rest}`] ?? `local:${rest}`
  const digest = named.startsWith('local:') ? await localDigest(repository, named.slice(6)) : named
  return digest
    ? new Response(null, { headers: { 'docker-content-digest': digest } })
    : new Response(null, { status: 404 })
}

const realFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.hostname === 'registry-1.docker.io' || url.hostname === 'auth.docker.io') return registryAnswer(url)
  const refusal = PROVIDER_REFUSALS[url.hostname]
  return refusal ? Promise.resolve(Response.json(refusal, { status: 401 })) : realFetch(input, init)
}

// The System page's numbers must not depend on this machine, or its full disk would be told in every run. A spec writes
// HOST_FILE to change some.
rmSync(HOST_FILE, { force: true })
const fixed = fixedHostReader()
const hostReader: typeof fixed = {
  linux: true,
  async read() {
    const reading = await fixed.read()
    try {
      return { ...reading, ...(JSON.parse(readFileSync(HOST_FILE, 'utf8')) as Partial<typeof reading>) }
    } catch {
      return reading
    }
  },
}

// Caddy's: free now, and only taken once a domain exists
const caddyPorts = { http: await freePort(), https: await freePort() }
while (caddyPorts.https === caddyPorts.http) caddyPorts.https = await freePort()
const dataDir = mkdtempSync(join(tmpdir(), DATA_DIR_PREFIX))
const cfg = loadConfig({
  ...process.env,
  NODE_ENV: 'test',
  SPACE_STATION_DATA_DIR: dataDir,
  // the volumes' folders are in dataDir, which Docker on this machine sees at the same path
  SPACE_STATION_HOST_DATA_DIR: '',
  SPACE_STATION_HOST: '127.0.0.1',
  SPACE_STATION_PORT: String(PORT),
  SPACE_STATION_WEB_DIST: webDist,
  SPACE_STATION_CADDY_HTTP_PORT: String(caddyPorts.http),
  SPACE_STATION_CADDY_HTTPS_PORT: String(caddyPorts.https),
  SPACE_STATION_LOG_LEVEL: process.env.SPACE_STATION_LOG_LEVEL ?? 'warn',
})

const panel = await startPanel(cfg, {
  setupToken: SETUP_TOKEN,
  retryDocker: false,
  daemonCleanup: false,
  autoCleanup: false,
  updateSchedule: false,
  hostReader,
}).catch((err: unknown) => {
  rmSync(dataDir, { recursive: true, force: true })
  console.error('The e2e panel did not start:', err)
  process.exit(1)
})
dockerHere = () => panel.app.docker.get().docker
if (!panel.app.docker.conn) {
  console.error(`The e2e tests need Docker: ${panel.app.docker.error}`)
  await panel.close()
  rmSync(dataDir, { recursive: true, force: true })
  process.exit(1)
}

const state: InstanceState = {
  pid: process.pid,
  instanceId: panel.app.instanceId,
  dataDir,
  url: panel.url,
  caddyPorts,
}
writeState(state)
console.log(
  `e2e panel on ${panel.url}: instance ${state.instanceId}, Docker prefix ${dockerPrefix}, data ${dataDir}`,
)

let stopping = false
async function shutdown(signal: string): Promise<void> {
  if (stopping) return
  stopping = true
  setTimeout(() => {
    console.error('The e2e panel did not stop in time; the global teardown cleans up instead.')
    process.exit(1)
  }, 25_000).unref()
  try {
    // a deployment still running would go on creating containers while they are being removed
    const { app } = panel
    const running = app.db.all<{ id: string }>(
      `SELECT id FROM deployments WHERE status IN (${IN_PROGRESS_SQL})`,
    )
    for (const d of running) app.engine.cancel(d.id)
    await Promise.race([
      Promise.all(running.map((d) => app.engine.whenDone(d.id))),
      new Promise((r) => setTimeout(r, 10_000)),
    ])
    await panel.close()
    const removed = await removeInstance(state)
    removeState()
    rmSync(REGISTRY_FILE, { force: true })
    rmSync(HOST_FILE, { force: true })
    console.log(`e2e panel stopped (${signal}); removed ${removed.join(', ') || 'nothing'}`)
    process.exit(0)
  } catch (err) {
    console.error('Cleaning up the e2e panel failed; the global teardown tries again:', err)
    process.exit(1)
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
