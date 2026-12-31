/**
 * What a service's page says of why it is down: the words of the banner on its General tab (`DownBanner` in
 * features/service-sheet.tsx), and what the other banners and the service's card then leave out, as one fact appears
 * once. The title is the sentence a notification gives (packages/shared/src/down.ts); the rest is only on the page
 * (`services.whyDown`). Pure: unit tests import it (apps/server/test/unit/web-down.test.ts).
 */
import { type ContainerSnapshot, downReason, isDown, type ServiceStatus } from '@space-station/shared'
import { plural, timeAgo } from './format.ts'
import { formatMemory } from './limits.ts'

/** What this file needs of a service, on its card or in its sheet. */
export interface DownService {
  status: ServiceStatus
  desiredState: 'running' | 'stopped'
  pendingDelete: number
  container: ContainerSnapshot | null
}

/** What this file needs of `services.whyDown`: null when Docker could not say, undefined until it has. */
export type Why =
  | {
      error: string | null
      lines: string[] | null
      check: { exitCode: number; lines: string[] } | null
      restartPolicy: { name: string; maximum: number }
      memoryBytes: number
    }
  | null
  | undefined

/**
 * The banner's title, or null for no banner. Only while the service should run: after a Stop, Docker still has the
 * error of a start it refused. Not for a staged deletion, nor while a deploy, an action or a recovery works on the
 * container. A container that is missing has the drift banner, with its fix.
 */
export function downTitle(s: DownService): string | null {
  if (s.desiredState !== 'running' || s.pendingDelete > 0) return null
  return isDown(s.status) && s.status !== 'missing' ? downReason(s.status, s.container) : null
}

/** A part of a text: as it is, or what the page marks up. `limit` links to the service's memory limit. */
export type Part =
  | string
  | { kind: 'time'; text: string; at: number }
  | { kind: 'code'; text: string }
  | { kind: 'limit'; text: string }

/** The sentences under the title, as one text: only those that apply, and that are known by now. */
export function downFacts(
  s: DownService & {
    latestDeployment: { seq: number; status: string } | null
    activeDeployment: { seq: number } | null
  },
  why: Why,
  now = Date.now(),
): Part[] {
  const facts: Part[][] = []
  const c = s.container
  // when it ended, and with how much memory, is about the run before a start that Docker refused
  const ended = !c?.startFailed && (s.status === 'crashed' || s.status === 'oom')
  if (ended && c?.state !== 'running' && c?.state !== 'restarting') {
    if (c?.finishedAt)
      facts.push([
        'It stopped ',
        // never "in a moment", for a browser whose clock is behind the server's
        { kind: 'time', text: timeAgo(Math.min(c.finishedAt, now), now), at: c.finishedAt },
        '.',
      ])
    const policy = why?.restartPolicy
    if (policy?.name === 'no')
      facts.push(['Docker does not restart it: its restart policy is ', { kind: 'code', text: 'no' }, '.'])
    else if (c && policy && policy.maximum > 0 && c.restartCount >= policy.maximum)
      facts.push([`Docker gave up after ${plural(c.restartCount, 'restart')}.`])
  }
  // not for one that waits for its next try with a clean record: its limit was changed since it ran out of memory
  if (ended && s.status === 'oom' && why && (c?.state !== 'restarting' || c.lastRestartOom))
    facts.push(
      why.memoryBytes > 0
        ? ['Its memory limit is ', { kind: 'limit', text: formatMemory(why.memoryBytes / 2 ** 20) }, '.']
        : ['It has no memory limit, so the server itself ran out.'],
    )
  // a check that printed something says it in the box
  if (s.status === 'unhealthy' && why?.check && why.check.lines.length === 0)
    facts.push([`The last check ended with exit code ${why.check.exitCode}.`])
  // or what follows reads as why the newer one failed
  if (s.latestDeployment?.status === 'failed' && s.activeDeployment)
    facts.push([`This is the container of deployment #${s.activeDeployment.seq}.`])
  return facts.flatMap((sentence, i) => (i > 0 ? [' ', ...sentence] : sentence))
}

/**
 * What the box shows: Docker's error, what the last health check printed, or the last lines of the log (`log`: the
 * log has more). Null for nothing to show.
 */
export function downOutput(s: DownService, why: Why): { text: string; log: boolean } | null {
  if (!why) return null
  if (s.container?.startFailed) return why.error ? { text: why.error, log: false } : null
  const log = s.status !== 'unhealthy'
  const lines = log ? why.lines : why.check?.lines
  return lines?.length ? { text: lines.join('\n'), log } : null
}

/**
 * The differences from its deployment that a service shows, in its drift banner and as its card's Drifted count: not
 * that it should run, where its status says that it went down. A container that ended with exit code 0, or is paused,
 * reads Stopped: nothing else says there that it should run, so it stays.
 */
export function shownDrift<T extends { field: string; expected: string }>(
  s: Pick<DownService, 'status'> & { drift: { items: T[] } | null },
): T[] {
  const items = s.drift?.items ?? []
  const said = s.status === 'crashed' || s.status === 'oom'
  return said ? items.filter((d) => d.field !== 'state' || d.expected !== 'running') : items
}

/** Whether "the previous one is still running" can be said beside a deployment that failed. */
export const previousRuns = (status: ServiceStatus): boolean => status === 'online' || status === 'unhealthy'
