import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DNS_IMAGE, STOCK_IMAGE } from '#/caddy/image.ts'
import { EDGE_NETWORK } from '#/core/naming.ts'
import { baseLabels } from '#/docker/labels.ts'
import { bootPanel, findFreePorts, type Harness, waitForDeployment } from './harness.ts'

let h: Harness
let projectId = ''
const project = `itest${Math.floor(Math.random() * 1e6)}`
const domain = `${project}.localhost`
let httpPort = 0
let httpsPort = 0
let rootCa = ''

interface Reply {
  status: number
  body: string
  location?: string
  altSvc?: string
}

/**
 * Caddy's internal root certificate, fetched once Caddy has made it. Never an empty `ca`: Node would fall back to its
 * default roots, and every request to Caddy would fail on its certificate.
 */
async function caddyRoot(): Promise<string> {
  rootCa ||= await until(
    'the internal root certificate',
    async () => (await h.api.domains.rootCertificate.query()).pem,
  )
  return rootCa
}

/** HTTPS to Caddy on the loopback, with the right SNI and Host, trusting only Caddy's internal root. */
async function viaCaddy(host: string, path = '/'): Promise<Reply> {
  const ca = await caddyRoot()
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port: httpsPort,
        path,
        servername: host,
        headers: { host },
        ca,
        timeout: 5000,
      },
      (res) => {
        let body = ''
        res.on('data', (c) => {
          body += c
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, altSvc: res.headers['alt-svc'] }))
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })
}

interface Upload {
  status: number
  /** Bytes the client had handed to the connection when the answer came. */
  sentAtAnswer: number
  altSvc?: string
}

/**
 * POSTs `bytes` to `/` through Caddy over HTTP/1.1 and notes how much of the body the client had sent when the answer
 * came. Caddy ends the request with the answer, so an error writing the rest after it is expected.
 */
async function uploadViaCaddy(host: string, bytes: number): Promise<Upload> {
  const ca = await caddyRoot()
  const chunk = Buffer.alloc(64 * 1024, 7)
  return new Promise((resolve, reject) => {
    let sent = 0
    let answered = false
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port: httpsPort,
        method: 'POST',
        path: '/',
        servername: host,
        headers: { host, 'content-type': 'application/octet-stream', 'content-length': bytes },
        ca,
        timeout: 60_000,
      },
      (res) => {
        answered = true
        const sentAtAnswer = sent
        res.resume()
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, sentAtAnswer, altSvc: res.headers['alt-svc'] }),
        )
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (err) => {
      if (!answered) reject(err)
    })
    const pump = () => {
      while (sent < bytes && !answered) {
        const n = Math.min(chunk.length, bytes - sent)
        sent += n
        if (!req.write(chunk.subarray(0, n))) {
          req.once('drain', pump)
          return
        }
      }
      req.end()
    }
    pump()
  })
}

function plainHttp(host: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: httpPort, path: '/x?y=1', headers: { host } },
      (res) => {
        res.resume()
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: '', location: res.headers.location ?? undefined }),
        )
      },
    )
    req.on('error', reject)
    req.end()
  })
}

