import { randomBytes } from 'node:crypto'
import { defaultSpec, type ServiceSpec } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import { checkSameOrigin, isAllowedHost } from '#/auth/guards.ts'
import { hashPassword, verifyPassword } from '#/auth/password.ts'
import { volumeName } from '#/core/naming.ts'
import { containerCreateOptions, containerFingerprint, removesLiveLimit } from '#/engine/spec-to-container.ts'
import { createRedactor } from '#/security/redact.ts'
import { SecretBox } from '#/security/secretbox.ts'

const input = (spec: ServiceSpec) => ({
  instanceId: 'inst',
  projectSlug: 'shop',
  serviceSlug: 'db',
  serviceId: 'svc_1234567890',
  deploymentId: 'dep_1234567890',
  seq: 7,
  spec,
  env: { A: 'x=y', B: 'multi\nline' },
  image: 'sha256:abc',
  serverLanIp: '192.168.1.10',
})

describe('spec → container', () => {
  const spec: ServiceSpec = {
    ...defaultSpec({ type: 'image', image: 'postgres:17' }),
    ports: [
      { containerPort: 5432, protocol: 'tcp', hostPort: 15432, hostIp: '' },
      { containerPort: 5432, protocol: 'tcp', hostPort: 25432, hostIp: '127.0.0.1' },
    ],
    routes: [
      {
        domainId: 'dom_1234567890',
        subdomain: 'admin',
        containerPort: 8080,
        bufferRequests: false,
        http3: true,
      },
    ],
    mounts: [{ type: 'volume', volume: 'data', target: '/var/lib/postgresql/data', readOnly: false }],
    networking: { mode: 'bridge', shared: ['monitoring'] },
    resources: {
      ...defaultSpec({ type: 'image', image: 'x' }).resources,
      memoryMb: 512,
      ulimits: [{ name: 'nofile', soft: 65536, hard: 65536 }],
    },
  }
  it('publishes the port mappings, on the LAN IP by default, several on one container port', () => {
    const o = containerCreateOptions(input(spec))
    expect(o.name).toBe('shop-db-7')
    expect(o.HostConfig?.PortBindings).toEqual({
      '5432/tcp': [
        { HostIp: '192.168.1.10', HostPort: '15432' },
        { HostIp: '127.0.0.1', HostPort: '25432' },
      ],
    })
    // an HTTP address needs no binding: the proxy reaches the port over the edge network
    expect(Object.keys(o.ExposedPorts ?? {})).toEqual(['5432/tcp'])
    expect(o.Env).toEqual(['A=x=y', 'B=multi\nline'])
  })
  it('joins the project, shared and edge networks with private DNS aliases', () => {
    const o = containerCreateOptions(input(spec))
    // no names network: a container joins those only once it is active (private-dns.test.ts)
    expect(o.NetworkingConfig?.EndpointsConfig).toEqual({
      'p-shop': { Aliases: ['db', 'db.shop.internal'] },
      's-monitoring': { Aliases: ['db.shop.internal'] },
      'space-station-edge': { Aliases: [] },
    })
    // the hostname is a DNS name on every network: the bare slug would answer for other projects' `db`
    expect(o.Hostname).toBe('db.shop.internal')
    // volumes are the server's, not the project's: the Docker volume carries the install's prefix
    expect(o.HostConfig?.Mounts?.[0]).toMatchObject({ Type: 'volume', Source: volumeName('data') })
    expect(o.HostConfig?.MemorySwap).toBe(512 * 1024 * 1024)
    expect(o.HostConfig?.Ulimits).toEqual([{ Name: 'nofile', Soft: 65536, Hard: 65536 }])
    expect(o.Labels?.['space-station.deployment']).toBe('dep_1234567890')
  })
  it('leaves the hostname to Docker in host mode and when the private name is too long for it', () => {
    const host: ServiceSpec = { ...spec, ports: [], networking: { mode: 'host', shared: [] } }
    expect(containerCreateOptions(input(host)).Hostname).toBeUndefined()
    // 32 + 1 + 30 + ".internal" = 72 bytes; Docker refuses more than 64
    const long = { ...input(spec), projectSlug: 'p'.repeat(30), serviceSlug: 's'.repeat(32) }
    expect(containerCreateOptions(long).Hostname).toBeUndefined()
  })
  it('ignores the order of port mappings and mounts in the fingerprint', () => {
    const many: ServiceSpec = {
      ...spec,
      ports: [...spec.ports, { containerPort: 5433, protocol: 'tcp', hostPort: 15433, hostIp: '' }],
      mounts: [...spec.mounts, { type: 'volume', volume: 'logs', target: '/logs', readOnly: false }],
    }
    const reordered: ServiceSpec = {
      ...many,
      ports: [...many.ports].reverse(),
      mounts: [...many.mounts].reverse(),
    }
    expect(containerFingerprint(reordered, input(spec).env, 'img')).toBe(
      containerFingerprint(many, input(spec).env, 'img'),
    )
    expect(containerFingerprint({ ...many, mounts: spec.mounts }, input(spec).env, 'img')).not.toBe(
      containerFingerprint(many, input(spec).env, 'img'),
    )
  })
  it('uses the same fingerprint when only live-updatable settings change', () => {
    const live: ServiceSpec = {
      ...spec,
      resources: { ...spec.resources, memoryMb: 1024, cpus: 2 },
      deploy: { ...spec.deploy, restartPolicy: 'always' },
      networking: { ...spec.networking, shared: [] },
    }
    expect(containerFingerprint(live, input(spec).env, 'img')).toBe(
      containerFingerprint(spec, input(spec).env, 'img'),
    )
    expect(containerFingerprint(spec, { A: 'changed' }, 'img')).not.toBe(
      containerFingerprint(spec, input(spec).env, 'img'),
    )
    expect(removesLiveLimit(spec, { ...spec, resources: { ...spec.resources, memoryMb: null } })).toBe(true)
    expect(removesLiveLimit(spec, live)).toBe(false)
  })
})

