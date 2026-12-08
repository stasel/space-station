import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { defaultSpec } from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { DNS_IMAGE, STOCK_IMAGE } from '#/caddy/image.ts'
import { CaddyManager } from '#/caddy/manager.ts'
import { INTERNAL_NETWORK } from '#/core/naming.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { baseLabels } from '#/docker/labels.ts'
import { SecretBox } from '#/security/secretbox.ts'

// What a deploy's switch-over gets from CaddyManager.apply() (Engine.routesChanged): the running Caddy takes the new
// routes while the image it needs is still pulled or built, and an apply that fails says so and is tried again.

// the image Caddy needs is never ready here (and nothing is pulled or built for real)
const prepared = vi.hoisted(() => ({ images: [] as string[] }))
vi.mock('#/caddy/image.ts', async (importOriginal) => {
  const mod = await importOriginal<typeof import('#/caddy/image.ts')>()
  return {
    ...mod,
    prepareImage: (_app: unknown, image: string) => {
      prepared.images.push(image)
      return new Promise<void>(() => {})
    },
  }
})

const INSTANCE = 'unitedr00001'
const NAME = 'unit-caddy'
const quiet = { info() {}, warn() {}, debug() {}, trace() {}, fatal() {}, error() {} }

const dockerErr = (statusCode: number, message: string) =>
  Object.assign(new Error(`(HTTP code ${statusCode}) ${message}`), { statusCode, json: { message } })

interface Box {
  id: string
  name: string
  image: string
  labels: Record<string, string>
  running: boolean
}

/** Just enough of dockerode for CaddyManager reloading a running Caddy. */
class FakeDocker {
  readonly containers = new Map<string, Box>()
  readonly images = new Set<string>()
  readonly networks = new Map<string, Record<string, string>>()
  /** Files in Caddy's config volume. */
  readonly config = new Map<string, string>()
  /** The configs Caddy reloaded, in order. */
  readonly reloads: string[] = []
  validations = 0
  /** Output of `caddy validate` when the config should be rejected. */
  invalid: string | null = null
  readonly modem = {
    demuxStream: (stream: PassThrough, out: PassThrough) => {
      stream.on('data', (c: Buffer) => out.write(c))
    },
  }

  add(name: string, image: string, running = true): Box {
    const c = {
      id: `c${this.containers.size + 1}`,
      name,
      image,
      labels: baseLabels(INSTANCE, 'caddy'),
      running,
    }
    this.containers.set(c.id, c)
    return c
  }

