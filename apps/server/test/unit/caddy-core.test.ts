import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { defaultSpec } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { storageName } from '#/caddy/certs.ts'
import { DNS_IMAGE, STOCK_IMAGE } from '#/caddy/image.ts'
import { CaddyManager } from '#/caddy/manager.ts'
import { INTERNAL_NETWORK } from '#/core/naming.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { baseLabels } from '#/docker/labels.ts'
import { SecretBox } from '#/security/secretbox.ts'

// CaddyManager against an in-memory Docker: what happens to the running proxy, the panel's own route through it, and
// the status, when the image is missing, a config is rejected, a new address cannot be bound, or Caddy is restarted;
// and which image Caddy runs as domains and DNS keys come and go.

// a successful Caddy start waits 1.5 s to see that it stays up
const SLOW = { timeout: 20_000 }

// the image with the DNS modules is never built for real: a build here runs until the test lets it finish
const builds = vi.hoisted(() => ({
  started: [] as string[],
  pending: [] as (() => void)[],
  failures: [] as ((err: Error) => void)[],
}))
vi.mock('#/caddy/image.ts', async (importOriginal) => {
  const mod = await importOriginal<typeof import('#/caddy/image.ts')>()
  return {
    ...mod,
    prepareImage: (app: App, ref: string, onLine: (line: string) => void, signal: AbortSignal) => {
      // the stock image is pulled through the fake Docker (which cannot reach the registry)
      if (ref !== mod.DNS_IMAGE) return mod.prepareImage(app, ref, onLine, signal)
      builds.started.push(ref)
      onLine(`#1 building ${ref}`)
      return new Promise<void>((resolve, reject) => {
        builds.pending.push(resolve)
        builds.failures.push(reject)
      })
    },
  }
})

// certificates in the fake Caddy's storage are JSON ({ names, notAfter }) rather than PEM, so no openssl is needed
vi.mock('#/caddy/certs.ts', async (importOriginal) => {
  const mod = await importOriginal<typeof import('#/caddy/certs.ts')>()
  return {
    ...mod,
    parseStoredCert: (path: string, pem: string) => {
      if (!pem.startsWith('{')) return mod.parseStoredCert(path, pem)
      const c = JSON.parse(pem) as { names: string[]; notAfter: number }
      const issuerKey = path.split('/certificates/')[1]?.split('/')[0] ?? ''
      return { path, issuerKey, names: c.names, notAfter: c.notAfter, issuer: 'Fake CA' }
    },
  }
})

// the panel runs in a container (it looks for /.dockerenv), named by SPACE_STATION_SELF_CONTAINER
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, existsSync: (p: string) => p === '/.dockerenv' || fs.existsSync(p) }
})

const INSTANCE = 'unitcaddy001'
const NAME = 'unit-caddy'
const SELF = 'unit-panel'

const quiet = {
  info() {},
  warn() {},
  debug() {},
  trace() {},
  fatal() {},
  error() {},
  child() {
    return quiet
  },
}

function dockerErr(statusCode: number, message: string): Error {
  return Object.assign(new Error(`(HTTP code ${statusCode}) ${message}`), { statusCode, json: { message } })
}

interface FakeContainer {
  id: string
  name: string
  image: string
  cmd: string[]
  labels: Record<string, string>
  bindings: Record<string, { HostIp: string; HostPort: string }[]>
  /** Networks it joins when it starts. */
  endpoints: string[]
  networks: Record<string, { IPAddress: string }>
  running: boolean
  exitCode: number
  logs: string[]
  files: Map<string, string>
  /** Mounts the Caddy config volume at /config. */
  configVolume: boolean
}

/** Just enough of dockerode for CaddyManager, modelled on how Docker behaves. */
class FakeDocker {
  readonly containers = new Map<string, FakeContainer>()
  readonly images = new Set<string>()
  readonly networks = new Map<string, Record<string, string>>()
  readonly volumes = new Map<string, Record<string, string>>()
  /** Files in the shared Caddy config volume. */
  readonly configVolume = new Map<string, string>()
  /** Certificate files in Caddy's data volume, by path. */
  readonly certFiles = new Map<string, string>()
  /** Ids of the containers stopped, in order. */
  readonly stopped: string[] = []
  /** Addresses this host has: publishing on another fails when the container starts. */
  readonly hostIps = new Set(['192.168.1.5', '10.0.0.5'])
  /** Output of `caddy validate` in a throwaway container, when it should fail. */
  probeInvalid: string | null = null
  /** Output of `caddy validate` run inside the running Caddy, when it should fail. */
  execInvalid: string | null = null
  restartGate: Promise<void> | null = null
  restartError: Error | null = null
  #seq = 0
  #ip = 10

  readonly modem = {
    demuxStream: (stream: PassThrough, out: PassThrough) => {
      stream.on('data', (c: Buffer) => out.write(c))
    },
  }

  find(ref: string): FakeContainer | undefined {
    return this.containers.get(ref) ?? [...this.containers.values()].find((c) => c.name === ref)
  }

