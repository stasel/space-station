import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { DNS_IMAGE } from '#/caddy/image.ts'
import { CaddyManager } from '#/caddy/manager.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// Adding a DNS key through the API starts building the Caddy image with the DNS modules, before any domain uses the
// key, so the image is usually there by the time one does. Against a throwaway database, a fake DigitalOcean API in
// place of fetch and a Docker that has no Caddy yet. Nothing is built for real.

const builds = vi.hoisted(() => ({ started: [] as string[] }))
vi.mock('#/caddy/image.ts', async (importOriginal) => {
  const mod = await importOriginal<typeof import('#/caddy/image.ts')>()
  return {
    ...mod,
    prepareImage: (_app: unknown, ref: string) => {
      builds.started.push(ref)
      return new Promise<void>(() => {})
    },
  }
})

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

const dockerErr = (statusCode: number, message: string) =>
  Object.assign(new Error(`(HTTP code ${statusCode}) ${message}`), { statusCode, json: { message } })

/** A Docker with no Caddy container, and only the images in the set. */
function fakeDocker(images: Set<string>) {
  return {
    getContainer: (ref: string) => ({
      inspect: async () => {
        throw dockerErr(404, `No such container: ${ref}`)
      },
    }),
    getImage: (ref: string) => ({
      inspect: async () => {
        if (!images.has(ref)) throw dockerErr(404, `No such image: ${ref}`)
        return { Id: `sha256:${ref}`, RepoDigests: [], Config: {} }
      },
    }),
  }
}

/** DigitalOcean's domain list for a token that can read domains, in an account with none yet. */
async function fakeFetch(input: string | URL): Promise<Response> {
  const url = new URL(String(input))
  if (url.host === 'api.digitalocean.com' && url.pathname === '/v2/domains')
    return new Response(JSON.stringify({ domains: [], meta: { total: 0 } }), { status: 200 })
  return new Response(JSON.stringify({ message: 'not faked' }), { status: 404 })
}

let dir: string
let app: App
let images: Set<string>

const api = () =>
  appRouter.createCaller({
    app,
    user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
    token: 't',
    ip: '127.0.0.1',
    userAgent: 'test',
    secure: false,
    reply: {} as never,
  })

beforeEach(() => {
  builds.started.length = 0
  vi.stubGlobal('fetch', fakeFetch)
  dir = mkdtempSync(join(tmpdir(), 'space-station-caddy-image-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  images = new Set()
  app = {
    cfg: { caddyContainer: 'unit-caddy', caddyHttpPort: 80, caddyHttpsPort: 443, port: 3000, acmeCa: null },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus: { change() {} },
    settings: new Settings(db),
    docker: new DockerHolder(),
    instanceId: 'unitcimg0001',
    trustedProxies: new Set<string>(),
    allowedHosts: new Set<string>(),
  } as unknown as App
  app.docker.conn = { docker: fakeDocker(images) } as never
  app.caddy = new CaddyManager(app)
})

afterEach(async () => {
  await app.caddy.stop()
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

const addKey = () =>
  api().domains.createCredential({ provider: 'digitalocean', label: 'DO', token: 'dop_v1_0123456789abcdef' })

describe('adding a DNS key', () => {
  it('starts building the Caddy image with the DNS modules, before any domain uses it', async () => {
    const { id } = await addKey()
    expect(app.db.get('SELECT id FROM dns_credentials')).toEqual({ id })
    await vi.waitFor(() => expect(builds.started).toEqual([DNS_IMAGE]))
    // what the System page's proxy card shows
    expect(await api().domains.caddy()).toMatchObject({
      state: 'preparing',
      activity: 'Building the Caddy image with DNS modules',
      image: DNS_IMAGE,
      error: null,
    })

    // a second key does not start another build
    await api().domains.createCredential({
      provider: 'digitalocean',
      label: 'DO 2',
      token: 'dop_v1_fedcba9876543210',
    })
    await app.caddy.apply()
    expect(builds.started).toEqual([DNS_IMAGE])
  })

  it('builds nothing when the image is already here', async () => {
    images.add(DNS_IMAGE)
    await addKey()
    // waits for the apply the new key started
    await app.caddy.apply()
    expect(builds.started).toEqual([])
    expect(await api().domains.caddy()).toMatchObject({ state: 'off', activity: null, image: DNS_IMAGE })
  })
})
