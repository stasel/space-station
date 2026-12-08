import { request as httpRequest } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootPanel, findFreePorts, type Harness } from './harness.ts'

// A new Caddy that cannot bind its new address (TEST-NET-1, never assigned) gives way to the one that ran. Later
// applies (deploys, domain changes, the automatic tries) only reload that one, so new routes go live through it, and
// never stop it again for the same failure; Retry tries the new address again.

let h: Harness
const n = Math.floor(Math.random() * 1e6)
const domain = `kept${n}.localhost`
const later = `later${n}.localhost`
let httpPort = 0
let httpsPort = 0
const MISSING_IP = '192.0.2.51'

async function until<T>(
  what: string,
  fn: () => Promise<T | null | undefined | false>,
  ms = 120_000,
): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`Timed out waiting for ${what}`)
}

/** Plain HTTP to Caddy on the loopback: a TLS domain it routes answers with a redirect, an unknown host with 404. */
function status(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: httpPort, path: '/', headers: { host } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })
}

const redirects = (host: string) =>
  until(`Caddy to redirect ${host}`, async () => (await status(host).catch(() => 0)) === 308, 30_000)

async function caddyInfo() {
  const { docker } = h.panel.app.docker.get()
  return docker.getContainer(h.panel.app.cfg.caddyContainer).inspect()
}

beforeAll(async () => {
  const ports = await findFreePorts('http', 'https')
  httpPort = ports.http
  httpsPort = ports.https
  h = await bootPanel({
    SPACE_STATION_CADDY_HTTP_PORT: String(httpPort),
    SPACE_STATION_CADDY_HTTPS_PORT: String(httpsPort),
  })
  await h.api.domains.create.mutate({ name: domain, certMode: 'internal', credentialId: null })
  await until('Caddy to run', async () => {
    const s = await h.api.domains.caddy.query()
    if (s.state === 'error') throw new Error(s.error ?? 'error')
    return s.state === 'running'
  })
})

afterAll(async () => {
  await h?.close()
})

describe('a new proxy that cannot start', () => {
  it('leaves the old one running with the current routes, and only Retry stops it again', async () => {
    const before = await caddyInfo()
    await redirects(`web.${domain}`)
    try {
      // past the Settings check, e.g. an address that went away
      h.panel.app.settings.set('serverLanIp', MISSING_IP)
      expect(await h.panel.app.caddy.apply()).toEqual({ live: true })
      const s = await h.api.domains.caddy.query()
      expect(s.state).toBe('error')
      expect(s.error).toMatch(/assign requested address/)
      expect(s.error).toContain('The previous proxy was kept and is running again.')
      const restored = await caddyInfo()
      expect(restored.Id).toBe(before.Id)
      expect(restored.State.Running).toBe(true)

      // a new domain, and the applies deploys and the automatic tries make
      expect(await status(`web.${later}`)).toBe(404)
      await h.api.domains.create.mutate({ name: later, certMode: 'internal', credentialId: null })
      for (let i = 0; i < 3; i++) expect(await h.panel.app.caddy.apply()).toEqual({ live: true })
      const after = await caddyInfo()
      expect(after.Id).toBe(before.Id)
      // never stopped and started again
      expect(after.State.StartedAt).toBe(restored.State.StartedAt)
      await redirects(`web.${later}`)
      await redirects(`web.${domain}`)
      expect((await h.api.domains.caddy.query()).error).toContain('The previous proxy was kept')

      // Retry tries the new address once more: the old proxy is stopped for that, and comes back
      const retried = await h.api.domains.retryCaddy.mutate()
      expect(retried.state).toBe('error')
      const again = await caddyInfo()
      expect(again.Id).toBe(before.Id)
      expect(again.State.Running).toBe(true)
      expect(again.State.StartedAt).not.toBe(restored.State.StartedAt)
      await redirects(`web.${later}`)
    } finally {
      // back to the address it runs with: nothing to recreate
      h.panel.app.settings.set('serverLanIp', '')
      await h.panel.app.caddy.apply()
    }
    expect((await h.api.domains.caddy.query()).state).toBe('running')
    expect((await caddyInfo()).Id).toBe(before.Id)
  })
})
