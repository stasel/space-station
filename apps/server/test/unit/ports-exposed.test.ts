import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultHttpCheckPort,
  defaultSpec,
  type ImageExposedPorts,
  likeliestHttpPort,
  type ServiceSpec,
  type Source,
} from '@space-station/shared'
import { TRPCError } from '@trpc/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type App, DockerHolder } from '#/app.ts'
import { saveDraft, saveSpec } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'
import {
  exposedPortsEmpty,
  exposedPortsOrigin,
  knownPorts,
  type ScannedPort,
  scanMatchesImage,
} from '../../../web/src/lib/exposed-ports.ts'
import { draftPorts } from '../../../web/src/lib/port-drafts.ts'

// ports.exposed: which image the Networking tab's exposed ports list reads, against a fake Docker that only knows the
// images a test gives it (by reference and by id) and has no way to pull, build or start anything. Then what the tab
// says about it (apps/web/src/lib/exposed-ports.ts), and the HTTP health check port it suggests.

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

const dockerError = (statusCode: number, message: string) =>
  Object.assign(new Error(`(HTTP code ${statusCode}) ${message}`), { statusCode, json: { message } })

/** Docker as far as ports.exposed may use it: inspecting images. Any other call fails the test. */
class FakeDocker {
  /** Images by every reference Docker answers inspect for: tags and ids. */
  images = new Map<string, object>()
  inspected: string[] = []

  /** An image `id` exposing these ports ("80/tcp"), tagged with `tags`. */
  add(id: string, exposed: string[], ...tags: string[]) {
    const image = {
      Id: id,
      RepoDigests: [],
      Config: { ExposedPorts: Object.fromEntries(exposed.map((p) => [p, {}])) },
    }
    for (const ref of [id, ...tags]) this.images.set(ref, image)
  }

  getImage(ref: string) {
    return {
      inspect: async () => {
        this.inspected.push(ref)
        const image = this.images.get(ref)
        if (!image) throw dockerError(404, `No such image: ${ref}`)
        return image
      },
    }
  }
}

const BUILT_TAG = 'space-station-build/shop-web:3-aaaaaaa'
const SHA = 'a'.repeat(40)

let dir: string
let app: App
let fake: FakeDocker
let ids: number

const nextId = (prefix: string) => `${prefix}_${String(++ids).padStart(10, '0')}`
const image = (ref: string): ServiceSpec => defaultSpec({ type: 'image', image: ref })
const github = (over: Partial<Extract<Source, { type: 'github' }>> = {}): ServiceSpec =>
  defaultSpec({ type: 'github', repo: 'owner/web', branch: 'main', ...over } as Source)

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
const exposed = (serviceId: string) => api().ports.exposed({ serviceId })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'panel-ports-exposed-'))
  const file = join(dir, 'space-station.db')
  migrate(file, join(dir, 'backups'), quiet as never)
  const db = new Db(file)
  fake = new FakeDocker()
  app = {
    cfg: { dataDir: dir },
    log: quiet,
    db,
    box: new SecretBox(randomBytes(32)),
    bus: { change() {} },
    docker: { get: () => ({ docker: fake }) },
    instanceId: 'unittest',
  } as unknown as App
  ids = 0
  db.run(
    `INSERT INTO projects (id, slug, name, shared_vars, created_at, updated_at) VALUES ('prj_1', 'shop', 'shop', '{}', 1, 1)`,
  )
})