describe('security helpers', () => {
  it('seals and opens values, and rejects tampering', () => {
    const box = new SecretBox(randomBytes(32))
    const sealed = box.seal('p@ss $word\n')
    expect(sealed).not.toContain('p@ss')
    expect(box.open(sealed)).toBe('p@ss $word\n')
    const parts = sealed.split('.')
    parts[3] = Buffer.from('evil').toString('base64url')
    expect(() => box.open(parts.join('.'))).toThrow()
  })
  it('redacts secrets, their URL-encoded form and long lines of multi-line secrets', () => {
    const r = createRedactor([
      'hunter2!&',
      'ab',
      '-----BEGIN KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END KEY-----',
    ])
    expect(r('login hunter2!& ok')).not.toContain('hunter2')
    expect(r(`url ${encodeURIComponent('hunter2!&')}`)).not.toContain('hunter2')
    expect(r('ab stays')).toBe('ab stays')
    expect(r('line MIIEvQIBADANBgkqhkiG9w0BAQEFAASC')).not.toContain('MIIEv')
  })
  it('hides all that secrets cover together: replaced in turn, the rest of one that overlaps another would show', () => {
    const r = createRedactor(['user:p', 'p@ssw0rd', 'ssw0'])
    expect(r('login user:p@ssw0rd failed')).toBe('login •••••• failed')
    expect(r('p@ssw0rd and user:p')).toBe('•••••• and ••••••')
    // two beside each other stay two
    expect(r('user:puser:p')).toBe('••••••••••••')
  })
  it('allows IPs, localhost and configured hostnames only', () => {
    const extra = new Set(['panel.example.com'])
    expect(isAllowedHost('192.168.1.10:3000', extra)).toBe(true)
    expect(isAllowedHost('[::1]:3000', extra)).toBe(true)
    expect(isAllowedHost('localhost:5173', extra)).toBe(true)
    expect(isAllowedHost('panel.example.com', extra)).toBe(true)
    expect(isAllowedHost('evil.attacker.test', extra)).toBe(false)
    expect(isAllowedHost(undefined, extra)).toBe(false)
  })
  it('requires a same-origin Origin for mutations', () => {
    expect(
      checkSameOrigin({ host: 'a:3000', origin: 'http://a:3000', 'sec-fetch-site': 'same-origin' }, 'http'),
    ).toBeNull()
    expect(checkSameOrigin({ host: 'a:3000', origin: 'http://evil' }, 'http')).not.toBeNull()
    expect(checkSameOrigin({ host: 'a:3000' }, 'http')).not.toBeNull()
    expect(
      checkSameOrigin({ host: 'a:3000', origin: 'http://a:3000', 'sec-fetch-site': 'cross-site' }, 'http'),
    ).not.toBeNull()
  })
  it('hashes and verifies passwords', async () => {
    const h = await hashPassword('correct horse battery')
    expect(h.startsWith('$argon2id$') || h.startsWith('$scrypt$')).toBe(true)
    expect(await verifyPassword('correct horse battery', h)).toBe(true)
    expect(await verifyPassword('wrong', h)).toBe(false)
  })
})

describe('nightly database backup', () => {
  it('writes a dated, owner-only copy and keeps the newest seven', async () => {
    const { mkdtempSync, readdirSync, rmSync, statSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { DatabaseSync } = await import('node:sqlite')
    const { nightlyBackup } = await import('#/db/migrate.ts')
    const dir = mkdtempSync(join(tmpdir(), 'panel-backup-'))
    const db = new DatabaseSync(join(dir, 'space-station.db'))
    try {
      db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('kept')")
      const backups = join(dir, 'backups')
      for (let day = 1; day <= 9; day++) nightlyBackup(db, backups, 7, new Date(Date.UTC(2026, 0, day)))
      // the same day again replaces that day's copy
      const last = nightlyBackup(db, backups, 7, new Date(Date.UTC(2026, 0, 9)))
      expect(readdirSync(backups).sort()).toEqual([
        'space-station-2026-01-03.db',
        'space-station-2026-01-04.db',
        'space-station-2026-01-05.db',
        'space-station-2026-01-06.db',
        'space-station-2026-01-07.db',
        'space-station-2026-01-08.db',
        'space-station-2026-01-09.db',
      ])
      expect(statSync(last).mode & 0o777).toBe(0o600)
      const copy = new DatabaseSync(last, { readOnly: true })
      expect(copy.prepare('SELECT v FROM t').get()).toEqual({ v: 'kept' })
      copy.close()
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
