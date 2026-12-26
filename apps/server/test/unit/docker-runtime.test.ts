import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startPanel } from '#/bootstrap.ts'
import { loadConfig } from '#/config.ts'
import { CALL_TIMEOUT_MS } from '#/docker/client.ts'
import { fixedHostReader } from '#/metrics/host.ts'

// The panel's start against a fake Docker socket (no real Docker) that answers some calls and never others.
const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
  vi.restoreAllMocks()
})

/** A daemon that never answers the paths `hang` matches, and answers the rest like an empty Engine 29 would. */
async function fakeDaemon(dir: string, hang: RegExp) {
  const socket = join(dir, 'docker.sock')
  const seen: string[] = []
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const daemon = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0] ?? ''
    seen.push(`${req.method} ${path}`)
    if (hang.test(path)) return
    if (path.endsWith('/version'))
      return json(res, 200, {
        Version: '29.0.0',
        ApiVersion: '1.52',
        MinAPIVersion: '1.24',
        Os: 'linux',
        Arch: 'arm64',
        KernelVersion: '6.12',
      })
    if (path.endsWith('/events')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.write('')
    }
    if (path.endsWith('/containers/json')) {
      const filters = new URL(req.url ?? '', 'http://docker').searchParams.get('filters') ?? ''
      if (!filters.includes('space-station.instance')) return json(res, 200, [])
      return json(res, 200, [
        {
          Id: 'c1',
          Names: ['/shop-api-1'],
          State: 'running',
          Status: 'Up 2 hours',
          Labels: {
            'space-station.managed': 'true',
            'space-station.role': 'service',
            'space-station.service-id': 'svc_api_000001',
          },
        },
      ])
    }
    json(res, 404, { message: 'not found' })
  })
  await new Promise<void>((r) => daemon.listen(socket, r))
  cleanup.push(() => {
    daemon.closeAllConnections()
    daemon.close()
  })
  return { socket, seen }
}

async function start(hang: RegExp) {
  const dir = mkdtempSync(join(tmpdir(), 'panel-docker-runtime-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const { socket, seen } = await fakeDaemon(dir, hang)
  // the deadlines of the Docker calls, cut to a moment
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const deadlines: number[] = []
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    deadlines.push(ms)
    return timeout(Math.min(ms, 200))
  })
  const cfg = loadConfig({
    NODE_ENV: 'test',
    SPACE_STATION_DATA_DIR: dir,
    SPACE_STATION_HOST: '127.0.0.1',
    SPACE_STATION_PORT: '0',
    SPACE_STATION_LOG_LEVEL: 'silent',
    SPACE_STATION_DOCKER_HOST: `unix://${socket}`,
  })
  const panel = await startPanel(cfg, { retryDocker: false, hostReader: fixedHostReader() })
  cleanup.push(() => panel.close())
  const health = await fetch(`${panel.url}/api/health`)
  return { panel, seen, deadlines, health: { status: health.status, body: await health.json() } }
}

describe('Space station start while Docker does not answer a call', () => {
  it("listens without the state of a container whose inspect hangs (Docker holds a stuck start's lock)", async () => {
    const { panel, seen, deadlines, health } = await start(/\/containers\/c1\/json$/)
    expect(seen).toContain('GET /v1.52/containers/c1/json')
    expect(deadlines).toContain(CALL_TIMEOUT_MS)
    expect(health).toEqual({ status: 200, body: { ok: true, docker: true } })
    expect(panel.app.docker.error).toBeNull()
    expect(panel.app.engine.states.get('c1')).toBeNull()
  })

  it('listens, and tells why, when the daemon takes the connection but never answers', async () => {
    const { panel, seen, health } = await start(/./)
    expect(seen).toEqual(['GET /version'])
    expect(health).toEqual({ status: 200, body: { ok: true, docker: false } })
    expect(panel.app.docker.error).toBe(`Docker did not answer within ${CALL_TIMEOUT_MS / 1000} s`)
  })
})