  add(over: Partial<FakeContainer> & { name: string }): FakeContainer {
    const c: FakeContainer = {
      id: `c${++this.#seq}`,
      image: STOCK_IMAGE,
      cmd: [],
      labels: {},
      bindings: {},
      endpoints: [],
      networks: {},
      running: false,
      exitCode: 0,
      logs: [],
      files: new Map(),
      configVolume: false,
      ...over,
    }
    this.containers.set(c.id, c)
    return c
  }

  names(): string[] {
    return [...this.containers.values()].map((c) => c.name).sort()
  }

  getContainer(ref: string) {
    const get = () => {
      const c = this.find(ref)
      if (!c) throw dockerErr(404, `No such container: ${ref}`)
      return c
    }
    const fake = this
    return {
      id: ref,
      async inspect() {
        const c = get()
        return {
          Id: c.id,
          Name: `/${c.name}`,
          Config: { Labels: c.labels, Image: c.image, Tty: true },
          State: { Running: c.running, Restarting: false, ExitCode: c.exitCode },
          NetworkSettings: { Networks: structuredClone(c.networks) },
        }
      },
      async start() {
        const c = get()
        if (c.running) throw dockerErr(304, 'container already started')
        for (const [port, binds] of Object.entries(c.bindings))
          for (const b of binds)
            if (b.HostIp && !fake.hostIps.has(b.HostIp))
              throw dockerErr(
                500,
                `failed to set up container networking: failed to bind host port ${b.HostIp}:${b.HostPort}/${port.split('/')[1]}: cannot assign requested address`,
              )
        if (c.cmd[1] === 'validate') {
          c.exitCode = fake.probeInvalid ? 1 : 0
          c.logs = fake.probeInvalid ? [fake.probeInvalid] : []
          return
        }
        c.running = true
        for (const n of c.endpoints) c.networks[n] = { IPAddress: `172.30.0.${++fake.#ip}` }
      },
      async stop() {
        const c = get()
        if (!c.running) throw dockerErr(304, 'container already stopped')
        fake.stopped.push(c.id)
        c.running = false
        for (const n of Object.keys(c.networks)) c.networks[n] = { IPAddress: '' }
      },
      async restart() {
        const c = get()
        await fake.restartGate
        if (fake.restartError) throw fake.restartError
        c.running = true
        for (const n of c.endpoints) c.networks[n] = { IPAddress: `172.30.0.${++fake.#ip}` }
      },
      async rename({ name }: { name: string }) {
        const c = get()
        if (fake.find(name)) throw dockerErr(409, `name ${name} is in use`)
        c.name = name
      },
      async remove(opts: { force?: boolean } = {}) {
        const c = get()
        if (c.running && !opts.force) throw dockerErr(409, 'container is running')
        fake.containers.delete(c.id)
      },
      async putArchive(tar: Buffer, { path }: { path: string }) {
        const c = get()
        const name = tar.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
        const size = Number.parseInt(tar.subarray(124, 136).toString('utf8'), 8)
        const content = tar.subarray(512, 512 + size).toString('utf8')
        if (path === '/config' && c.configVolume) fake.configVolume.set(name, content)
        else c.files.set(`${path}/${name}`, content)
      },
      async wait() {
        return { StatusCode: get().exitCode }
      },
      async logs() {
        return Buffer.from(
          get()
            .logs.map((l) => `2026-01-01T00:00:00.000Z ${l}\n`)
            .join(''),
        )
      },
      async exec({ Cmd }: { Cmd: string[] }) {
        const c = get()
        let code = 0
        let out = ''
        const [cmd, a, b, d] = Cmd
        if (cmd === 'cat' && a?.startsWith('/config/') && c.configVolume) {
          out = fake.configVolume.get(a.slice('/config/'.length)) ?? ''
          code = out ? 0 : 1
        } else if (cmd === 'find' && a === '/data/caddy/certificates') {
          out = [...fake.certFiles.keys()].map((p) => `${p}\n`).join('')
        } else if (cmd === 'cat' && a && fake.certFiles.has(a)) {
          out = fake.certFiles.get(a) ?? ''
        } else if (cmd === 'caddy' && a === 'validate' && fake.execInvalid) {
          out = fake.execInvalid
          code = 1
        } else if (cmd === 'mv' && b && d) {
          const from = b.slice('/config/'.length)
          fake.configVolume.set(d.slice('/config/'.length), fake.configVolume.get(from) ?? '')
          fake.configVolume.delete(from)
        }
        return {
          async start() {
            const s = new PassThrough()
            s.end(Buffer.from(out))
            return s
          },
          async inspect() {
            return { ExitCode: code }
          },
        }
      },
    }
  }

  async createContainer(o: {
    name?: string
    Image: string
    Cmd?: string[]
    Labels?: Record<string, string>
    HostConfig?: {
      PortBindings?: FakeContainer['bindings']
      Mounts?: { Target: string }[]
    }
    NetworkingConfig?: { EndpointsConfig?: Record<string, unknown> }
  }) {
    if (!this.images.has(o.Image)) throw dockerErr(404, `No such image: ${o.Image}`)
    if (o.name && this.find(o.name)) throw dockerErr(409, `The container name "/${o.name}" is already in use`)
    const c = this.add({
      name: o.name ?? `probe_${this.#seq + 1}`,
      image: o.Image,
      cmd: o.Cmd ?? [],
      labels: o.Labels ?? {},
      bindings: o.HostConfig?.PortBindings ?? {},
      endpoints: Object.keys(o.NetworkingConfig?.EndpointsConfig ?? {}),
      configVolume: !!o.HostConfig?.Mounts?.some((m) => m.Target === '/config'),
    })
    return { ...this.getContainer(c.id), id: c.id }
  }

