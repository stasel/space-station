import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { volumeName } from '#/core/naming.ts'
import { instanceFilter } from '#/docker/labels.ts'
import { type RunResult, run } from '#/security/spawn.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

let h: Harness
const project = `itest${Math.floor(Math.random() * 1e6)}`
const hostPort = 45_000 + Math.floor(Math.random() * 1000)

// Values Compose would otherwise interpolate, coerce or fold.
const TRICKY = {
  PRICE: 'costs $5, or ${HOME} literally, and $$ twice',
  FLAG: 'on',
  OCTAL: '0o17',
  MULTI: 'line one\nline two',
  QUOTES: `it's "quoted" # not a comment`,
}
const PASSWORD = 'p@ss$word-${x}'
// what the .env gives back: Compose would expand $ and cut at " #" on an unquoted line
const DOTENV_PASSWORD = "p@ss$word-${x} #not-a-comment, it's"
// a second service whose variables share a name with the first one's, or have names Compose can't interpolate
const OTHER = {
  DB_PASSWORD: 'other-pass-31',
  'API-KEY': 'dash-key-32',
  'spring.datasource.password': 'dotted-pw-33',
}

interface ComposeConfig {
  name: string
  services: Record<
    string,
    {
      environment: Record<string, string>
      image?: string
      hostname?: string
      entrypoint?: string[] | null
      profiles?: string[]
      ports?: { target: number; published: string; host_ip: string; protocol: string }[]
      networks?: Record<string, { aliases?: string[] } | null>
    }
  >
  volumes?: Record<string, { name: string; external?: boolean }>
}

/** A single-quoted .env line, as the export's header asks for. */
const dotenvLine = (name: string, value: string) => `${name}='${value.replaceAll("'", "\\'")}'`

/** Compose names each exported service by its private name. */
const key = (service: string) => `${service}.${project}.internal`

/**
 * `docker compose config` as JSON, run as the header says: `-f` the file under the name it is downloaded as, with
 * the .env next to it. It prints $ escaped as $$ again, so values are unescaped for comparison.
 */
