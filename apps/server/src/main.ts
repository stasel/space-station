import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startPanel } from '#/bootstrap.ts'
import { loadConfig } from '#/config.ts'
import { DataFolderInUseError } from '#/db/data-lock.ts'
import { fixedHostReader } from '#/metrics/host.ts'
import { MasterKeyError } from '#/security/secretbox.ts'

// `node src/main.ts --smoke` boots a throwaway instance and checks /api/health. It catches TypeScript that
// Node's type stripping rejects (Vitest would accept it) and any startup crash.
if (process.argv.includes('--smoke')) {
  const dir = mkdtempSync(join(tmpdir(), 'space-station-smoke-'))
  const cfg = loadConfig({
    ...process.env,
    SPACE_STATION_DATA_DIR: dir,
    SPACE_STATION_PORT: '0',
    SPACE_STATION_HOST: '127.0.0.1',
    NODE_ENV: 'test',
  })
  const panel = await startPanel(
    { ...cfg, port: 0 },
    {
      retryDocker: false,
      daemonCleanup: false,
      autoCleanup: false,
      updateSchedule: false,
      hostReader: fixedHostReader(),
    },
  )
  let ok = false
  try {
    const res = await fetch(`${panel.url}/api/health`, { headers: { host: 'localhost' } })
    ok = res.ok && ((await res.json()) as { ok: boolean }).ok
  } finally {
    await panel.close()
    rmSync(dir, { recursive: true, force: true })
  }
  console.log(ok ? 'smoke test passed' : 'smoke test FAILED')
  process.exit(ok ? 0 : 1)
}

const cfg = loadConfig()
const panel = await startPanel(cfg).catch((err: unknown) => {
  if (!(err instanceof MasterKeyError || err instanceof DataFolderInUseError)) throw err
  // what to do, not a stack trace (`docker logs space-station`)
  process.stderr.write(`\n  Space station cannot start. ${err.message}\n\n`)
  process.exit(1)
})
const { app } = panel

const users = app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n ?? 0
if (users === 0) {
  const token = app.setupToken.issue()
  app.log.warn('No admin account yet: the one-time setup token follows in plain text')
  // plain text, not a (JSON) log record: readable in `docker logs`, and not copied into structured log pipelines
  process.stderr.write(
    `\n  No admin account yet. Open Space station and use this one-time setup token:\n\n      ${token}\n\n`,
  )
}

let shuttingDown = false
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  app.log.info({ signal }, 'shutting down')
  // closing the database checkpoints its WAL, so no space-station.db-wal is left behind next to space-station.db
  const closeDb = () => {
    try {
      app.db.close()
    } catch {
      // closed already
    }
  }
  const force = setTimeout(() => {
    closeDb()
    process.exit(1)
  }, 10_000)
  force.unref()
  try {
    // running deployments wind down first: a build removes its checkout, a deploy puts the previous container back
    await app.engine.cancelAll(5_000)
    await panel.close()
  } catch (err) {
    app.log.error({ err }, 'shutting down failed')
    closeDb()
  } finally {
    process.exit(0)
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