  getImage(ref: string) {
    return {
      inspect: async () => {
        if (!this.images.has(ref)) throw dockerErr(404, `No such image: ${ref}`)
        return { Id: `sha256:${ref}`, RepoDigests: [], Config: {} }
      },
    }
  }

  pull(_ref: string, _opts: unknown, cb: (err: Error | null) => void): void {
    cb(new Error('registry unreachable'))
  }

  getNetwork(name: string) {
    return {
      inspect: async () => {
        const labels = this.networks.get(name)
        if (!labels) throw dockerErr(404, `network ${name} not found`)
        return { Labels: labels }
      },
      connect: async ({ Container }: { Container: string }) => {
        const c = this.find(Container)
        if (!c) throw dockerErr(404, `No such container: ${Container}`)
        if (c.networks[name])
          throw dockerErr(403, `endpoint with name ${c.name} already exists in network ${name}`)
        c.networks[name] = { IPAddress: `172.31.0.${++this.#ip}` }
      },
    }
  }

  async createNetwork(o: { Name: string; Labels: Record<string, string> }) {
    this.networks.set(o.Name, o.Labels)
  }

  getVolume(name: string) {
    return {
      inspect: async () => {
        const labels = this.volumes.get(name)
        if (!labels) throw dockerErr(404, `volume ${name} not found`)
        return { Labels: labels }
      },
    }
  }

  async createVolume(o: { Name: string; Labels: Record<string, string> }) {
    this.volumes.set(o.Name, o.Labels)
  }
}

let dir: string
let app: App
let fake: FakeDocker
let caddy: CaddyManager
const managers: CaddyManager[] = []

function manager(): CaddyManager {
  const m = new CaddyManager(app)
  managers.push(m)
  return m
}

let domainSeq = 0
function addDomain(
  name: string,
  mode: 'internal' | 'http' | 'dns01' = 'internal',
  keyId: string | null = null,
) {
  const id = `dom_${String(++domainSeq).padStart(10, '0')}`
  app.db.run(
    `INSERT INTO domains (id, name, cert_mode, credential_id, created_at, updated_at)
     VALUES (:id, :name, :mode, :key, 1, 1)`,
    { id, name, mode, key: keyId },
  )
  return id
}

let keySeq = 0
function addKey(): string {
  const id = `crd_${String(++keySeq).padStart(10, '0')}`
  app.db.run(
    `INSERT INTO dns_credentials (id, provider, label, token, created_at, updated_at)
     VALUES (:id, 'cloudflare', :label, :token, 1, 1)`,
    { id, label: `CF ${keySeq}`, token: app.box.seal('cf-secret-token') },
  )
  return id
}

const removeRow = (table: 'domains' | 'dns_credentials', id: string) =>
  app.db.run(`DELETE FROM ${table} WHERE id = :id`, { id })

function caddyContainer(): FakeContainer {
  const c = fake.find(NAME)
  if (!c) throw new Error('no Caddy container')
  return c
}

const internalIp = (c: FakeContainer) => c.networks[INTERNAL_NETWORK]?.IPAddress ?? ''

beforeEach(() => {
  builds.started.length = 0
  builds.pending.length = 0
  builds.failures.length = 0
  vi.stubEnv('SPACE_STATION_SELF_CONTAINER', SELF)
  dir = mkdtempSync(join(tmpdir(), 'space-station-caddy-core-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  fake = new FakeDocker()
  // the panel's own container, e.g. just recreated by `docker compose up`: on its compose network only
  fake.add({ name: SELF, running: true, networks: { deploy_default: { IPAddress: '172.18.0.2' } } })
  app = {
    cfg: { caddyContainer: NAME, caddyHttpPort: 80, caddyHttpsPort: 443, port: 3000, acmeCa: null },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus: { change() {} },
    settings: new Settings(db),
    docker: new DockerHolder(),
    instanceId: INSTANCE,
    trustedProxies: new Set<string>(),
    allowedHosts: new Set<string>(),
  } as unknown as App
  app.docker.conn = { docker: fake } as never
  addDomain('example.com')
  caddy = manager()
})

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.stop()))
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