async function composeConfig(
  out: { yaml: string; filename: string },
  dotenv: string,
  args: string[] = [],
): Promise<ComposeConfig> {
  const dir = mkdtempSync(join(tmpdir(), 'space-station-compose-'))
  let r: RunResult
  try {
    writeFileSync(join(dir, out.filename), out.yaml)
    writeFileSync(join(dir, '.env'), dotenv)
    r = await run('docker', ['compose', '-f', out.filename, ...args, 'config', '--format', 'json'], {
      cwd: dir,
      capture: true,
      timeoutMs: 60_000,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  if (r.code !== 0) throw new Error(`docker compose config failed:\n${r.stderr}\n---\n${out.yaml}`)
  const cfg = JSON.parse(r.stdout) as ComposeConfig
  for (const s of Object.values(cfg.services))
    for (const [k, v] of Object.entries(s.environment ?? {})) s.environment[k] = v.replaceAll('$$', '$')
  return cfg
}

beforeAll(async () => {
  h = await bootPanel()
})

afterAll(async () => {
  await h?.close()
})

/** Keeps a busybox service up (or makes it exit), with a short health gate. */
async function sleepy(id: string, over: { entrypoint?: string[]; restartPolicy?: 'no' } = {}) {
  const svc = await h.api.services.get.query({ id })
  const deploy = svc.effective?.deploy
  if (!deploy) throw new Error('no deploy settings')
  await h.api.services.update.mutate({
    id,
    change: {
      section: 'deploy',
      value: {
        ...deploy,
        watchSeconds: 1,
        healthTimeoutSeconds: 60,
        stopTimeoutSeconds: 1,
        command: ['sleep', '3600'],
        healthcheck: { type: 'uptime', seconds: 1 },
        ...over,
      },
    },
  })
}

describe('docker-compose export', () => {
  let projectId = ''
  let dbId = ''
  let otherId = ''

  it('exports deployed services so that Compose reads back the exact values', async () => {
    projectId = (await h.api.projects.create.mutate({ name: 'Export', slug: project })).id
    await h.api.variables.upsert.mutate({
      target: { kind: 'shared', projectId },
      key: 'REGION',
      value: 'eu-1',
    })
    dbId = (
      await h.api.services.create.mutate({
        projectId,
        name: 'db',
        source: { type: 'image', image: 'busybox:1.37' },
        ports: [{ containerPort: 5432, protocol: 'tcp', hostPort, hostIp: '127.0.0.1' }],
        // volumes are server-wide: a name of this test's own
        mounts: [{ type: 'volume', volume: `${project}-data`, target: '/data', readOnly: false }],
        variables: [
          ...Object.entries(TRICKY).map(([key, value]) => ({ key, value })),
          { key: 'DB_PASSWORD', value: PASSWORD, secret: true },
          // not secret itself, but it embeds one through a reference
          { key: 'URL', value: 'postgres://app:${{DB_PASSWORD}}@db/${{shared.REGION}}' },
        ],
      })
    ).id
    otherId = (
      await h.api.services.create.mutate({
        projectId,
        name: 'db2',
        source: { type: 'image', image: 'busybox:1.37' },
        variables: [
          ...Object.entries(OTHER).map(([key, value]) => ({ key, value, secret: true })),
          { key: 'MODE', value: 'first' },
        ],
      })
    ).id
    await sleepy(dbId)
    await sleepy(otherId)
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    for (const d of await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x, 120_000))))
      expect(d.status, d.error ?? '').toBe('active')

    const out = await h.api.projects.exportCompose.mutate({ id: projectId })
    // both services have a DB_PASSWORD, with different values: each gets its own .env name
    expect(out.omittedSecrets).toEqual([
      'API_KEY',
      'DB2__DB_PASSWORD',
      'DB__DB_PASSWORD',
      'URL',
      'spring_datasource_password',
    ])
    expect(out.skipped).toEqual([])
    expect(out.yaml).not.toContain('p@ss')
    for (const v of Object.values(OTHER)) expect(out.yaml).not.toContain(v)
    expect(out.yaml).toContain("DB__DB_PASSWORD='…'   (db: DB_PASSWORD)")
    expect(out.yaml).toContain("API_KEY='…'   (db2: API-KEY)")
    expect(out.filename).toBe(`${project}.docker-compose.yml`)
    expect(out.yaml).toContain(`Run it with: docker compose -f ${out.filename} up -d`)

    const cfg = await composeConfig(
      out,
      [
        dotenvLine('DB__DB_PASSWORD', DOTENV_PASSWORD),
        dotenvLine('URL', 'url-from-dotenv'),
        dotenvLine('DB2__DB_PASSWORD', OTHER.DB_PASSWORD),
        dotenvLine('API_KEY', OTHER['API-KEY']),
        dotenvLine('spring_datasource_password', OTHER['spring.datasource.password']),
      ].join('\n'),
    )
    const db = cfg.services[key('db')]
    if (!db) throw new Error('service db missing')
    for (const [k, v] of Object.entries(TRICKY)) expect(db.environment[k], k).toBe(v)
    expect(db.environment.DB_PASSWORD).toBe(DOTENV_PASSWORD)
    expect(db.environment.URL).toBe('url-from-dotenv')
    expect(db.environment.SPACE_STATION_PRIVATE_DOMAIN).toBe(`db.${project}.internal`)
    expect(db.ports?.[0]).toMatchObject({ target: 5432, published: String(hostPort), host_ip: '127.0.0.1' })
    // the bare name on the project's own network only
    expect(db.networks?.default?.aliases).toEqual(['db', `db.${project}.internal`])
    // the Docker volume Space station made, never one Compose would create, with the folder that holds its files
    expect(cfg.volumes?.[`${project}-data`]).toMatchObject({
      name: volumeName(`${project}-data`),
      external: true,
    })
    const folder = join(realpathSync(h.panel.app.cfg.dataDir), 'volumes', `${project}-data`)
    expect(out.yaml).toContain(`  # folder ${folder}\n  ${project}-data:\n`)
    for (const [k, v] of Object.entries(OTHER)) expect(cfg.services[key('db2')]?.environment[k], k).toBe(v)

    // the hostname the panel gives the container, and the image digest it runs
    expect(db.hostname).toBe(`db.${project}.internal`)
    const active = (await h.api.services.get.query({ id: dbId })).activeDeployment
    const digest = active?.repoDigest?.split('@')[1]
    if (digest) expect(db.image?.endsWith(`@${digest}`), db.image).toBe(true)
    else expect(db.image).toBe('busybox:1.37')

    // Compose's container names (<name>-<service>-1) never take the names of the panel's containers
    expect(cfg.name).toBe(`${project}_compose`)
    const { docker } = h.panel.app.docker.get()
    const names = (
      await docker.listContainers({ all: true, filters: instanceFilter(h.panel.app.instanceId) })
    ).flatMap((c) => c.Names.map((n) => n.replace(/^\//, '')))
    expect(names).toContain(`${project}-db-1`)
    for (const s of Object.keys(cfg.services)) expect(names).not.toContain(`${cfg.name}-${s}-1`)
  })

  it('includes secret values only when asked, and Compose reads them back unchanged', async () => {
    const out = await h.api.projects.exportCompose.mutate({ id: projectId, includeSecrets: true })
    expect(out.omittedSecrets).toEqual([])
    const cfg = await composeConfig(out, '')
    const env = cfg.services[key('db')]?.environment ?? {}
    expect(env.DB_PASSWORD).toBe(PASSWORD)
    expect(env.URL).toBe(`postgres://app:${PASSWORD}@db/eu-1`)
    for (const [k, v] of Object.entries(OTHER)) expect(cfg.services[key('db2')]?.environment[k], k).toBe(v)
  })

  it('exports what runs: the deployment a failed deploy left running, stopped services in a profile', async () => {
    await h.api.variables.upsert.mutate({
      target: { kind: 'service', serviceId: otherId },
      key: 'MODE',
      value: 'second',
    })
    await sleepy(otherId, { entrypoint: ['sh', '-c', 'exit 3'], restartPolicy: 'no' })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    const [failed] = await Promise.all(deploymentIds.map((x) => waitForDeployment(h, x, 120_000)))
    expect(failed?.status).toBe('failed')

    const out = await h.api.projects.exportCompose.mutate({ id: projectId, includeSecrets: true })
    const cfg = await composeConfig(out, '')
    expect(cfg.services[key('db2')]?.environment.MODE).toBe('first')
    expect(cfg.services[key('db2')]?.entrypoint ?? null).toBeNull()
    expect(out.yaml).toContain('Settings changed since the running deployment')

    await h.api.services.stop.mutate({ id: otherId })
    // a service that was only staged never ran: it is left out
    await h.api.services.create.mutate({
      projectId,
      name: 'later',
      source: { type: 'image', image: 'busybox:1.37' },
    })
    const after = await h.api.projects.exportCompose.mutate({ id: projectId, includeSecrets: true })
    expect(after.skipped).toEqual(['later'])
    expect(Object.keys((await composeConfig(after, '')).services)).toEqual([key('db')])
    const all = await composeConfig(after, '', ['--profile', 'stopped'])
    expect(all.services[key('db2')]?.profiles).toEqual(['stopped'])
    expect(all.services[key('db2')]?.environment.MODE).toBe('first')
  })
})
