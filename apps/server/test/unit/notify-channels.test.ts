import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  channelConfigSchema,
  channelOrigin,
  channelSecretProblem,
  channelUrlProblem,
  headerNameProblem,
  ntfyTopicProblem,
} from '@space-station/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cutBytes, type Outgoing, send, type Target } from '#/notify/channels.ts'

// What each channel type is sent, against a server of the test's own on 127.0.0.1, and the rules of the fields.

interface Got {
  method: string | undefined
  path: string | undefined
  headers: IncomingHttpHeaders
  body: Record<string, unknown>
}

let server: Server
let base: string
let got: Got[]
/** How the server answers; 200 by default. */
let answer: (res: ServerResponse, req: Got) => void

beforeEach(async () => {
  got = []
  answer = (res) => res.end('{}')
  server = createServer((req, res) => {
    let text = ''
    req.on('data', (c) => {
      text += c
    })
    req.on('end', () => {
      const r = {
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: text ? JSON.parse(text) : {},
      }
      got.push(r)
      answer(res, r)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise((r) => server.close(r))
})

const message: Outgoing = {
  event: 'deploy.failed',
  severity: 'error',
  title: 'Deploy failed: shop/café',
  message: 'Deployment #12 failed.\nHealth check failed',
  project: 'shop',
  service: 'api',
  path: '/projects/shop?service=api',
  at: Date.UTC(2026, 11, 23, 4),
  url: 'http://10.0.1.5:3000/projects/shop?service=api',
  instance: 'abc123',
}

const target = (over: Partial<Target>): Target => ({
  type: 'webhook',
  url: `${base}/hook`,
  topic: null,
  headerName: null,
  secret: null,
  ...over,
})

describe('requests', () => {
  it('publishes to ntfy as JSON at the root, with the token in a header only', async () => {
    const r = await send(target({ type: 'ntfy', url: base, topic: 'alerts', secret: 'tk_secret1' }), message)
    expect(r).toEqual({ ok: true, message: `${base.slice(7)} accepted it (200)` })
    expect(got).toHaveLength(1)
    expect(got[0]).toMatchObject({ method: 'POST', path: '/' })
    expect(got[0]?.headers).toMatchObject({
      authorization: 'Bearer tk_secret1',
      'content-type': 'application/json',
    })
    expect(got[0]?.body).toEqual({
      topic: 'alerts',
      title: 'Deploy failed: shop/café',
      message: message.message,
      priority: 4,
      tags: ['rotating_light'],
      click: message.url,
    })
  })

  it('leaves out the token and the link of ntfy when there is none', async () => {
    await send(target({ type: 'ntfy', url: `${base}/`, topic: 'alerts' }), {
      ...message,
      url: null,
      severity: 'success',
    })
    expect(got[0]?.path).toBe('/')
    expect(got[0]?.headers.authorization).toBeUndefined()
    expect(got[0]?.body).not.toHaveProperty('click')
    expect(got[0]?.body).toMatchObject({ priority: 3, tags: ['white_check_mark'] })
  })

  it("keeps a message under ntfy's 4,096 bytes, whatever its characters", async () => {
    await send(target({ type: 'ntfy', url: base, topic: 'alerts' }), {
      ...message,
      message: '日本'.repeat(3000),
    })
    const text = String(got[0]?.body.message)
    expect(Buffer.byteLength(text)).toBeLessThan(4096)
    expect(text.endsWith('…')).toBe(true)
    expect(text).not.toContain('\ufffd')
  })

  it('sends Gotify its message under the path it is served at', async () => {
    await send(target({ type: 'gotify', url: `${base}/gotify/`, secret: 'AppToken1' }), message)
    expect(got[0]).toMatchObject({ method: 'POST', path: '/gotify/message' })
    expect(got[0]?.headers['x-gotify-key']).toBe('AppToken1')
    expect(got[0]?.body).toEqual({
      title: message.title,
      message: message.message,
      priority: 8,
      extras: { 'client::notification': { click: { url: message.url } } },
    })
  })

  it('posts a webhook the documented payload, with its header', async () => {
    await send(target({ url: `${base}/hook?room=1`, headerName: 'X-Secret', secret: 'Bearer abcd' }), message)
    expect(got[0]).toMatchObject({ method: 'POST', path: '/hook?room=1' })
    expect(got[0]?.headers).toMatchObject({ 'x-secret': 'Bearer abcd', 'content-type': 'application/json' })
    expect(got[0]?.body).toEqual({
      event: 'deploy.failed',
      severity: 'error',
      title: message.title,
      message: message.message,
      project: 'shop',
      service: 'api',
      url: message.url,
      at: '2026-12-23T04:00:00.000Z',
      instance: 'abc123',
    })
  })
})

describe('answers', () => {
  it('does not follow a redirect: the token would go to another host', async () => {
    answer = (res, req) => {
      if (req.path === '/elsewhere') return res.end('{}')
      res.writeHead(307, { location: `${base}/elsewhere` }).end()
    }
    const r = await send(target({ headerName: 'X-Secret', secret: 'abcdef' }), message)
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/answered 307, a redirect, which is not followed/)
    expect(got).toHaveLength(1)
  })

  it("quotes ntfy's and Gotify's own reason", async () => {
    answer = (res) => res.writeHead(403).end('{"code":40301,"http":403,"error":"forbidden","link":"x"}')
    expect((await send(target({}), message)).message).toBe(`${base.slice(7)} answered 403: forbidden`)
    answer = (res) =>
      res
        .writeHead(401)
        .end(
          '{"error":"Unauthorized","errorCode":401,"errorDescription":"you need to provide a valid token"}',
        )
    expect((await send(target({}), message)).message).toBe(
      `${base.slice(7)} answered 401: you need to provide a valid token`,
    )
  })

  it('quotes no HTML page, and little of a long answer', async () => {
    answer = (res) => res.writeHead(502).end('<html><body>Bad gateway</body></html>')
    expect((await send(target({}), message)).message).toBe(`${base.slice(7)} answered 502`)
    answer = (res) => res.writeHead(500).end('x'.repeat(100_000))
    expect((await send(target({}), message)).message.length).toBeLessThan(260)
  })

  it('masks the secret a server echoes, also the token of a Bearer header', async () => {
    answer = (res, req) =>
      res
        .writeHead(400)
        .end(JSON.stringify({ error: `bad header ${req.headers['x-secret']}, token sekrit99` }))
    const r = await send(target({ headerName: 'X-Secret', secret: 'Bearer sekrit99' }), message)
    expect(r.message).toContain('answered 400: bad header')
    expect(r.message).not.toContain('sekrit99')
  })

  it('masks the secret before it cuts a long answer, so no part of it is left at the end', async () => {
    const secret = 'tk_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'
    for (const before of [160, 175, 198]) {
      answer = (res) =>
        res.writeHead(401).end(JSON.stringify({ error: `${'x'.repeat(before)} ${secret} no` }))
      const r = await send(target({ headerName: 'X-Secret', secret }), message)
      expect(r.message).toContain('answered 401: xxx')
      expect(r.message).not.toContain('tk_')
    }
  })

  it("masks a webhook's path and query, which can be its key, where the server quotes them", async () => {
    const said = async (path: string, error: (url: string) => string) => {
      answer = (res, req) => res.writeHead(404).end(JSON.stringify({ message: error(req.path ?? '') }))
      return (await send(target({ url: `${base}${path}` }), message)).message.replace(base.slice(7), 'host')
    }
    expect(await said('/hooks/KEY123?token=KEY456', (url) => `Cannot POST ${url}`)).toBe(
      'host answered 404: Cannot POST ••••••',
    )
    expect(await said('/webhook/6f1c2a7e-KEY', () => 'The webhook "6f1c2a7e-KEY" is not registered.')).toBe(
      'host answered 404: The webhook "••••••" is not registered.',
    )
    expect(await said('/hook?key=a%2Fb+c%2Fd%2Fe', () => 'a/b c/d/e is unknown')).toBe(
      'host answered 404: •••••• is unknown',
    )
    expect(await said('/hook?6f1c2a7e-KEY', () => 'unknown key 6f1c2a7e-KEY')).toBe(
      'host answered 404: unknown key ••••••',
    )
    expect(await said('/hook?code=ab+cd/ef+gh==', () => 'bad code ab+cd/ef+gh==')).toBe(
      'host answered 404: bad code ••••••',
    )
    // an address without a path has nothing to hide
    expect(await said('/', () => 'not at / here')).toBe('host answered 404: not at / here')
  })

  it('names the host, never the path or the query, of a server it cannot reach', async () => {
    const { port } = server.address() as AddressInfo
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
    const r = await send(target({ url: `http://127.0.0.1:${port}/hooks/KEY123?token=KEY456` }), message)
    expect(r).toEqual({
      ok: false,
      message: `Could not reach 127.0.0.1:${port}: the connection was refused`,
    })
    server = createServer()
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  })

  it('ends when Space station stops', async () => {
    answer = () => {}
    const ac = new AbortController()
    const sent = send(target({}), message, ac.signal)
    setTimeout(() => ac.abort(), 50)
    expect((await sent).ok).toBe(false)
  })
})

describe('cutBytes', () => {
  it('cuts at a character and counts the ellipsis', () => {
    expect(cutBytes('hello', 5)).toBe('hello')
    expect(cutBytes('hello!', 5)).toBe('he…')
    expect(cutBytes('🚀🚀🚀', 8)).toBe('🚀…')
  })
})

describe('the rules of the fields', () => {
  it('takes http and https addresses only', () => {
    for (const url of ['https://ntfy.sh', 'http://10.0.1.5:8080', 'http://[fd00::5]:80/', 'http://ntfy_1:80'])
      expect(channelUrlProblem('ntfy', url), url).toBeNull()
    for (const url of [
      '',
      'ntfy.sh',
      'ftp://ntfy.sh',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://',
    ])
      expect(channelUrlProblem('webhook', url), url).toMatch(/^Use an http:\/\/ or https:\/\/ address/)
    expect(channelUrlProblem('webhook', 'http://300.1.1.1/x')).toMatch(/not a host name or an IP address/)
    expect(channelUrlProblem('webhook', 'http://host:99999/x')).toMatch(/not a host name or an IP address/)
  })

  it('refuses a sign-in in the address, and a topic or a query where they do not belong', () => {
    expect(channelUrlProblem('webhook', 'https://me:pw@host/x')).toMatch(/Leave out the user name/)
    expect(channelUrlProblem('ntfy', 'https://ntfy.sh/alerts')).toMatch(/the topic has its own field/)
    expect(channelUrlProblem('gotify', 'https://host/gotify')).toBeNull()
    expect(channelUrlProblem('gotify', 'https://host/message?token=abc')).toMatch(/Leave out the \?/)
    expect(channelUrlProblem('webhook', 'https://host/x?room=1')).toBeNull()
    expect(channelUrlProblem('webhook', 'https://host/x#y')).toMatch(/Leave out the #/)
  })

  it('compares servers by scheme, host and port', () => {
    expect(channelOrigin('HTTPS://Ntfy.sh:443/a?b')).toBe('https://ntfy.sh')
    expect(channelOrigin('http://ntfy.sh:443')).toBe('http://ntfy.sh:443')
    expect(channelOrigin('nope')).toBeNull()
  })

  it('checks topics, header names and secrets', () => {
    expect(ntfyTopicProblem('my_alerts-1')).toBeNull()
    expect(ntfyTopicProblem('my alerts')).not.toBeNull()
    expect(headerNameProblem('X-Webhook-Secret')).toBeNull()
    expect(headerNameProblem('Bad Header')).not.toBeNull()
    expect(headerNameProblem('Content-Type')).toBe('Space station sets Content-Type itself')
    // a line break would start another header
    expect(channelSecretProblem('webhook', 'abcd\r\nHost: x')).not.toBeNull()
    expect(channelSecretProblem('webhook', 'Bearer abcd')).toBeNull()
    expect(channelSecretProblem('ntfy', 'tk_ab cd')).not.toBeNull()
    expect(channelSecretProblem('gotify', 'abc')).toBe('Use at least 4 characters')
  })

  it('trims what is pasted', () => {
    expect(
      channelConfigSchema.parse({
        type: 'ntfy',
        url: ' https://ntfy.sh ',
        topic: ' alerts ',
        secret: ' tk_1234\n',
      }),
    ).toEqual({ type: 'ntfy', url: 'https://ntfy.sh', topic: 'alerts', secret: 'tk_1234' })
  })
})
