import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chooseStrategy, defaultSpec, diffSpecs, type ServiceSpec, type Ulimit } from '@space-station/shared'
import type Docker from 'dockerode'
import type { FastifyBaseLogger } from 'fastify'
import { afterAll, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import type { App } from '#/app.ts'
import { getProject } from '#/core/records.ts'
import { storeSpec } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { exportCompose } from '#/engine/compose.ts'
import { detectDrift } from '#/engine/drift.ts'
import {
  containerCreateOptions,
  containerFingerprint,
  liveResources,
  removesLiveLimit,
} from '#/engine/spec-to-container.ts'
import { SecretBox } from '#/security/secretbox.ts'

// Ulimits reach the container as HostConfig.Ulimits and need a new container to change.

const source = { type: 'image', image: 'postgres:18' } as const
const spec = (ulimits: Ulimit[]): ServiceSpec => {
  const base = defaultSpec(source)
  return { ...base, resources: { ...base.resources, ulimits } }
}
const create = (s: ServiceSpec) =>
  containerCreateOptions({
    instanceId: 'inst',
    projectSlug: 'shop',
    serviceSlug: 'db',
    serviceId: 'svc_1234567890',
    deploymentId: 'dep_1234567890',
    seq: 1,
    spec: s,
    env: {},
    image: 'sha256:abc',
    serverLanIp: '',
  })

describe('ulimits on the container', () => {
  it('become HostConfig.Ulimits, -1 for unlimited', () => {
    const s = spec([
      { name: 'nproc', soft: 512, hard: 1024 },
      { name: 'memlock', soft: -1, hard: -1 },
      { name: 'nofile', soft: 65536, hard: 65536 },
    ])
    expect(create(s).HostConfig?.Ulimits).toEqual([
      { Name: 'nproc', Soft: 512, Hard: 1024 },
      { Name: 'memlock', Soft: -1, Hard: -1 },
      { Name: 'nofile', Soft: 65536, Hard: 65536 },
    ])
    // none: the daemon's defaults
    expect(create(spec([])).HostConfig?.Ulimits).toBeUndefined()
  })

  it('are never applied live: a change needs a new container', () => {
    const before = spec([{ name: 'nproc', soft: 512, hard: 1024 }])
    const after = spec([{ name: 'nproc', soft: 512, hard: 2048 }])
    expect(liveResources(after)).not.toHaveProperty('Ulimits')
    expect(removesLiveLimit(before, after)).toBe(false)
    // the engine goes live only when the fingerprints match
    const fp = (s: ServiceSpec) => containerFingerprint(s, {}, 'img')
    expect(fp(after)).not.toBe(fp(before))
    expect(fp(spec([]))).not.toBe(fp(before))
    expect(fp(spec([{ name: 'nofile', soft: 1024, hard: 4096 }]))).not.toBe(
      fp(spec([{ name: 'nofile', soft: 4096, hard: 4096 }])),
    )
    // the review agrees
    const changes = diffSpecs(before, after)
    expect(changes.map((c) => [c.label, c.impact])).toEqual([['Ulimit nproc', 'restart']])
    expect(
      chooseStrategy(
        changes.some((c) => c.impact === 'restart'),
        after,
      ),
    ).not.toBe('live')
  })

  it('hash as a set', () => {
    const a = spec([
      { name: 'nproc', soft: 512, hard: 1024 },
      { name: 'core', soft: 0, hard: 0 },
      { name: 'nofile', soft: 1024, hard: 4096 },
    ])
    const b = spec([...a.resources.ulimits].reverse())
    expect(containerFingerprint(a, {}, 'img')).toBe(containerFingerprint(b, {}, 'img'))
  })
})

describe('drift in ulimits', () => {
  const s = spec([
    { name: 'memlock', soft: -1, hard: -1 },
    { name: 'nproc', soft: 512, hard: 1024 },
  ])
  const want = create(s)
  const expected = { create: want, name: want.name, networks: new Map(), desiredState: 'running' as const }
  const reported = (ulimits: Docker.Ulimit[]) =>
    ({
      Id: 'c0ffee',
      Name: `/${want.name}`,
      Image: want.Image,
      State: { Status: 'running', Running: true, Paused: false },
      Config: { Hostname: want.Hostname, Env: [], Labels: want.Labels },
      // the daemon adds its default ulimits for the other names
      HostConfig: { ...want.HostConfig, Ulimits: [{ Name: 'core', Soft: 0, Hard: 0 }, ...ulimits] },
      NetworkSettings: { Networks: {} },
    }) as unknown as Docker.ContainerInspectInfo

  it('compares the ulimits Space station set, unlimited included', () => {
    const asSet = want.HostConfig?.Ulimits ?? []
    expect(detectDrift(expected, reported([...asSet].reverse()), [])).toEqual([])
    expect(
      detectDrift(
        expected,
        reported([
          { Name: 'memlock', Soft: 65536, Hard: 65536 },
          { Name: 'nproc', Soft: 512, Hard: -1 },
        ]),
        [],
      ),
    ).toEqual([
      {
        field: 'ulimits',
        expected: 'memlock unlimited',
        actual: 'memlock 65536',
        message: 'Ulimit memlock is 65536; the deployment says unlimited',
      },
      {
        field: 'ulimits',
        expected: 'nproc 512 soft, 1024 hard',
        actual: 'nproc 512 soft, unlimited hard',
        message: 'Ulimit nproc is 512 soft, unlimited hard; the deployment says 512 soft, 1024 hard',
      },
    ])
    expect(detectDrift(expected, reported([{ Name: 'memlock', Soft: -1, Hard: -1 }]), [])).toEqual([
      {
        field: 'ulimits',
        expected: 'nproc 512 soft, 1024 hard',
        actual: 'nproc not set',
        message: 'Ulimit nproc is not set; the deployment says 512 soft, 1024 hard',
      },
    ])
  })
})

describe('ulimits in the Compose export', () => {
  const dir = mkdtempSync(join(tmpdir(), 'panel-ulimits-'))
  const quiet = { info() {}, warn() {}, error() {} } as unknown as FastifyBaseLogger
  migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet)
  const db = new Db(join(dir, 'space-station.db'))
  const box = new SecretBox(randomBytes(32))
  const app = { db, box, settings: new Settings(db) } as unknown as App
  afterAll(() => {
    db.raw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** A running service whose active deployment stored `specJson`. */
  function deployed(projectId: string, slug: string, specJson: string): void {
    const n = `${slug}${'0'.repeat(10)}`.slice(0, 10)
    db.run(
      `INSERT INTO services (id, project_id, slug, name, desired_state, spec, active_deployment_id, next_seq,
         created_at, updated_at)
       VALUES (:id, :p, :slug, :slug, 'running', :spec, :dep, 2, 0, 0)`,
      { id: `svc_${n}`, p: projectId, slug, spec: specJson, dep: `dep_${n}` },
    )
    db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, env, created_at)
       VALUES (:id, :s, 1, 'active', 'apply', :spec, :env, 0)`,
      { id: `dep_${n}`, s: `svc_${n}`, spec: specJson, env: box.seal('{}') },
    )
  }

  it('writes one number when soft and hard are equal, and soft and hard otherwise', () => {
    db.run(
      `INSERT INTO projects (id, slug, name, shared_vars, created_at, updated_at)
       VALUES ('prj_ulimits001', 'limits', 'Limits', :shared, 0, 0)`,
      { shared: JSON.stringify({}) },
    )
    deployed('prj_ulimits001', 'equal', storeSpec(box, spec([{ name: 'nofile', soft: 65536, hard: 65536 }])))
    deployed(
      'prj_ulimits001',
      'new',
      storeSpec(
        box,
        spec([
          { name: 'nproc', soft: 512, hard: 1024 },
          { name: 'memlock', soft: -1, hard: -1 },
          { name: 'nofile', soft: 1024, hard: 65536 },
        ]),
      ),
    )
    deployed('prj_ulimits001', 'none', storeSpec(box, spec([])))
    const project = getProject(app, 'prj_ulimits001')
    if (!project) throw new Error('no project')
    const doc = parse(exportCompose(app, project, { includeSecrets: false }).yaml) as {
      services: Record<string, { ulimits?: unknown }>
    }
    // Compose names each service by its private name
    expect(doc.services['equal.limits.internal']?.ulimits).toEqual({ nofile: 65536 })
    expect(doc.services['new.limits.internal']?.ulimits).toEqual({
      nproc: { soft: 512, hard: 1024 },
      memlock: -1,
      nofile: { soft: 1024, hard: 65536 },
    })
    expect(doc.services['none.limits.internal']).toBeDefined()
    expect(doc.services['none.limits.internal']).not.toHaveProperty('ulimits')
  })
})