afterEach(() => {
  app.db.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A service with these settings: staged only (`draft`), applied (`spec`) or both; neither for none. */
function addService(s: { spec?: ServiceSpec; draft?: ServiceSpec } = {}): string {
  const id = nextId('svc')
  app.db.run(
    `INSERT INTO services (id, project_id, slug, name, created_at, updated_at) VALUES (:id, 'prj_1', :slug, :slug, 1, 1)`,
    { id, slug: `s${ids}` },
  )
  if (s.spec) saveSpec(app, id, s.spec)
  if (s.draft) saveDraft(app, id, s.draft)
  return id
}

/** Makes a deployment of `spec` with these image fields the service's active one. */
function deploy(
  serviceId: string,
  spec: ServiceSpec,
  d: { imageId?: string | null; imageRef?: string | null; gitSha?: string | null },
): void {
  const id = nextId('dep')
  app.db.run(
    `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, image_ref, image_id, git_sha, created_at)
     VALUES (:id, :s, :seq, 'active', 'apply', :spec, :ref, :image, :sha, 1)`,
    {
      id,
      s: serviceId,
      seq: ids,
      spec: storeSpec(app.box, spec),
      ref: d.imageRef ?? null,
      image: d.imageId ?? null,
      sha: d.gitSha ?? null,
    },
  )
  app.db.run('UPDATE services SET active_deployment_id = :d WHERE id = :s', { d: id, s: serviceId })
}

/** A service applied and deployed on `ref`, its deployment running image `imageId`. */
function deployedImage(ref: string, imageId: string): string {
  const id = addService({ spec: image(ref) })
  deploy(id, image(ref), { imageId, imageRef: ref.includes(':') ? ref : `${ref}:latest` })
  return id
}

/** A GitHub service applied and deployed: its build is `sha256:built`, tagged BUILT_TAG. */
function deployedBuild(): string {
  const id = addService({ spec: github() })
  deploy(id, github(), { imageId: 'sha256:built', imageRef: BUILT_TAG, gitSha: SHA })
  return id
}

describe('ports.exposed: an image source', () => {
  it("reads Docker's copy of the image a new service names, single ports and ranges apart", async () => {
    fake.add(
      'sha256:app',
      ['443/tcp', '80/tcp', '5353/udp', ...Array.from({ length: 10 }, (_, i) => `${9000 + i}/udp`)],
      'example/app:1',
    )
    fake.add('sha256:redis', ['6379/tcp'], 'redis:latest')
    expect(await exposed(addService({ draft: image('example/app:1') }))).toEqual({
      ports: [
        { port: 80, protocol: 'tcp' },
        { port: 443, protocol: 'tcp' },
        { port: 5353, protocol: 'udp' },
      ],
      ranges: [{ start: 9000, end: 9009, protocol: 'udp' }],
      image: { origin: 'local', ref: 'example/app:1', id: 'sha256:app', commit: null },
      reason: null,
    } satisfies ImageExposedPorts)
    // a reference without a tag is Docker's :latest; the list names it as the settings do
    expect(await exposed(addService({ draft: image('redis') }))).toMatchObject({
      ports: [{ port: 6379, protocol: 'tcp' }],
      image: { origin: 'local', ref: 'redis', id: 'sha256:redis' },
    })
  })

  it('says the image is not pulled when Docker lacks it, and never pulls', async () => {
    const id = addService({ draft: image('example/app:1') })
    expect(await exposed(id)).toEqual({ ports: [], ranges: [], image: null, reason: 'not-pulled' })
    // the fake has no pull, create or build: one inspect was all
    expect(fake.inspected).toEqual(['example/app:1'])
  })

  it('reads the image the active deployment runs, which an apply keeps, even after a pull moved the tag', async () => {
    fake.add('sha256:old', ['8080/tcp'])
    fake.add('sha256:new', ['9090/tcp'], 'example/app:1')
    const id = deployedImage('example/app:1', 'sha256:old')
    expect(await exposed(id)).toEqual({
      ports: [{ port: 8080, protocol: 'tcp' }],
      ranges: [],
      image: { origin: 'deployment', ref: 'example/app:1', id: 'sha256:old', commit: null },
      reason: null,
    })
    // the tag removed from the server: the deployment's image is still there by its id
    fake.images.delete('example/app:1')
    expect((await exposed(id)).image).toMatchObject({ origin: 'deployment', id: 'sha256:old' })
  })

  it("falls back to Docker's copy of the tag when the deployment's image is gone, and to nothing after", async () => {
    fake.add('sha256:new', ['9090/tcp'], 'example/app:1')
    const id = deployedImage('example/app:1', 'sha256:old')
    expect(await exposed(id)).toMatchObject({
      ports: [{ port: 9090, protocol: 'tcp' }],
      image: { origin: 'local', id: 'sha256:new' },
    })
    fake.images.clear()
    expect(await exposed(id)).toMatchObject({ image: null, reason: 'not-pulled' })
  })

  it('follows a staged change of image, never showing the old image for the new one', async () => {
    fake.add('sha256:old', ['8080/tcp'], 'example/app:1')
    fake.add('sha256:other', ['3000/tcp'], 'example/other:2')
    const id = deployedImage('example/app:1', 'sha256:old')
    saveDraft(app, id, image('example/other:2'))
    expect(await exposed(id)).toMatchObject({
      ports: [{ port: 3000, protocol: 'tcp' }],
      image: { origin: 'local', ref: 'example/other:2', id: 'sha256:other' },
    })
    saveDraft(app, id, image('example/absent:3'))
    expect(await exposed(id)).toEqual({ ports: [], ranges: [], image: null, reason: 'not-pulled' })
    // a staged change of something else keeps the deployment's image
    saveDraft(app, id, { ...image('example/app:1'), networking: { mode: 'host', shared: [] } })
    expect((await exposed(id)).image).toMatchObject({ origin: 'deployment', id: 'sha256:old' })
  })

  it('takes a reference without a tag and the same one with :latest for one source', async () => {
    fake.add('sha256:old', ['6379/tcp'])
    fake.add('sha256:new', ['6380/tcp'], 'redis:latest')
    const id = deployedImage('redis', 'sha256:old')
    saveDraft(app, id, image('redis:latest'))
    expect((await exposed(id)).image).toMatchObject({
      origin: 'deployment',
      ref: 'redis:latest',
      id: 'sha256:old',
    })
  })
})

describe('ports.exposed: an image name with references', () => {
  const REG = 'registry.hidden'
  const written = '${{shared.REG}}/app:1'
  const shared = (secret: boolean) =>
    app.db.run(`UPDATE projects SET shared_vars = :v WHERE id = 'prj_1'`, {
      v: storeVars(app.box, { REG: { value: REG, secret, buildArg: false } }),
    })

  it('finds the image by what the name resolves to, and names it as written when that reaches a secret', async () => {
    Object.assign(app, { settings: new Settings(app.db) })
    fake.add('sha256:app', ['8080/tcp'], `${REG}/app:1`)
    const staged = addService({ draft: image(written) })
    const deployed = addService({ spec: image(written) })
    deploy(deployed, image(written), { imageId: 'sha256:app', imageRef: `${REG}/app:1` })
    const read = async () => [(await exposed(staged)).image, (await exposed(deployed)).image]

    shared(true)
    expect(await read()).toEqual([
      { origin: 'local', ref: written, id: 'sha256:app', commit: null },
      { origin: 'deployment', ref: written, id: 'sha256:app', commit: null },
    ])
    shared(false)
    expect(await read()).toMatchObject([{ ref: `${REG}/app:1` }, { ref: `${REG}/app:1` }])
  })
})

describe('ports.exposed: a GitHub source', () => {
  it("reads the active deployment's build, by id and then by its tag, with its commit", async () => {
    fake.add('sha256:built', ['3000/tcp'], BUILT_TAG)
    const id = deployedBuild()
    expect(await exposed(id)).toEqual({
      ports: [{ port: 3000, protocol: 'tcp' }],
      ranges: [],
      image: { origin: 'deployment', ref: BUILT_TAG, id: 'sha256:built', commit: SHA },
      reason: null,
    })
    fake.images.delete('sha256:built')
    fake.add('sha256:retagged', ['3000/tcp'], BUILT_TAG)
    expect((await exposed(id)).image).toMatchObject({ origin: 'deployment', id: 'sha256:retagged' })
    // the build pruned: deploying builds it again
    fake.images.clear()
    expect(await exposed(id)).toEqual({ ports: [], ranges: [], image: null, reason: 'not-built' })
  })

  it('is not built before the first deploy, and never reads an image of the same name', async () => {
    fake.add('sha256:hub', ['80/tcp'], 'owner/web:latest')
    const id = addService({ draft: github() })
    expect(await exposed(id)).toEqual({ ports: [], ranges: [], image: null, reason: 'not-built' })
    expect(fake.inspected).toEqual([])
  })

  it('keeps the build for another branch or commit of it, not for another repository, Dockerfile or source', async () => {
    fake.add('sha256:built', ['3000/tcp'], BUILT_TAG)
    const id = deployedBuild()
    saveDraft(app, id, github({ branch: 'next', commit: 'b'.repeat(40) }))
    expect((await exposed(id)).image).toMatchObject({ origin: 'deployment', commit: SHA })
    // GitHub names are not case-sensitive
    saveDraft(app, id, github({ repo: 'Owner/Web' }))
    expect((await exposed(id)).image?.origin).toBe('deployment')
    for (const other of [
      { repo: 'owner/api' },
      { dockerfile: 'Dockerfile.prod' },
      { rootDir: 'web' },
      { target: 'prod' },
    ]) {
      saveDraft(app, id, github(other))
      expect(await exposed(id), JSON.stringify(other)).toMatchObject({ image: null, reason: 'not-built' })
    }
    // a change to an image source reads that image instead
    saveDraft(app, id, image('example/app:1'))
    expect(await exposed(id)).toMatchObject({ image: null, reason: 'not-pulled' })
  })

  it("is not built after a change from an image source, whatever the image deployment's image is", async () => {
    fake.add('sha256:old', ['8080/tcp'], 'example/app:1')
    const id = deployedImage('example/app:1', 'sha256:old')
    saveDraft(app, id, github())
    expect(await exposed(id)).toEqual({ ports: [], ranges: [], image: null, reason: 'not-built' })
  })
})

describe('ports.exposed: no image to read', () => {
  it('says so for a service without readable settings', async () => {
    expect(await exposed(addService())).toEqual({ ports: [], ranges: [], image: null, reason: 'no-image' })
  })

  it('fails as other Docker queries do while Docker is unavailable, and for an unknown service', async () => {
    const id = addService({ draft: image('example/app:1') })
    const holder = new DockerHolder()
    holder.error = 'connect ENOENT /var/run/docker.sock'
    app = { ...app, docker: holder } as App
    const err = await exposed(id).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TRPCError)
    expect(err).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Docker is unavailable: connect ENOENT /var/run/docker.sock',
    })
    expect(await exposed('svc_unknown01').catch((e: unknown) => e)).toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('what the Networking tab says about the image (lib/exposed-ports.ts)', () => {
  const view = (over: Partial<ImageExposedPorts>): ImageExposedPorts => ({
    ports: [],
    ranges: [],
    image: null,
    reason: null,
    ...over,
  })
  const read = {
    origin: 'local' as const,
    ref: 'example/app:1',
    id: `sha256:${'f'.repeat(64)}`,
    commit: null,
  }
  const empty = (
    v: ImageExposedPorts | undefined,
    more: Partial<Parameters<typeof exposedPortsEmpty>[0]> = {},
  ) =>
    exposedPortsEmpty({
      view: v,
      error: null,
      image: 'example/app:1',
      ...more,
    })

  it('names the image the ports were read from', () => {
    expect(exposedPortsOrigin(undefined)).toBeNull()
    expect(exposedPortsOrigin(view({ reason: 'not-pulled' }))).toBeNull()
    expect(exposedPortsOrigin(view({ image: read }))).toBe('Read from example/app:1 on the server.')
    expect(exposedPortsOrigin(view({ image: { ...read, origin: 'deployment' } }))).toBe(
      'Read from the image of the current deployment (example/app:1).',
    )
    expect(
      exposedPortsOrigin(view({ image: { ...read, origin: 'deployment', ref: BUILT_TAG, commit: SHA } })),
    ).toBe('Read from the image the current deployment built from commit aaaaaaa.')
    expect(exposedPortsOrigin(view({ image: { ...read, ref: null } }))).toBe(
      'Read from ffffffffffff on the server.',
    )
    // a digest's 64 hex digits would run out of the info button's tooltip
    expect(
      exposedPortsOrigin(view({ image: { ...read, ref: `example/app@sha256:${'0123'.repeat(16)}` } })),
    ).toBe('Read from example/app@sha256:012301230123… on the server.')
  })

  it('says why the list is empty, in words', () => {
    expect(empty(undefined)).toBe('Reading the image…')
    expect(empty(undefined, { error: 'Docker is unavailable: connect ENOENT' })).toBe(
      "The image's ports can't be read: Docker is unavailable: connect ENOENT",
    )
    // worded for a service never deployed, a staged change of source and an image or build removed since alike
    expect(empty(view({ reason: 'not-pulled' }))).toBe(
      'example/app:1 is not on the server yet: its ports show once a deploy pulls it.',
    )
    expect(empty(view({ reason: 'not-built' }), { image: null })).toBe(
      'No image is built from these settings yet: its ports show once a deploy builds it.',
    )
    expect(empty(view({ reason: 'no-image' }))).toBe('No image to read ports from yet.')
    // the Scan button under the list offers the ports the container listens on: not suggested here too
    expect(empty(view({ image: read }))).toBe('The image exposes no ports.')
    expect(empty(view({ image: read, ranges: [{ start: 9000, end: 9009, protocol: 'udp' }] }))).toBe(
      'The image exposes only port ranges.',
    )
  })

  it('offers a scan only while the list reads the image the running container runs', () => {
    // the deployment's image runs; a staged change of source names another image, or one not on the server
    expect(scanMatchesImage(view({ image: { ...read, origin: 'deployment' } }))).toBe(true)
    expect(scanMatchesImage(view({ image: read }))).toBe(false)
    expect(scanMatchesImage(view({ reason: 'not-pulled' }))).toBe(false)
    expect(scanMatchesImage(view({ reason: 'not-built' }))).toBe(false)
    // not known yet: the scan says for itself why it can't run
    expect(scanMatchesImage(undefined)).toBe(true)
  })

  it('starts an HTTP health check of an internal service on a port its image exposes or a scan found, not 80', () => {
    // neither port mappings nor HTTP addresses
    const internal = image('example/app:1')
    const ports = (...p: [number, 'tcp' | 'udp'][]) => p.map(([port, protocol]) => ({ port, protocol }))
    expect(defaultHttpCheckPort(internal, knownPorts(view({ ports: ports([3000, 'tcp']) })))).toBe(3000)
    expect(defaultHttpCheckPort(internal, knownPorts(undefined))).toBe(80)
    // the scan adds what the image doesn't expose; the likeliest HTTP port of them wins over SSH and a database
    expect(
      defaultHttpCheckPort(
        internal,
        knownPorts(view({ ports: ports([22, 'tcp'], [5432, 'tcp']) }), [
          { port: 8080, protocol: 'tcp', loopbackOnly: false },
        ]),
      ),
    ).toBe(8080)
    // ranges are no HTTP port; UDP never is
    expect(
      defaultHttpCheckPort(
        internal,
        knownPorts(
          view({ ports: ports([53, 'udp']), ranges: [{ start: 3000, end: 3010, protocol: 'tcp' }] }),
        ),
      ),
    ).toBe(80)
    // each port once, with only its number and protocol
    const reachable = (...p: [number, 'tcp' | 'udp'][]): ScannedPort[] =>
      ports(...p).map((x) => ({ ...x, loopbackOnly: false }))
    expect(knownPorts(view({ ports: ports([80, 'tcp']) }), reachable([80, 'tcp'], [80, 'udp']))).toEqual(
      ports([80, 'tcp'], [80, 'udp']),
    )
  })

  it("puts the user's own ports first, and leaves the ones on 127.0.0.1 only out of a new HTTP address", () => {
    const ports = (...p: number[]) => p.map((port) => ({ port, protocol: 'tcp' as const }))
    // the image exposes 3000; the scan finds it on every address, and an admin port on 127.0.0.1 only
    const image3000 = view({ ports: ports(3000) })
    const scanned: ScannedPort[] = [
      { port: 3000, protocol: 'tcp', loopbackOnly: false },
      { port: 8080, protocol: 'tcp', loopbackOnly: true },
    ]
    // the proxy can't reach 8080, though it ranks above 3000; the health check's probe can
    expect(likeliestHttpPort([], knownPorts(image3000, scanned, { proxied: true }))).toBe(3000)
    expect(defaultHttpCheckPort(image('example/app:1'), knownPorts(image3000, scanned))).toBe(8080)
    // a port the image exposes but the container opens on 127.0.0.1 only is no address either
    expect(
      knownPorts(view({ ports: ports(8080) }), [{ port: 8080, protocol: 'tcp', loopbackOnly: true }], {
        proxied: true,
      }),
    ).toEqual([])
    // the only listener on 127.0.0.1: nothing to suggest for an address
    expect(likeliestHttpPort([], knownPorts(undefined, [scanned[1] as ScannedPort], { proxied: true }))).toBe(
      null,
    )

    // a port the user mapped, or gave an address, beats an EXPOSE 80 the image took over from its base
    const own = draftPorts(
      [{ containerPort: 3000, protocol: 'tcp', hostPort: 3000, hostIp: '' }],
      [{ domainId: 'd', subdomain: 'app', containerPort: 4000 }],
    )
    expect(own).toEqual(ports(3000, 4000))
    expect(likeliestHttpPort(own, ports(80))).toBe(3000)
    expect(
      likeliestHttpPort(draftPorts([], [{ domainId: 'd', subdomain: '', containerPort: 4000 }]), ports(80)),
    ).toBe(4000)
    // own ports that are no HTTP (SSH, a database) or still being typed leave the guess to the image's
    expect(
      likeliestHttpPort(
        draftPorts(
          [
            { containerPort: 22, protocol: 'tcp', hostPort: 2222, hostIp: '' },
            { containerPort: null, protocol: 'tcp', hostPort: null, hostIp: '' },
          ],
          [],
        ),
        ports(80),
      ),
    ).toBe(80)
  })
})