describe('Space station behind the managed Caddy', SLOW, () => {
  it('is wired to the running Caddy while the image it needs is still missing', async () => {
    // a Caddy from before the panel restarted, still serving; its image tag changed with the upgrade
    const running = fake.add({
      name: NAME,
      labels: baseLabels(INSTANCE, 'caddy'),
      running: true,
      networks: { [INTERNAL_NETWORK]: { IPAddress: '172.30.0.9' } },
    })
    await caddy.apply()
    expect(fake.find(SELF)?.networks[INTERNAL_NETWORK]).toBeDefined()
    expect([...app.trustedProxies]).toEqual(['172.30.0.9', '::ffff:172.30.0.9'])
    // the pull was started (and failed here); the running proxy was left alone
    await vi.waitFor(() => expect(caddy.status().state).toBe('error'))
    expect(caddy.status().error).toContain('registry unreachable')
    expect(caddy.status().logKind).toBe('pull')
    expect(fake.find(NAME)).toMatchObject({ id: running.id, running: true })
  })

  it('is wired on start, before a sync has finished', async () => {
    fake.add({
      name: NAME,
      labels: baseLabels(INSTANCE, 'caddy'),
      running: true,
      networks: { [INTERNAL_NETWORK]: { IPAddress: '172.30.0.9' } },
    })
    caddy.start()
    await vi.waitFor(() => expect(app.trustedProxies.has('172.30.0.9')).toBe(true))
    expect(fake.find(SELF)?.networks[INTERNAL_NETWORK]).toBeDefined()
  })

  it('keeps trusting the running Caddy when its new config is rejected', async () => {
    fake.images.add(STOCK_IMAGE)
    await caddy.apply()
    expect(caddy.status().state).toBe('running')
    const ip = internalIp(caddyContainer())
    expect(app.trustedProxies.has(ip)).toBe(true)

    // the panel restarts (trust starts empty) and the config it renders is rejected
    app.trustedProxies.clear()
    fake.execInvalid = 'Error: adapting config: something is off'
    const restarted = manager()
    await restarted.apply()
    expect(restarted.status()).toMatchObject({ state: 'error' })
    expect(restarted.status().error).toContain('something is off')
    expect(app.trustedProxies.has(ip)).toBe(true)
  })
})

describe('recreating Caddy', SLOW, () => {
  beforeEach(async () => {
    fake.images.add(STOCK_IMAGE)
    app.settings.set('serverLanIp', '192.168.1.5')
    await caddy.apply()
    expect(caddy.status().state).toBe('running')
  })

  it('keeps the working proxy, with the current routes, when the new one cannot bind the new address', async () => {
    const before = caddyContainer()
    expect(fake.configVolume.get('space-station.json')).not.toContain('other.example')
    // a typo in Settings, saved together with another domain (so the new config differs)
    addDomain('other.example')
    app.settings.set('serverLanIp', '192.168.1.50')
    // what deploys go by: the routes are live, through the old proxy
    expect(await caddy.apply()).toEqual({ live: true })

    const s = caddy.status()
    expect(s.state).toBe('error')
    expect(s.error).toContain('192.168.1.50:80/tcp: cannot assign requested address')
    expect(s.error).toContain('The previous proxy was kept and is running again.')
    const now = caddyContainer()
    expect(now).toMatchObject({ id: before.id, running: true })
    expect(now.bindings['80/tcp']).toEqual([{ HostIp: '192.168.1.5', HostPort: '80' }])
    // put back with its own config, then reloaded with the current one
    expect(fake.configVolume.get('space-station.json')).toContain('other.example')
    expect(fake.names()).toEqual([NAME, SELF])
    expect(app.trustedProxies.has(internalIp(now))).toBe(true)

    // fixed: the next apply moves it
    app.settings.set('serverLanIp', '10.0.0.5')
    await caddy.apply()
    expect(caddy.status()).toMatchObject({ state: 'running', error: null })
    const after = caddyContainer()
    expect(after.id).not.toBe(before.id)
    expect(after.bindings['443/tcp']).toEqual([{ HostIp: '10.0.0.5', HostPort: '443' }])
    expect(fake.configVolume.get('space-station.json')).toContain('other.example')
    expect(fake.names()).toEqual([NAME, SELF])
    expect(app.trustedProxies.has(internalIp(after))).toBe(true)
  })

  it('does not stop the restored proxy again for the same failure, but keeps its routes current', async () => {
    const before = caddyContainer()
    fake.stopped.length = 0
    app.settings.set('serverLanIp', '192.168.1.50')
    await caddy.apply()
    expect(fake.stopped).toEqual([before.id])
    const error = caddy.status().error
    expect(error).toContain('cannot assign requested address')

    // deploys, domain changes and the automatic tries only reload it
    for (const name of ['a.example', 'b.example', 'c.example']) {
      addDomain(name)
      expect(await caddy.apply()).toEqual({ live: true })
      expect(fake.configVolume.get('space-station.json')).toContain(name)
    }
    expect(fake.stopped).toEqual([before.id])
    expect(caddyContainer()).toMatchObject({ id: before.id, running: true })
    expect(caddy.status()).toMatchObject({ state: 'error', error })

    // Retry tries the new address again (and fails again)
    await caddy.apply({ recreate: true })
    expect(fake.stopped).toEqual([before.id, before.id])
    expect(caddyContainer()).toMatchObject({ id: before.id, running: true })
    await caddy.apply()
    expect(fake.stopped).toHaveLength(2)

    // so does another address, and the first one again after the old one was set back
    app.settings.set('serverLanIp', '192.168.1.51')
    await caddy.apply()
    expect(fake.stopped).toHaveLength(3)
    app.settings.set('serverLanIp', '192.168.1.5')
    await caddy.apply()
    expect(caddy.status()).toMatchObject({ state: 'running', error: null })
    expect(fake.stopped).toHaveLength(3)
    app.settings.set('serverLanIp', '192.168.1.50')
    await caddy.apply()
    expect(fake.stopped).toHaveLength(4)

    // fixed: the next apply moves it
    fake.hostIps.add('192.168.1.50')
    await caddy.apply({ recreate: true })
    expect(caddy.status()).toMatchObject({ state: 'running', error: null })
    expect(caddyContainer().id).not.toBe(before.id)
    expect(caddyContainer().bindings['80/tcp']).toEqual([{ HostIp: '192.168.1.50', HostPort: '80' }])
  })

  it('checks the config with the new image before it touches the running proxy', async () => {
    const before = caddyContainer()
    fake.probeInvalid = 'Error: loading module: unknown module dns.providers.example'
    app.settings.set('serverLanIp', '10.0.0.5')
    await caddy.apply()
    expect(caddy.status().error).toBe(
      'The new proxy config is invalid: loading module: unknown module dns.providers.example',
    )
    expect(caddyContainer()).toMatchObject({ id: before.id, running: true })
    // the throwaway container is gone
    expect(fake.names()).toEqual([NAME, SELF])
  })
})

