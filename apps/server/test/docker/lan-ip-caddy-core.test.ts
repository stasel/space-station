import { request as httpRequest } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootPanel, findFreePorts, type Harness } from './harness.ts'

// The managed Caddy against a server LAN IP the host does not have (TEST-NET-1, never assigned): Settings refuses
// it, and a Caddy recreated on it anyway gives way to the one that was running.

let h: Harness
const domain = `lanip${Math.floor(Math.random() * 1e6)}.localhost`
let httpPort = 0
let httpsPort = 0
const MISSING_IP = '192.0.2.50'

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

/** Plain HTTP to Caddy on the loopback: a TLS domain answers with a redirect. */
function redirectStatus(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: httpPort, path: '/', headers: { host } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })
}

/** Waits for Caddy to answer: right after a (re)start the published port may reset connections for a moment. */
const answers = (host: string) =>
  until(
    `Caddy to answer for ${host}`,
    async () => (await redirectStatus(host).catch(() => 0)) === 308,
    30_000,
  )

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

describe('the proxy and the server LAN IP', () => {
  it('warns while no LAN IP is set', async () => {
    const s = await h.api.domains.caddy.query()
    expect(s.hostIp).toBe('')
    expect(s.warnings.join('\n')).toContain('No server LAN IP is set')
  })

  it('refuses a LAN IP that ports cannot be published on', async () => {
    await expect(h.api.settings.update.mutate({ serverLanIp: MISSING_IP })).rejects.toThrow(
      /Ports cannot be published on 192\.0\.2\.50.*assign requested address/,
    )
    expect((await h.api.settings.get.query()).serverLanIp).toBe('')
  })

  it('keeps the running proxy when the new one cannot bind', async () => {
    const before = await caddyInfo()
    await answers(`web.${domain}`)
    try {
      // past the Settings check, e.g. an address that went away
      h.panel.app.settings.set('serverLanIp', MISSING_IP)
      await h.panel.app.caddy.apply()
      const s = await h.api.domains.caddy.query()
      expect(s.state).toBe('error')
      expect(s.error).toMatch(/assign requested address/)
      expect(s.error).toContain('The previous proxy was kept and is running again.')
      const after = await caddyInfo()
      expect(after.Id).toBe(before.Id)
      expect(after.State.Running).toBe(true)
      await answers(`web.${domain}`)
      // only the panel's Caddy is left: no container set aside, no validation probe
      const { docker } = h.panel.app.docker.get()
      const ours = await docker.listContainers({
        all: true,
        filters: { label: [`space-station.instance=${h.panel.app.instanceId}`] },
      })
      expect(ours.map((c) => c.Names[0])).toEqual([`/${h.panel.app.cfg.caddyContainer}`])
    } finally {
      // back to the address it runs with: nothing to recreate
      h.panel.app.settings.set('serverLanIp', '')
      await h.panel.app.caddy.apply()
    }
    expect((await h.api.domains.caddy.query()).state).toBe('running')
    expect((await caddyInfo()).Id).toBe(before.Id)
  })

  it('answers a restart at once and reports the result in the status', async () => {
    const s = await h.api.domains.restartCaddy.mutate()
    expect(s).toMatchObject({ state: 'starting', activity: 'Restarting Caddy' })
    await until('Caddy to run again', async () => (await h.api.domains.caddy.query()).state === 'running')
    await answers(`web.${domain}`)
  })
})
