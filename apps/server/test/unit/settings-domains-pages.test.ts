import { randomBytes } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { publicUrl } from '@space-station/shared'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { checkDomainDns, recheckAllDns } from '#/core/domains.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'
import { appRouter } from '#/trpc/router.ts'

// Settings → Server and the domains' DNS checks: the server LAN IP refuses the unspecified addresses, a new LAN IP
// forgets the DNS results checked against the old one and checks again, and the check asks for the record of the LAN
// IP's family (A or AAAA). Against a throwaway database and a stubbed resolver: no network, no Docker. Also the web
// proxy addresses (publicUrl in packages/shared), which the web app and the service cards use.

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
const dir = mkdtempSync(join(tmpdir(), 'panel-settings-domains-pages-'))
migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
const db = new Db(join(dir, 'space-station.db'))
const change = vi.fn()
const app = {
  cfg: { port: 3000, caddyHttpPort: 80, caddyHttpsPort: 443, allowedHosts: [] },
  log: quiet,
  db,
  box: new SecretBox(randomBytes(32)),
  bus: { change },
  settings: new Settings(db),
  docker: { conn: null },
  allowedHosts: new Set<string>(),
  instanceId: 'settings-domains-pages',
  caddy: { apply: vi.fn(async () => {}) },
} as unknown as App
const api = appRouter.createCaller({
  app,
  user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
  token: 't',
  ip: '127.0.0.1',
  userAgent: 'test',
  secure: false,
  reply: {} as never,
})

afterAll(() => {
  db.raw.close()
  rmSync(dir, { recursive: true, force: true })
})

/** What the LAN DNS answers for any name, per family: addresses, or the error code of the lookup. */
type Answer = string[] | 'ENODATA' | 'ENOTFOUND' | 'ETIMEOUT'
let dns: { A: Answer; AAAA: Answer }
/** The record types asked for, in order. */
let asked: string[]
/** While set, each lookup waits here until its release function is called. */
let held: (() => void)[] | null

function lookup(type: 'A' | 'AAAA') {
  return async () => {
    asked.push(type)
    if (held) {
      const queue = held
      await new Promise<void>((release) => queue.push(release))
    }
    const a = dns[type]
    if (typeof a === 'string') throw Object.assign(new Error(`query${type} ${a}`), { code: a })
    return a
  }
}

beforeEach(() => {
  dns = { A: 'ENODATA', AAAA: 'ENODATA' }
  asked = []
  held = null
  change.mockClear()
  vi.spyOn(Resolver.prototype, 'resolve4').mockImplementation(lookup('A') as never)
  vi.spyOn(Resolver.prototype, 'resolve6').mockImplementation(lookup('AAAA') as never)
})

afterEach(() => {
  vi.restoreAllMocks()
  db.run('DELETE FROM domains')
  app.settings.set('serverLanIp', '')
  vi.mocked(app.caddy.apply).mockClear()
})

interface DnsRow {
  dns_check_at: number | null
  dns_check_ok: number | null
  dns_check_message: string | null
}

/** A domain whose last DNS check passed against 192.168.1.10. */
function domain(name: string): string {
  const id = `dom_${randomBytes(6).toString('hex')}`
  db.run(
    `INSERT INTO domains (id, name, cert_mode, cert_status, dns_check_at, dns_check_ok, dns_check_message, created_at, updated_at)
     VALUES (:id, :name, 'internal', 'pending', 1, 1, :m, 1, 1)`,
    { id, name, m: `*.${name} resolves to 192.168.1.10, this server` },
  )
  return id
}

const dnsRow = (id: string) =>
  db.get<DnsRow>('SELECT dns_check_at, dns_check_ok, dns_check_message FROM domains WHERE id = :id', { id })