describe('Caddy status', SLOW, () => {
  it('restarts in the background and reports how it went', async () => {
    fake.images.add(STOCK_IMAGE)
    await caddy.apply()
    let release = () => {}
    fake.restartGate = new Promise<void>((r) => {
      release = r
    })
    expect(caddy.restart()).toBeUndefined()
    expect(caddy.status()).toMatchObject({ state: 'starting', activity: 'Restarting Caddy', error: null })
    release()
    await vi.waitFor(() => expect(caddy.status().state).toBe('running'))
    expect(app.trustedProxies.has(internalIp(caddyContainer()))).toBe(true)

    fake.restartGate = null
    fake.restartError = dockerErr(500, 'cannot restart container')
    caddy.restart()
    await vi.waitFor(() => expect(caddy.status().state).toBe('error'))
    expect(caddy.status().error).toContain('cannot restart container')
  })

  it('stop() waits for the step that runs now, and starts no other', async () => {
    fake.images.add(STOCK_IMAGE)
    await caddy.apply()
    let release = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    let waiting = false
    // a thenable, to tell when the restart step waits inside Docker
    fake.restartGate = {
      // biome-ignore lint/suspicious/noThenProperty: awaited like a promise on purpose
      then: (ok: () => void, fail: (e: unknown) => void) => {
        waiting = true
        return gate.then(ok, fail)
      },
    } as Promise<void>
    caddy.restart()
    await vi.waitFor(() => expect(waiting).toBe(true))
    let stopped = false
    const stopping = caddy.stop().then(() => {
      stopped = true
    })
    void caddy.apply()
    await new Promise((r) => setTimeout(r, 50))
    expect(stopped).toBe(false)
    const docker = vi.spyOn(fake, 'getContainer')
    release()
    await stopping
    // the restart went on to its apply, with the database still open
    expect(caddy.status()).toMatchObject({ state: 'running', error: null })
    // the apply asked for after the stop never ran
    const calls = docker.mock.calls.length
    expect(calls).toBeGreaterThan(0)
    await new Promise((r) => setTimeout(r, 50))
    expect(docker.mock.calls.length).toBe(calls)
  })

  it('reports the configured LAN IP, and warns while there is none', async () => {
    fake.images.add(STOCK_IMAGE)
    expect(caddy.status().hostIp).toBe('')
    await caddy.apply()
    expect(caddy.status().warnings.join('\n')).toContain('No server LAN IP is set')
    app.settings.set('serverLanIp', '192.168.1.5')
    expect(caddy.status().hostIp).toBe('192.168.1.5')
    await caddy.apply()
    expect(caddy.status()).toMatchObject({ state: 'running', warnings: [] })
  })
})

const FINGERPRINT_LABEL = 'space-station.caddy-fingerprint'
const BUILDING = 'Building the Caddy image with DNS modules'

/** Lets the build that runs finish (the image is then here), and waits for the apply that follows it. */
async function finishBuild(): Promise<void> {
  fake.images.add(DNS_IMAGE)
  for (const done of builds.pending.splice(0)) done()
  builds.failures.length = 0
  // the build's own apply is queued by now; this one waits for it
  await new Promise((r) => setImmediate(r))
  await caddy.apply()
}

/** Lets the build that runs fail with `message`. */
async function failBuild(message: string): Promise<void> {
  for (const fail of builds.failures.splice(0)) fail(new Error(message))
  builds.pending.length = 0
  await new Promise((r) => setImmediate(r))
}

