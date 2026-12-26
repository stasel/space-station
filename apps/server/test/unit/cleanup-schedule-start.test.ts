import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type StartOptions, startPanel } from '#/bootstrap.ts'
import { loadConfig } from '#/config.ts'
import { startCleanupSchedule } from '#/engine/cleanup.ts'
import { fixedHostReader } from '#/metrics/host.ts'

// Which starts schedule the automatic cleanup (bootstrap.ts, Config.autoCleanup, StartOptions.autoCleanup): a server
// does, a development start only with SPACE_STATION_AUTO_CLEANUP=1, and a start that says autoCleanup: false never.
// The schedule itself is tested with a fake Docker in web-settings-system.test.ts. Docker is pointed at a socket that
// doesn't exist, so nothing here reaches the machine's Docker.

vi.mock('#/engine/cleanup.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#/engine/cleanup.ts')>()
  return { ...actual, startCleanupSchedule: vi.fn(actual.startCleanupSchedule) }
})

const scheduled = vi.mocked(startCleanupSchedule)
const cleanup: (() => void)[] = []
beforeEach(() => {
  // in braces: a function beforeEach returns is run as its teardown
  scheduled.mockClear()
})
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

describe('Config.autoCleanup', () => {
  it('is on in production, and in development only with SPACE_STATION_AUTO_CLEANUP=1', () => {
    expect(loadConfig({ NODE_ENV: 'production' }).autoCleanup).toBe(true)
    expect(loadConfig({}).autoCleanup).toBe(false)
    expect(loadConfig({ NODE_ENV: 'test' }).autoCleanup).toBe(false)
    expect(loadConfig({ SPACE_STATION_AUTO_CLEANUP: '1' }).autoCleanup).toBe(true)
    expect(loadConfig({ SPACE_STATION_AUTO_CLEANUP: 'true' }).autoCleanup).toBe(false)
    expect(loadConfig({ SPACE_STATION_AUTO_CLEANUP: '0' }).autoCleanup).toBe(false)
  })
})

describe('the start', () => {
  async function start(env: Record<string, string>, opts: StartOptions = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'panel-cleanup-start-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const cfg = loadConfig({
      SPACE_STATION_DATA_DIR: dir,
      SPACE_STATION_HOST: '127.0.0.1',
      SPACE_STATION_PORT: '0',
      SPACE_STATION_LOG_LEVEL: 'silent',
      SPACE_STATION_DOCKER_HOST: `unix://${join(dir, 'no-docker.sock')}`,
      ...env,
    })
    const panel = await startPanel(
      { ...cfg, port: 0, webDist: null },
      { retryDocker: false, hostReader: fixedHostReader(), ...opts },
    )
    await panel.close()
    return panel
  }

  it('of a server schedules the automatic cleanup, and close() stops it', async () => {
    const actual = await vi.importActual<typeof import('#/engine/cleanup.ts')>('#/engine/cleanup.ts')
    const stop = vi.fn()
    scheduled.mockImplementationOnce((app) => {
      const s = actual.startCleanupSchedule(app)
      return {
        stop: () => {
          stop()
          return s.stop()
        },
      }
    })
    const panel = await start({ NODE_ENV: 'production' })
    expect(scheduled).toHaveBeenCalledTimes(1)
    expect(scheduled).toHaveBeenCalledWith(panel.app)
    expect(stop).toHaveBeenCalledTimes(1)
    // what the System page's Automatic switch reads (settings.autoCleanup)
    expect(panel.app.autoCleanupScheduled).toBe(true)
  })

  it('with autoCleanup: false schedules nothing, on a server too', async () => {
    expect((await start({ NODE_ENV: 'production' }, { autoCleanup: false })).app.autoCleanupScheduled).toBe(
      false,
    )
    await start({ NODE_ENV: 'production', SPACE_STATION_AUTO_CLEANUP: '1' }, { autoCleanup: false })
    expect(scheduled).not.toHaveBeenCalled()
  })

  it('in development schedules nothing unless SPACE_STATION_AUTO_CLEANUP=1', async () => {
    expect((await start({})).app.autoCleanupScheduled).toBe(false)
    await start({ NODE_ENV: 'test' })
    expect(scheduled).not.toHaveBeenCalled()
    await start({ SPACE_STATION_AUTO_CLEANUP: '1' })
    expect(scheduled).toHaveBeenCalledTimes(1)
  })
})