async function until<T>(
  what: string,
  fn: () => Promise<T | null | undefined | false>,
  ms = 120_000,
): Promise<T> {
  const end = Date.now() + ms
  let last: unknown
  while (Date.now() < end) {
    try {
      const v = await fn()
      if (v) return v
    } catch (err) {
      last = err
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`Timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`)
}

beforeAll(async () => {
  const ports = await findFreePorts('http', 'https')
  httpPort = ports.http
  httpsPort = ports.https
  h = await bootPanel({
    SPACE_STATION_CADDY_HTTP_PORT: String(httpPort),
    SPACE_STATION_CADDY_HTTPS_PORT: String(httpsPort),
  })
  projectId = (await h.api.projects.create.mutate({ name: 'Proxy', slug: project })).id
})

afterAll(async () => {
  await h?.close()
})

describe('managed Caddy', () => {
  let domainId = ''
  let serviceId = ''

  it('starts Caddy when the first domain is added', async () => {
    domainId = (await h.api.domains.create.mutate({ name: domain, certMode: 'internal', credentialId: null }))
      .id
    const status = await until('Caddy to run', async () => {
      const s = await h.api.domains.caddy.query()
      if (s.state === 'error') throw new Error(s.error ?? 'error')
      return s.state === 'running' ? s : null
    })
    expect(await caddyRoot()).toContain('BEGIN CERTIFICATE')
    // the stock image, or the DNS image for good once any panel on this Docker host has built it (it is shared)
    expect([STOCK_IMAGE, DNS_IMAGE]).toContain(status.image)
  })

  it('tunnels a subdomain to the chosen container port over HTTPS', async () => {
    serviceId = (
      await h.api.services.create.mutate({
        projectId,
        name: 'Web',
        source: { type: 'image', image: 'nginx:alpine' },
        routes: [{ domainId, subdomain: 'web', containerPort: 80 }],
      })
    ).id
    const svc = await h.api.services.get.query({ id: serviceId })
    const deploy = svc.effective?.deploy
    if (!deploy) throw new Error('no deploy settings')
    await h.api.services.update.mutate({
      id: serviceId,
      change: {
        section: 'deploy',
        value: {
          ...deploy,
          watchSeconds: 2,
          healthTimeoutSeconds: 60,
          stopTimeoutSeconds: 2,
          healthcheck: { type: 'http', port: 80, path: '/' },
        },
      },
    })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    const [d] = await Promise.all(deploymentIds.map((id) => waitForDeployment(h, id)))
    expect(d?.status, d?.error ?? '').toBe('active')

    const reply = await until('the route to answer', async () => {
      const r = await viaCaddy(`web.${domain}`)
      return r.status === 200 ? r : null
    })
    expect(reply.body).toContain('Welcome to nginx')
  })

  it('redirects plain HTTP to HTTPS and answers unknown hosts with 404', async () => {
    const r = await plainHttp(`web.${domain}`)
    expect(r.status).toBe(308)
    expect(r.location).toBe(`https://web.${domain}:${httpsPort}/x?y=1`)
    const missing = await viaCaddy(`nothing.${domain}`)
    expect(missing.status).toBe(404)
    expect(missing.body).toContain('Nothing is answering')
  })

  it('reports the wildcard certificate as issued', async () => {
    const d = await until('the certificate status', async () => {
      await h.api.domains.retryCaddy.mutate()
      const list = await h.api.domains.list.query()
      const mine = list.find((x) => x.id === domainId)
      return mine?.certStatus === 'issued' ? mine : null
    })
    expect(d.certExpiresAt).toBeGreaterThan(Date.now())
  })

  it('keeps serving while a new deployment takes over (start-first)', async () => {
    const failures: string[] = []
    let ok = 0
    let stop = false
    const probe = (async () => {
      while (!stop) {
        try {
          const r = await viaCaddy(`web.${domain}`)
          if (r.status === 200) ok++
          else failures.push(`HTTP ${r.status}`)
        } catch (err) {
          failures.push(String(err))
        }
        await new Promise((r) => setTimeout(r, 100))
      }
    })()
    const { deploymentId } = await h.api.services.redeploy.mutate({ id: serviceId })
    const d = await waitForDeployment(h, deploymentId)
    // the previous container drains and stops after the cutover
    await new Promise((r) => setTimeout(r, 6000))
    stop = true
    await probe
    expect(d.status, d.error ?? '').toBe('active')
    expect(d.strategy).toBe('start-first')
    expect(failures).toEqual([])
    expect(ok).toBeGreaterThan(10)
  })

  it('forwards LAN hosts to a device outside its services, plain and HTTPS-only, with the client in X-Real-IP and the Host asked for', async () => {
    // a device that is no service: a plain Caddy answering on :8080, and over HTTPS only with a certificate of its own
    // CA on :8443, each saying the X-Real-IP and the Host it got
    const answer = (word: string) => [
      {
        handle: [
          {
            handler: 'static_response',
            body: `${word} {http.request.header.X-Real-IP} {http.request.host}`,
          },
        ],
      },
    ]
    const config = {
      admin: { disabled: true },
      apps: {
        http: {
          servers: {
            plain: { listen: [':8080'], routes: answer('plain'), automatic_https: { disable: true } },
            secure: {
              listen: [':8443'],
              routes: answer('secure'),
              automatic_https: { disable: true },
              tls_connection_policies: [{ default_sni: 'device.lan', fallback_sni: 'device.lan' }],
            },
          },
        },
        tls: {
          certificates: { automate: ['device.lan'] },
          automation: { policies: [{ subjects: ['device.lan'], issuers: [{ module: 'internal' }] }] },
        },
        pki: { certificate_authorities: { local: { install_trust: false } } },
      },
    }
    const { docker } = h.panel.app.docker.get()
    const device = await docker.createContainer({
      name: `${project}-lan-device`,
      Image: STOCK_IMAGE,
      Env: [`CONFIG=${JSON.stringify(config)}`],
      Cmd: ['sh', '-c', 'echo "$CONFIG" > /tmp/config.json && exec caddy run --config /tmp/config.json'],
      // the instance's labels: the harness removes it with the rest
      Labels: baseLabels(h.panel.app.instanceId, 'probe'),
      HostConfig: { NetworkMode: EDGE_NETWORK },
    })
    await device.start()
    const ip = (await device.inspect()).NetworkSettings.Networks[EDGE_NETWORK]?.IPAddress
    if (!ip) throw new Error('the device has no address on the edge network')

    const plain = await h.api.domains.createExternalRoute.mutate({
      domainId,
      subdomain: 'lan',
      target: `${ip}:8080`,
    })
    const secure = await h.api.domains.createExternalRoute.mutate({
      domainId,
      subdomain: 'unifi',
      target: `${ip}:8443`,
      upstreamTls: true,
    })
    const reply = (host: string) =>
      until(`${host} to answer`, async () => {
        const r = await viaCaddy(host)
        return r.status === 200 ? r : null
      })
    // the Host is the name asked for, not the device's address: a UniFi console checks a WebSocket's Origin against it
    const said = async (host: string) => (await reply(host)).body.split(' ')
    const client = expect.stringMatching(/^[0-9a-f.:]+$/)
    expect(await said(`lan.${domain}`)).toEqual(['plain', client, `lan.${domain}`])
    expect(await said(`unifi.${domain}`)).toEqual(['secure', client, `unifi.${domain}`])

    await h.api.domains.deleteExternalRoute.mutate({ id: plain.id })
    await h.api.domains.deleteExternalRoute.mutate({ id: secure.id })
    await until('the LAN host to go away', async () => (await viaCaddy(`lan.${domain}`)).status === 404)
    await device.remove({ force: true })
  })

  it('reads a whole upload before passing it on, and has browsers forget HTTP/3, when the address asks', async () => {
    // nginx refuses a body over its 1 MB limit (413) on the headers, before it reads any of it, as a speed test's
    // upload endpoint answers before it reads the upload
    const size = 32 * 1024 * 1024
    const streamed = await uploadViaCaddy(`web.${domain}`, size)
    expect(streamed.status).toBe(413)
    // Caddy streams the body and ends the request with the answer: most of the upload was never sent
    expect(streamed.sentAtAnswer).toBeLessThan(size)
    expect(streamed.altSvc).toMatch(/h3=/)

    await h.api.services.update.mutate({
      id: serviceId,
      change: {
        section: 'routes',
        value: [{ domainId, subdomain: 'web', containerPort: 80, bufferRequests: true, http3: false }],
      },
    })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    const [d] = await Promise.all(deploymentIds.map((id) => waitForDeployment(h, id)))
    expect(d?.status, d?.error ?? '').toBe('active')
    expect(d?.strategy).toBe('live')

    const buffered = await until('the buffered route', async () => {
      const r = await uploadViaCaddy(`web.${domain}`, size)
      return r.altSvc === 'clear' ? r : null
    })
    expect(buffered.status).toBe(413)
    expect(buffered.sentAtAnswer).toBe(size)
    // so do Caddy's own error pages, while nothing answers there
    await h.api.services.stop.mutate({ id: serviceId })
    const down = await until('the error page', async () => {
      const r = await viaCaddy(`web.${domain}`)
      return r.status === 502 ? r : null
    })
    expect(down.body).toContain('Nothing is answering')
    expect(down.altSvc).toBe('clear')
    await h.api.services.start.mutate({ id: serviceId })
    await until('the route to answer again', async () => (await viaCaddy(`web.${domain}`)).status === 200)
  })

  it('removes the route live when the HTTP address is removed', async () => {
    await h.api.services.update.mutate({ id: serviceId, change: { section: 'routes', value: [] } })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    const [d] = await Promise.all(deploymentIds.map((id) => waitForDeployment(h, id)))
    expect(d?.status, d?.error ?? '').toBe('active')
    expect(d?.strategy).toBe('live')
    await until('the route to go away', async () => (await viaCaddy(`web.${domain}`)).status === 404)
  })

  it('stops Caddy when the last domain is removed', async () => {
    await h.api.domains.delete.mutate({ id: domainId })
    await until('Caddy to stop', async () => (await h.api.domains.caddy.query()).state === 'stopped')
  })
})
