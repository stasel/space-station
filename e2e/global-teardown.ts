/**
 * Playwright runs the global teardown before it stops the web server, so this stops the e2e panel first (it cleans
 * up after itself on SIGTERM) and then removes whatever is still recorded in the state file: the Docker objects of
 * its instance and its data dir, for example when the server was killed outright.
 */
import { execFileSync } from 'node:child_process'
import { isAlive, readState, removeInstance, removeState } from './instance.ts'

/** Checks the command line too, so a pid reused by another process is never signalled. */
function isE2eServer(pid: number): boolean {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).includes(
      'e2e/server.ts',
    )
  } catch {
    return false
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs
  while (isAlive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 200))
}

export default async function globalTeardown(): Promise<void> {
  const state = readState()
  if (!state) return
  if (isE2eServer(state.pid)) {
    process.kill(state.pid, 'SIGTERM')
    await waitForExit(state.pid, 30_000)
  }
  const left = readState()
  if (!left) return
  const removed = await removeInstance(left)
  removeState()
  console.log(`e2e teardown removed ${removed.join(', ') || 'nothing'}`)
}
