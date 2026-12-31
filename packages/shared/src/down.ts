/**
 * Why a service is down, in one sentence: what a notification says (apps/server/src/notify/messages.ts) and the title
 * of the banner on the service's General tab (apps/web/src/lib/down.ts), so the phone and the page say the same. It
 * holds nothing that Docker or the app wrote, as a message leaves the server: that is on the page only
 * (apps/server/src/engine/why-down.ts).
 */
import type { ContainerSnapshot } from './status.ts'

/** The statuses that are a problem to tell of. Not `stopped` (the user's own, or a job that ended) or `failed`. */
export const DOWN_STATUSES = ['crashing', 'crashed', 'oom', 'unhealthy', 'missing'] as const
export type DownStatus = (typeof DOWN_STATUSES)[number]

export const isDown = (status: string): status is DownStatus =>
  (DOWN_STATUSES as readonly string[]).includes(status)

/**
 * What the sentence is for a start that Docker refused (`startFailed`), whatever the status reads: the end and the log
 * Docker still has are those of the run before, and so is the exit code, or it is 128 in place of a 0. None of them is
 * the reason.
 */
const START_REFUSED = 'Docker could not start its container.'

/**
 * What an exit code means, for the few that mean the same whatever the app: a shell's own (126, 127), and 128 plus the
 * signal that ended it. Any other is the app's to explain.
 */
const EXIT_CODES: Readonly<Record<number, string>> = {
  126: 'a command in it cannot be run',
  127: 'a command in it was not found',
  132: "it ran an instruction this server's CPU may not have",
  134: 'it ended itself after an error',
  137: 'it was killed',
  139: 'it crashed with a segmentation fault',
  143: 'it was asked to stop',
}

/** " with exit code 137 (it was killed)", or nothing for a code that is not known. */
function withCode(code: number | null): string {
  if (code === null) return ''
  const means = EXIT_CODES[code]
  return ` with exit code ${code}${means ? ` (${means})` : ''}`
}

/** Why a service is down, from its status and what Docker says of its container. */
export function downReason(status: DownStatus, c: ContainerSnapshot | null): string {
  if (c?.startFailed) return START_REFUSED
  const code = c?.lastExitCode ?? c?.exitCode ?? null
  const restarts = c?.recentRestarts ?? 0
  switch (status) {
    case 'crashing': {
      // Docker restarts a container that ends with 0 too, which is no crash
      const [once, again] = code === 0 ? ['ended', 'ending'] : ['crashed', 'crashing']
      if (restarts === 1) return `Its container ${once}${withCode(code)}, and Docker restarted it.`
      return restarts > 1
        ? `Its container keeps ${again}${withCode(code)}: Docker restarted it ${restarts} times in the last 10 minutes.`
        : `Its container keeps ${again}${withCode(code)}, and Docker restarts it.`
    }
    case 'crashed':
      return `Its container stopped${withCode(code)}.`
    case 'oom': {
      // Docker marks the run when any process in it is killed, and keeps the mark: with another exit code than that of
      // a kill, the container went on without that process, and ended later, maybe for another reason
      const what =
        code === null || code === 137
          ? 'ran out of memory'
          : `stopped${withCode(code)}, after a process in it was killed for running out of memory`
      return restarts > 0
        ? `Its container ${what}, and was restarted ${restarts} ${restarts === 1 ? 'time' : 'times'} in the last 10 minutes.`
        : `Its container ${what}.`
    }
    case 'unhealthy':
      return 'Its container runs, but its health check fails.'
    case 'missing':
      return 'Space station cannot find its container: something else removed it, or Docker cannot read it.'
  }
}