describe('the Caddy image', SLOW, () => {
  it('is built for the first DNS-01 domain while the stock Caddy keeps serving, then switched to once', async () => {
    fake.images.add(STOCK_IMAGE)
    await caddy.apply()
    const stock = caddyContainer()
    expect(stock.image).toBe(STOCK_IMAGE)

    addDomain('dns.example', 'dns01', addKey())
    await caddy.apply()
    expect(builds.started).toEqual([DNS_IMAGE])
    // the same container takes the new config, without the DNS-01 policy its image cannot load
    expect(caddyContainer()).toMatchObject({ id: stock.id, image: STOCK_IMAGE, running: true })
    expect(fake.configVolume.get('space-station.json')).toContain('dns.example')
    expect(fake.configVolume.get('space-station.json')).not.toContain('cf-secret-token')
    expect(caddy.status()).toMatchObject({
      state: 'preparing',
      activity: BUILDING,
      image: STOCK_IMAGE,
      error: null,
    })

    await finishBuild()
    const dns = caddyContainer()
    expect(dns).toMatchObject({ image: DNS_IMAGE, running: true })
    expect(dns.id).not.toBe(stock.id)
    expect(fake.configVolume.get('space-station.json')).toContain('cf-secret-token')
    expect(caddy.status()).toMatchObject({ state: 'running', activity: null, image: DNS_IMAGE, error: null })
    expect(fake.names()).toEqual([NAME, SELF])
    expect(builds.started).toEqual([DNS_IMAGE])
  })

  it("keeps a failed build's output marked as a build log while the stock Caddy keeps serving", async () => {
    fake.images.add(STOCK_IMAGE)
    await caddy.apply()
    // nothing pulled or built yet
    expect(caddy.status()).toMatchObject({ log: [], logKind: null })
    const stock = caddyContainer()

    addDomain('dns.example', 'dns01', addKey())
    await caddy.apply()
    expect(caddy.status()).toMatchObject({ state: 'preparing', image: STOCK_IMAGE, logKind: 'build' })
    await failBuild('docker build failed')
    // the proxy card titles the log by logKind: `image` names the stock image Caddy still runs
    expect(caddy.status()).toMatchObject({
      state: 'error',
      activity: null,
      error: 'docker build failed',
      image: STOCK_IMAGE,
      log: [`#1 building ${DNS_IMAGE}`],
      logKind: 'build',
    })
    expect(caddyContainer()).toMatchObject({ id: stock.id, image: STOCK_IMAGE, running: true })
  })

  it('is built as soon as a DNS key is added, before any domain, and the first domain starts Caddy on it', async () => {
    app.db.run('DELETE FROM domains')
    addKey()
    await caddy.apply()
    expect(builds.started).toEqual([DNS_IMAGE])
    // what the System page's proxy card shows: building, with nothing running
    expect(caddy.status()).toMatchObject({
      state: 'preparing',
      activity: BUILDING,
      image: DNS_IMAGE,
      error: null,
      routes: 0,
    })
    expect(fake.find(NAME)).toBeUndefined()

    await finishBuild()
    expect(caddy.status()).toMatchObject({ state: 'off', activity: null, image: DNS_IMAGE, error: null })
    expect(fake.find(NAME)).toBeUndefined()

    // even an internal-CA domain: no stock image, no second build
    addDomain('home.lan')
    await caddy.apply()
    expect(caddyContainer()).toMatchObject({ image: DNS_IMAGE, running: true })
    expect(caddy.status()).toMatchObject({ state: 'running', activity: null, image: DNS_IMAGE })
    expect(fake.images.has(STOCK_IMAGE)).toBe(false)
    expect(builds.started).toEqual([DNS_IMAGE])
  })

  it('is built when a DNS key joins internal-CA domains, while their stock Caddy keeps serving', async () => {
    fake.images.add(STOCK_IMAGE)
    await caddy.apply()
    const stock = caddyContainer()
    addKey()
    await caddy.apply()
    expect(builds.started).toEqual([DNS_IMAGE])
    expect(caddyContainer()).toMatchObject({ id: stock.id, running: true })
    expect(caddy.status()).toMatchObject({ state: 'preparing', activity: BUILDING, image: STOCK_IMAGE })

    await finishBuild()
    expect(caddyContainer()).toMatchObject({ image: DNS_IMAGE, running: true })
    expect(caddy.status()).toMatchObject({ state: 'running', activity: null, image: DNS_IMAGE })
  })

  it('is used whenever it is here, without a DNS-01 domain or key, and replaces a stock Caddy once', async () => {
    fake.images.add(STOCK_IMAGE)
    await caddy.apply()
    const stock = caddyContainer()
    expect(stock.image).toBe(STOCK_IMAGE)

    // e.g. built before the last DNS-01 domain and key were removed, or by another panel install on this host
    fake.images.add(DNS_IMAGE)
    await caddy.apply()
    const dns = caddyContainer()
    expect(dns).toMatchObject({ image: DNS_IMAGE, running: true })
    expect(dns.id).not.toBe(stock.id)
    await caddy.apply()
    expect(caddyContainer().id).toBe(dns.id)
    expect(builds.started).toEqual([])
  })

  it('stays when the last DNS-01 domain and its key go: Caddy keeps its container and fingerprint', async () => {
    fake.images.add(STOCK_IMAGE)
    fake.images.add(DNS_IMAGE)
    const key = addKey()
    const domain = addDomain('dns.example', 'dns01', key)
    await caddy.apply()
    const before = caddyContainer()
    expect(before).toMatchObject({ image: DNS_IMAGE, running: true })
    const fingerprint = before.labels[FINGERPRINT_LABEL]
    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/)

    removeRow('domains', domain)
    removeRow('dns_credentials', key)
    await caddy.apply()
    // only the config changed, and the same Caddy reloaded it
    const after = caddyContainer()
    expect(after).toMatchObject({ id: before.id, image: DNS_IMAGE, running: true })
    expect(after.labels[FINGERPRINT_LABEL]).toBe(fingerprint)
    expect(fake.configVolume.get('space-station.json')).not.toContain('dns.example')
    expect(caddy.status()).toMatchObject({ state: 'running', image: DNS_IMAGE, error: null })

    // nor does the next DNS-01 domain change it
    addDomain('again.example', 'dns01', addKey())
    await caddy.apply()
    expect(caddyContainer()).toMatchObject({ id: before.id, running: true })
    expect(fake.configVolume.get('space-station.json')).toContain('again.example')
    expect(builds.started).toEqual([])
  })

  it('is never built for internal-CA and HTTP-only domains without a DNS key', async () => {
    fake.images.add(STOCK_IMAGE)
    addDomain('plain.lan', 'http')
    await caddy.apply()
    expect(caddyContainer()).toMatchObject({ image: STOCK_IMAGE, running: true })
    expect(caddy.status()).toMatchObject({ state: 'running', activity: null, image: STOCK_IMAGE })
    app.db.run('DELETE FROM domains')
    await caddy.apply()
    expect(caddy.status()).toMatchObject({ state: 'stopped', activity: null, image: STOCK_IMAGE })
    expect(builds.started).toEqual([])
  })

  it('is built again for a new Caddy version or module set, and Caddy switches once', async () => {
    fake.images.add(STOCK_IMAGE)
    // the Caddy an older panel version built, on a domain that needs no DNS-01 any more
    const older = 'space-station/caddy-dns:2.11.8-0123abcd'
    fake.images.add(older)
    const before = fake.add({
      name: NAME,
      image: older,
      labels: { ...baseLabels(INSTANCE, 'caddy'), [FINGERPRINT_LABEL]: '0123456789abcdef' },
      running: true,
      configVolume: true,
      endpoints: [INTERNAL_NETWORK],
      networks: { [INTERNAL_NETWORK]: { IPAddress: '172.30.0.9' } },
    })
    await caddy.apply()
    expect(builds.started).toEqual([DNS_IMAGE])
    expect(caddyContainer()).toMatchObject({ id: before.id, image: older, running: true })
    expect(caddy.status()).toMatchObject({ state: 'preparing', activity: BUILDING, image: older })

    await finishBuild()
    const after = caddyContainer()
    expect(after).toMatchObject({ image: DNS_IMAGE, running: true })
    expect(after.id).not.toBe(before.id)
    await caddy.apply()
    expect(caddyContainer().id).toBe(after.id)
    expect(builds.started).toEqual([DNS_IMAGE])
  })
})