describe('server LAN IP', () => {
  it("refuses every spelling of 0.0.0.0 and :: with the banner's message, and keeps the address set", async () => {
    app.settings.set('serverLanIp', '192.168.1.10')
    for (const ip of ['0.0.0.0', '::', '::0', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0'])
      await expect(api.settings.update({ serverLanIp: ip }), ip).rejects.toThrow(
        `${ip} means every interface. Enter the server's own address on your LAN.`,
      )
    expect(app.settings.get('serverLanIp')).toBe('192.168.1.10')
    expect(change).not.toHaveBeenCalled()
  })

  it('still takes a real address, and empty for every interface', async () => {
    await api.settings.update({ serverLanIp: 'fd00::10' })
    expect(app.settings.get('serverLanIp')).toBe('fd00::10')
    await api.settings.update({ serverLanIp: '' })
    expect(app.settings.get('serverLanIp')).toBe('')
  })

  it('keeps the address when none is given, and leaves Caddy alone unless the address changed', async () => {
    app.settings.set('serverLanIp', '192.168.1.10')
    await api.settings.update({})
    await api.settings.update({ serverLanIp: '192.168.1.10' })
    expect(app.settings.get('serverLanIp')).toBe('192.168.1.10')
    expect(app.caddy.apply).not.toHaveBeenCalled()
    await api.settings.update({ serverLanIp: '192.168.1.11' })
    expect(app.caddy.apply).toHaveBeenCalledTimes(1)
  })

  it('ignores the certificate email an older page may still send', async () => {
    await api.settings.update({ acmeEmail: 'ops@example.com' } as never)
    expect(await api.settings.get()).not.toHaveProperty('acmeEmail')
  })
})

describe('DNS checks after a LAN IP change', () => {
  it('forgets the results at once, then records new ones checked against the new address', async () => {
    app.settings.set('serverLanIp', '192.168.1.10')
    const a = domain('a.example.com')
    const b = domain('b.example.com')
    dns.A = ['192.168.1.20']
    held = []
    await api.settings.update({ serverLanIp: '192.168.1.20' })
    // the old results said 192.168.1.10 is this server: gone before the new checks answer
    for (const id of [a, b])
      expect(dnsRow(id)).toEqual({ dns_check_at: null, dns_check_ok: null, dns_check_message: null })
    expect(change).toHaveBeenCalledWith({ kind: 'domains' })
    expect(held).toHaveLength(2)

    change.mockClear()
    for (const release of held) release()
    await vi.waitFor(() => expect(dnsRow(b)?.dns_check_ok).toBe(1))
    await vi.waitFor(() => expect(dnsRow(a)?.dns_check_ok).toBe(1))
    expect(dnsRow(a)?.dns_check_message).toBe('*.a.example.com resolves to 192.168.1.20, this server')
    expect(dnsRow(b)?.dns_check_message).toBe('*.b.example.com resolves to 192.168.1.20, this server')
    expect(change).toHaveBeenCalledWith({ kind: 'domains' })
    expect(asked).toEqual(['A', 'A'])
  })

  it('also checks the domains added before any LAN IP was set', async () => {
    const id = domain('example.com')
    dns.A = ['192.168.1.99']
    await api.settings.update({ serverLanIp: '192.168.1.20' })
    await vi.waitFor(() => expect(dnsRow(id)?.dns_check_ok).toBe(0))
    expect(dnsRow(id)?.dns_check_message).toBe(
      '*.example.com resolves to 192.168.1.99, not to this server (192.168.1.20). Point the wildcard A record at 192.168.1.20 on your LAN DNS.',
    )
  })

  it('keeps the results when the LAN IP stays the same', async () => {
    app.settings.set('serverLanIp', '192.168.1.10')
    const id = domain('example.com')
    await api.settings.update({ serverLanIp: '192.168.1.10' })
    await api.settings.update({})
    expect(dnsRow(id)).toEqual({
      dns_check_at: 1,
      dns_check_ok: 1,
      dns_check_message: '*.example.com resolves to 192.168.1.10, this server',
    })
    expect(asked).toEqual([])
  })

  it('drops the results of a recheck whose address was replaced meanwhile', async () => {
    const id = domain('example.com')
    dns.A = ['192.168.1.30']
    held = []
    app.settings.set('serverLanIp', '192.168.1.20')
    const first = recheckAllDns(app)
    app.settings.set('serverLanIp', '192.168.1.30')
    const second = recheckAllDns(app)
    const [releaseFirst, releaseSecond] = held
    releaseSecond?.()
    await second
    releaseFirst?.()
    await first
    // the first one found 192.168.1.30 "not this server": it compared with 192.168.1.20
    expect(dnsRow(id)).toMatchObject({
      dns_check_ok: 1,
      dns_check_message: '*.example.com resolves to 192.168.1.30, this server',
    })
  })
})

describe('checkDomainDns', () => {
  it('asks for the AAAA record of an IPv6 LAN IP, and matches another spelling of it', async () => {
    app.settings.set('serverLanIp', 'fd00::10')
    dns = { A: ['192.168.1.10'], AAAA: ['fd00:0:0:0:0:0:0:10'] }
    expect(await checkDomainDns(app, 'example.com')).toEqual({
      ok: true,
      message: '*.example.com resolves to fd00::10, this server',
    })
    expect(asked).toEqual(['AAAA'])
  })

  it('asks an IPv6 LAN IP for the AAAA record it lacks, and names another address', async () => {
    app.settings.set('serverLanIp', 'fd00::10')
    dns = { A: ['192.168.1.10'], AAAA: 'ENODATA' }
    const missing = await checkDomainDns(app, 'example.com')
    expect(missing.ok).toBe(false)
    expect(missing.message).toMatch(
      /^space-station-check-[0-9a-f]{8}\.example\.com does not resolve\. Add a wildcard AAAA record \*\.example\.com → fd00::10 on your LAN DNS\.$/,
    )
    dns.AAAA = ['fd00::99']
    expect(await checkDomainDns(app, 'example.com')).toEqual({
      ok: false,
      message:
        '*.example.com resolves to fd00::99, not to this server (fd00::10). Point the wildcard AAAA record at fd00::10 on your LAN DNS.',
    })
  })

  it('asks for the A record of an IPv4 LAN IP only', async () => {
    app.settings.set('serverLanIp', '192.168.1.10')
    dns = { A: ['192.168.1.10'], AAAA: ['fd00::10'] }
    expect(await checkDomainDns(app, 'example.com')).toEqual({
      ok: true,
      message: '*.example.com resolves to 192.168.1.10, this server',
    })
    expect(asked).toEqual(['A'])
  })

  it('asks for both while no LAN IP is set, a family with no record counting as no address', async () => {
    dns = { A: 'ENODATA', AAAA: ['fd00::10'] }
    expect(await checkDomainDns(app, 'example.com')).toEqual({
      ok: true,
      message: 'Resolves to fd00::10. Set the server LAN IP in Settings to check it points at this server.',
    })
    expect(asked.toSorted()).toEqual(['A', 'AAAA'])

    dns = { A: 'ENOTFOUND', AAAA: 'ENOTFOUND' }
    const none = await checkDomainDns(app, 'example.com')
    expect(none.ok).toBe(false)
    expect(none.message).toMatch(
      /does not resolve\. Add a wildcard record \*\.example\.com → the server LAN IP on your LAN DNS\.$/,
    )
  })

  it('takes a LAN IP saved as 0.0.0.0 for none, instead of comparing with it', async () => {
    app.settings.set('serverLanIp', '0.0.0.0')
    dns = { A: ['192.168.1.10'], AAAA: 'ENODATA' }
    expect(await checkDomainDns(app, 'example.com')).toEqual({
      ok: true,
      message:
        'Resolves to 192.168.1.10. Set the server LAN IP in Settings to check it points at this server.',
    })
  })

  it('reports a lookup that failed, not a missing record', async () => {
    app.settings.set('serverLanIp', '192.168.1.10')
    dns.A = 'ETIMEOUT'
    const r = await checkDomainDns(app, 'example.com')
    expect(r).toEqual({
      ok: false,
      message:
        'DNS lookup failed (ETIMEOUT). Add a wildcard A record *.example.com → 192.168.1.10 on your LAN DNS.',
    })
  })
})

describe('publicUrl', () => {
  const ports = (httpPort: number, httpsPort: number) => ({ httpPort, httpsPort })
  it("leaves out the scheme's own port", () => {
    expect(publicUrl('https', 'app.example.com', ports(80, 443))).toBe('https://app.example.com')
    expect(publicUrl('http', 'app.example.com', ports(80, 443))).toBe('http://app.example.com')
  })
  it('adds the port the proxy publishes for the scheme when it is another one', () => {
    expect(publicUrl('https', 'app.example.com', ports(8080, 8443))).toBe('https://app.example.com:8443')
    expect(publicUrl('http', 'app.example.com', ports(8080, 8443))).toBe('http://app.example.com:8080')
    expect(publicUrl('https', 'app.example.com', ports(8080, 443))).toBe('https://app.example.com')
  })
  it('has no port while the ports are not known', () => {
    expect(publicUrl('https', 'app.example.com', undefined)).toBe('https://app.example.com')
  })
})