  getContainer(ref: string) {
    const get = () => {
      const c = this.containers.get(ref) ?? [...this.containers.values()].find((x) => x.name === ref)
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
          Config: { Labels: c.labels, Image: c.image },
          State: { Running: c.running, Restarting: false, ExitCode: 0 },
          NetworkSettings: { Networks: { [INTERNAL_NETWORK]: { IPAddress: '172.30.0.9' } } },
        }
      },
      async putArchive(tar: Buffer, { path }: { path: string }) {
        get()
        const name = tar.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
        const size = Number.parseInt(tar.subarray(124, 136).toString('utf8'), 8)
        if (path === '/config') fake.config.set(name, tar.subarray(512, 512 + size).toString('utf8'))
      },
      async exec({ Cmd }: { Cmd: string[] }) {
        get()
        let code = 0
        let out = ''
        const [cmd, a, b, d] = Cmd
        const file = (p = '') => p.slice('/config/'.length)
        if (cmd === 'caddy' && a === 'validate') {
          fake.validations++
          if (fake.invalid) {
            out = fake.invalid
            code = 1
          }
        } else if (cmd === 'caddy' && a === 'reload') {
          fake.reloads.push(fake.config.get(file(d)) ?? '')
        } else if (cmd === 'mv' && b && d) {
          fake.config.set(file(d), fake.config.get(file(b)) ?? '')
          fake.config.delete(file(b))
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

  async createContainer(o: { Image: string }) {
    throw dockerErr(404, `No such image: ${o.Image}`)
  }

  getImage(ref: string) {
    return {
      inspect: async () => {
        if (!this.images.has(ref)) throw dockerErr(404, `No such image: ${ref}`)
        return { Id: `sha256:${ref}`, RepoDigests: [], Config: {} }
      },
    }
  }

  getNetwork(name: string) {
    return {
      inspect: async () => {
        const labels = this.networks.get(name)
        if (!labels) throw dockerErr(404, `network ${name} not found`)
        return { Labels: labels }
      },
      connect: async () => {},
    }
  }

  async createNetwork(o: { Name: string; Labels: Record<string, string> }) {
    this.networks.set(o.Name, o.Labels)
  }
}

let dir: string
let app: App
let fake: FakeDocker
let caddy: CaddyManager

beforeEach(() => {
  prepared.images.length = 0
  dir = mkdtempSync(join(tmpdir(), 'panel-edr-caddy-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  fake = new FakeDocker()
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
  app.settings.set('serverLanIp', '192.168.1.5')
  const t = Date.now()
  db.run(
    `INSERT INTO domains (id, name, cert_mode, created_at, updated_at) VALUES ('dom_0000000001', 'example.com', 'internal', 1, 1)`,
  )
  db.run(
    `INSERT INTO dns_credentials (id, provider, label, token, created_at, updated_at)
     VALUES ('crd_0000000001', 'cloudflare', 'CF', :token, 1, 1)`,
    { token: app.box.seal('cf-secret-token') },
  )
  db.run(
    `INSERT INTO domains (id, name, cert_mode, credential_id, created_at, updated_at)
     VALUES ('dom_0000000002', 'dns.example', 'dns01', 'crd_0000000001', 1, 1)`,
  )
  // a service whose deploy just made deployment #2 (container shop-web-2) the active one, proxied on both domains
  const spec = defaultSpec({ type: 'image', image: 'nginx:alpine' })
  spec.ports = [
    {
      containerPort: 80,
      protocol: 'tcp',
      name: 'http',
      proxy: [
        { domainId: 'dom_0000000001', subdomain: 'web' },
        { domainId: 'dom_0000000002', subdomain: 'web' },
      ],
      host: null,
    },
  ]
  db.run(
    `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_shop', 'shop', 'Shop', :t, :t)`,
    {
      t,
    },
  )
  db.run(
    `INSERT INTO services (id, project_id, slug, name, spec, next_seq, created_at, updated_at)
     VALUES ('svc_0000000001', 'prj_shop', 'web', 'Web', :spec, 3, :t, :t)`,
    { spec: storeSpec(app.box, spec), t },
  )
  db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, strategy, spec, env, container_name, created_at)
     VALUES ('dep_0000000002', 'svc_0000000001', 2, 'active', 'apply', 'start-first', :spec, :env, 'shop-web-2', :t)`,
    { spec: storeSpec(app.box, spec), env: app.box.seal('{}'), t },
  )
  db.run(`UPDATE services SET active_deployment_id = 'dep_0000000002' WHERE id = 'svc_0000000001'`)
  caddy = new CaddyManager(app)
})

afterEach(() => {
  // not awaited: a test may have left fake timers on, under which stop()'s time limit never ends
  void caddy.stop()
  vi.useRealTimers()
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
})

const lastReload = () => JSON.parse(fake.reloads.at(-1) ?? 'null') as unknown
const dnsChallenges = (config: unknown) => JSON.stringify(config).match(/"challenges"/g)?.length ?? 0

describe('while the Caddy image with the DNS modules is built', () => {
  it('the running stock Caddy takes the new routes, without the DNS-01 policies it cannot load', async () => {
    const running = fake.add(NAME, STOCK_IMAGE)
    const result = await caddy.apply()
    expect(result).toEqual({ live: true })
    expect(prepared.images).toEqual([DNS_IMAGE])
    expect(fake.reloads).toHaveLength(1)
    const config = JSON.stringify(lastReload())
    expect(config).toContain('"dial":"shop-web-2:80"')
    expect(config).toContain('web.dns.example')
    expect(config).not.toContain('cf-secret-token')
    expect(dnsChallenges(lastReload())).toBe(0)
    // the file it starts from after a restart is that config too
    expect(fake.config.get('space-station.json')).toBe(fake.reloads[0])
    expect(caddy.status()).toMatchObject({
      state: 'preparing',
      activity: 'Building the Caddy image with DNS modules',
      image: STOCK_IMAGE,
      error: null,
      routes: 2,
    })
    expect(caddy.status().warnings).toContain(
      'dns.example: no certificate until the Caddy image with the DNS modules is ready',
    )
    expect(caddy.status().warnings.join('\n')).not.toContain('has no DNS API key')
    expect(fake.containers.get(running.id)).toMatchObject({ name: NAME, running: true })
  })

  it('a Caddy on an older DNS image keeps the DNS-01 policies', async () => {
    fake.add(NAME, 'space-station/caddy-dns:2.11.8-0123abcd')
    expect(await caddy.apply()).toEqual({ live: true })
    expect(dnsChallenges(lastReload())).toBe(1)
    expect(JSON.stringify(lastReload())).toContain('cf-secret-token')
    expect(caddy.status().warnings.join('\n')).not.toContain('no certificate until')
  })

  it('keeps warning that no server LAN IP is set', async () => {
    app.settings.set('serverLanIp', '')
    fake.add(NAME, STOCK_IMAGE)
    expect(await caddy.apply()).toEqual({ live: true })
    expect(caddy.status().warnings.join('\n')).toContain('No server LAN IP is set')
  })

  it('with no Caddy running there is nothing to switch', async () => {
    expect(await caddy.apply()).toEqual({ live: true })
    expect(prepared.images).toEqual([DNS_IMAGE])
    expect(fake.reloads).toEqual([])
    expect(fake.containers.size).toBe(0)
  })
})

describe('an apply that fails', () => {
  it('says the routes are not live, and is tried again until it goes through', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fake.add(NAME, STOCK_IMAGE)
    fake.invalid = 'Error: adapting config: boom'
    const result = await caddy.apply()
    expect(result.live).toBe(false)
    expect(result.error).toContain('The new proxy config is invalid')
    expect(result.error).toContain('boom')
    expect(caddy.status()).toMatchObject({ state: 'error' })
    expect(fake.reloads).toEqual([])

    await vi.advanceTimersByTimeAsync(14_000)
    expect(fake.validations).toBe(1)
    fake.invalid = null
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(fake.reloads).toHaveLength(1))
    expect(JSON.stringify(lastReload())).toContain('shop-web-2:80')
    // back to what it was busy with
    expect(caddy.status()).toMatchObject({
      state: 'preparing',
      activity: 'Building the Caddy image with DNS modules',
      error: null,
    })
  })

  it('waits longer each time, and stops trying when the manager stops', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fake.add(NAME, STOCK_IMAGE)
    fake.invalid = 'Error: adapting config: boom'
    expect((await caddy.apply()).live).toBe(false)
    await vi.advanceTimersByTimeAsync(15_000)
    await vi.waitFor(() => expect(fake.validations).toBe(2))
    // the second try comes 30 s later
    await vi.advanceTimersByTimeAsync(29_000)
    expect(fake.validations).toBe(2)
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(fake.validations).toBe(3))

    void caddy.stop()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(fake.validations).toBe(3)
  })

  it('without a running Caddy of ours is live: nothing serves the old routes', async () => {
    // not ours: the apply refuses to touch it, and it may still route by whatever config it has
    const other = fake.add(NAME, STOCK_IMAGE)
    other.labels = {}
    const result = await caddy.apply()
    expect(result.live).toBe(true)
    expect(result.error).toContain('was not created by this Space station')
    expect(fake.reloads).toEqual([])
  })
})