describe('certificate status', () => {
  const DAY = 86_400_000
  let domainId: string
  let running: FakeContainer
  beforeEach(() => {
    domainId = app.db.get<{ id: string }>("SELECT id FROM domains WHERE name = 'example.com'")?.id ?? ''
    // a Caddy of ours that runs: refreshCertificates only reads its storage and its log
    running = fake.add({ name: NAME, labels: baseLabels(INSTANCE, 'caddy'), running: true })
  })

  const storeCert = (name: string, notAfter: number, issuerKey = 'local') => {
    const folder = storageName(name)
    fake.certFiles.set(
      `/data/caddy/certificates/${issuerKey}/${folder}/${folder}.crt`,
      JSON.stringify({ names: [name], notAfter }),
    )
  }
  const log = (entry: object, at = Date.now()) =>
    running.logs.push(JSON.stringify({ ts: at / 1000, ...entry }))
  const failure = (identifier: string, error: string) => ({
    level: 'error',
    logger: 'tls.obtain',
    msg: 'could not get certificate from issuer',
    identifier,
    error,
  })
  const statusOf = (id = domainId) =>
    app.db.get<{ cert_status: string; cert_expires_at: number | null; cert_error: string | null }>(
      'SELECT cert_status, cert_expires_at, cert_error FROM domains WHERE id = :id',
      { id },
    )

  it('stays issued, with its date, while a renewal fails, and shows the error until a renewal succeeds', async () => {
    const notAfter = Date.now() + 25 * DAY
    storeCert('*.example.com', notAfter)
    await caddy.refreshCertificates()
    expect(statusOf()).toEqual({ cert_status: 'issued', cert_expires_at: notAfter, cert_error: null })

    // the DNS token expired: every renewal attempt fails
    log({ ...failure('*.example.com', '401 Unable to authenticate you'), logger: 'tls.renew' })
    log({
      level: 'error',
      logger: 'tls.renew',
      msg: 'will retry',
      error: '[*.example.com] Renew: 401 Unable to authenticate you',
    })
    await caddy.refreshCertificates()
    expect(statusOf()).toEqual({
      cert_status: 'issued',
      cert_expires_at: notAfter,
      cert_error: 'will retry: [*.example.com] Renew: 401 Unable to authenticate you',
    })

    const renewed = Date.now() + 90 * DAY
    storeCert('*.example.com', renewed)
    log({
      level: 'info',
      logger: 'tls.renew',
      msg: 'certificate renewed successfully',
      identifier: '*.example.com',
    })
    await caddy.refreshCertificates()
    expect(statusOf()).toEqual({ cert_status: 'issued', cert_expires_at: renewed, cert_error: null })
  })

  it('ignores errors from before the domain or its DNS key last changed', async () => {
    const now = Date.now()
    log(failure('*.example.com', 'key A: 401 Unable to authenticate you'), now - 60_000)
    await caddy.refreshCertificates()
    expect(statusOf()).toMatchObject({ cert_status: 'error', cert_error: expect.stringContaining('key A') })

    // switched to key B, whose attempt has not ended yet
    app.db.run('UPDATE domains SET updated_at = :t WHERE id = :id', { t: now - 30_000, id: domainId })
    await caddy.refreshCertificates()
    expect(statusOf()).toEqual({ cert_status: 'pending', cert_expires_at: null, cert_error: null })
    log(failure('*.example.com', 'key B: timed out'), now)
    await caddy.refreshCertificates()
    expect(statusOf()).toMatchObject({ cert_status: 'error', cert_error: expect.stringContaining('key B') })

    // a DNS-01 domain whose key's token was rotated after its last error
    const key = addKey()
    const dns = addDomain('dns.example', 'dns01', key)
    log(failure('*.dns.example', 'old token: 401'), now - 60_000)
    await caddy.refreshCertificates()
    expect(statusOf(dns)).toMatchObject({
      cert_status: 'error',
      cert_error: expect.stringContaining('old token'),
    })
    app.db.run('UPDATE dns_credentials SET updated_at = :t WHERE id = :id', { t: now - 30_000, id: key })
    await caddy.refreshCertificates()
    expect(statusOf(dns)).toEqual({ cert_status: 'pending', cert_expires_at: null, cert_error: null })
  })

  it("needs the bare name's own certificate too while a route of the domain uses it", async () => {
    const wildcard = Date.now() + 60 * DAY
    storeCert('*.example.com', wildcard)
    // the panel moves to example.com itself
    app.settings.set('panelRoute', { domainId, subdomain: '@' })
    await caddy.refreshCertificates()
    expect(statusOf()).toEqual({ cert_status: 'pending', cert_expires_at: null, cert_error: null })

    log(failure('example.com', 'CAA record for example.com prevents issuance'))
    await caddy.refreshCertificates()
    expect(statusOf()).toMatchObject({ cert_status: 'error', cert_error: expect.stringContaining('CAA') })

    const bare = Date.now() + 30 * DAY
    storeCert('example.com', bare)
    log({
      level: 'info',
      logger: 'tls.obtain',
      msg: 'certificate obtained successfully',
      identifier: 'example.com',
    })
    await caddy.refreshCertificates()
    // the one that runs out first
    expect(statusOf()).toEqual({ cert_status: 'issued', cert_expires_at: bare, cert_error: null })

    // without a route on it, the bare name's certificate (and its errors) do not count
    fake.certFiles.clear()
    storeCert('*.example.com', wildcard)
    log(failure('example.com', 'CAA again'))
    app.settings.set('panelRoute', { domainId, subdomain: 'panel' })
    await caddy.refreshCertificates()
    expect(statusOf()).toEqual({ cert_status: 'issued', cert_expires_at: wildcard, cert_error: null })
  })

  it("does not wait for a bare name whose hostname another domain's route took first", async () => {
    // the panel as app.example.com through example.com, and a running service on the domain app.example.com's
    // bare name: the config keeps the first route only, so app.example.com gets no certificate of its own
    const nested = addDomain('app.example.com')
    const wildcard = Date.now() + 60 * DAY
    storeCert('*.app.example.com', wildcard)
    app.settings.set('panelRoute', { domainId, subdomain: 'app' })
    app.db.run(
      `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_1', 'p', 'p', 1, 1)`,
    )
    const spec = {
      ...defaultSpec({ type: 'image', image: 'nginx:alpine' }),
      ports: [
        {
          containerPort: 80,
          protocol: 'tcp' as const,
          name: '',
          proxy: [{ domainId: nested, subdomain: '@' }],
          host: null,
        },
      ],
    }
    app.db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, created_at, updated_at)
       VALUES ('svc_1', 'prj_1', 'web', 'web', :spec, 1, 1)`,
      { spec: storeSpec(app.box, spec) },
    )
    app.db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, container_name, created_at)
       VALUES ('dep_1', 'svc_1', 1, 'active', 'apply', :spec, 'p-web', 1)`,
      { spec: storeSpec(app.box, spec) },
    )
    app.db.run(`UPDATE services SET active_deployment_id = 'dep_1' WHERE id = 'svc_1'`)
    await caddy.refreshCertificates()
    expect(statusOf(nested)).toEqual({ cert_status: 'issued', cert_expires_at: wildcard, cert_error: null })

    // without the panel there, the route is the domain's own: its bare name needs a certificate too
    app.settings.set('panelRoute', null)
    await caddy.refreshCertificates()
    expect(statusOf(nested)).toEqual({ cert_status: 'pending', cert_expires_at: null, cert_error: null })
  })
})
