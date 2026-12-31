/**
 * What the banner on a service's General tab says below its sentence (packages/shared/src/down.ts), of the active
 * deployment's container: Docker's own error when it refused the start, the last lines the app printed before it went
 * down, or what the last health check printed, with the restart policy and the memory limit, which say why nothing
 * starts it again and what it ran out of.
 *
 * Read from Docker when a page asks (`services.whyDown`), and stored nowhere. It stays on the page: a notification
 * leaves the server, and gets the sentence only.
 */
import { stripVTControlCharacters } from 'node:util'
import type Docker from 'dockerode'
import type { App } from '#/app.ts'
import { pageSecrets } from '#/core/env.ts'
import {
  deploymentEnv,
  deploymentSpec,
  getDeployment,
  getProject,
  listServices,
  type Service,
} from '#/core/records.ts'
import { dockerErrorMessage } from '#/docker/client.ts'
import { readContainerLogs } from '#/docker/logs.ts'
import { createRedactor } from '#/security/redact.ts'
import { withDockerHint } from './engine.ts'

/**
 * How many lines the banner shows, and how long each may be. A database client prints some 20 lines after its message:
 * the fields of the error, a brace and Node's version.
 */
const LINES = 20
const LINE_CHARS = 200
/** How many of the lines that say something are masked together, for a secret of several lines. */
const MASKED = 60
/** The log's last lines they are picked from: more than a stack trace has frames, which are left out. */
const TAIL = 2000
/** For a container that runs again: how long before the end of the last run its lines are read from, at most. */
const BEFORE_END_MS = 10_000

export interface WhyDown {
  /** Why Docker refused to start the container, with what to fix when Space station knows; null when it did not. */
  error: string | null
  /** What the run that went down printed last; null when that is not the reason, or cannot be read. */
  lines: string[] | null
  /** The last health check of a service that is unhealthy, and what it printed. */
  check: { exitCode: number; lines: string[] } | null
  /** The restart policy the container has now. `maximum`: the restarts after which Docker gives up; 0 for never. */
  restartPolicy: { name: string; maximum: number }
  /** The memory limit the container has now, in bytes; 0 for none. */
  memoryBytes: number
}

/** Null when there is no container to ask about, or no Docker to ask: the page then has the sentence alone. */
export async function whyDown(app: App, svc: Service): Promise<WhyDown | null> {
  const active = svc.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null
  const project = getProject(app, svc.projectId)
  if (!active?.container_id || !project) return null
  const info = await app.engine.states.details(active.container_id, performance.now()).catch(() => null)
  if (!info) return null
  const services = listServices(app, project.id)
  const spec = deploymentSpec(app, active)
  const redact = createRedactor(
    pageSecrets(app, project, svc.slug, services, spec, deploymentEnv(app, active)),
  )
  const st = info.State
  // what only Space station heard comes first: it is about a later start than an error Docker still has
  const refused = app.engine.states.refusedWith(info.Id) || st.Error
  // as the page judges it, by the inspect just taken
  const { status } = app.engine.status(svc)
  const ended = !refused && (status === 'crashed' || status === 'crashing' || status === 'oom')
  const printed = ended ? await printedLast(app, info) : null
  const check = !refused && status === 'unhealthy' ? st.Health?.Log?.at(-1) : undefined
  const policy = info.HostConfig?.RestartPolicy
  return {
    // never cut: Docker puts the reason last, behind the names and ids it is about
    error: refused
      ? redact(stripVTControlCharacters(dockerErrorMessage(withDockerHint(app, new Error(refused)))))
      : null,
    lines: printed && shownLines(printed, redact),
    check: check
      ? { exitCode: check.ExitCode, lines: shownLines((check.Output ?? '').split(/\r?\n|\r/), redact) }
      : null,
    restartPolicy: { name: policy?.Name || 'no', maximum: policy?.MaximumRetryCount ?? 0 },
    memoryBytes: info.HostConfig?.Memory ?? 0,
  }
}

/**
 * What the run that went down printed last; null when Docker cannot read it (the container is gone since, or its log
 * driver keeps nothing). Only that run: the log has the runs before it too, and what one of those said before a Stop or
 * another crash is not why this one ended.
 */
async function printedLast(app: App, info: Docker.ContainerInspectInfo): Promise<string[] | null> {
  try {
    const lines = await readContainerLogs(app.docker.get().docker, info.Id, lastRunPart(app, info))
    return lines.map((l) => l.m)
  } catch (err) {
    app.log.debug({ err, container: info.Id }, 'cannot read the last lines of a container that is down')
    return null
  }
}

/**
 * Where the log has the last lines of the run that went down. While the container is down, or waits for its next try,
 * Docker's StartedAt is that run's, and no moment ends it, as that would compare this clock with Docker's. Once it runs
 * again, the log goes on with the new run, and `tail` would count from its end: the lines end at the new run's start,
 * not at the end of the one before, as Docker stamps a line when it reads it, which can be after the exit. When the run
 * before began, only `states` still knows, if anything does.
 */
function lastRunPart(
  app: App,
  { Id, State: st }: Docker.ContainerInspectInfo,
): { tail?: number; since: number; until?: number } {
  const started = Date.parse(st.StartedAt)
  if (!st.Running || st.Restarting) return { tail: TAIL, since: started }
  const ended = Date.parse(st.FinishedAt)
  const began = app.engine.states.lastRunStart(Id)
  // one that did not begin before that end is the new run's: Docker's event of the crash is still on its way
  return {
    since: Math.max(ended - BEFORE_END_MS, began !== null && began < ended ? began : 0),
    until: started,
  }
}

/**
 * The last of these lines that say something: no blank ones, and no stack frames, as Node prints its message first and
 * ten frames after it. The order matters: colour codes go first, as one inside a secret would hide it from the
 * redactor; the lines are masked together, and more of them than are shown, so that a secret of several lines is found
 * whole; and a line is cut last, as that could leave a part of a secret.
 */
export function shownLines(lines: readonly string[], redact: (text: string) => string): string[] {
  const said = lines
    .map((l) => stripVTControlCharacters(l))
    .filter((l) => l.trim() !== '' && !/^\s+at /.test(l))
    .slice(-MASKED)
  if (!said.length) return []
  return redact(said.join('\n'))
    .split('\n')
    .slice(-LINES)
    .map((l) => {
      // by characters, so that none is cut in half
      const chars = [...l]
      return chars.length > LINE_CHARS ? `${chars.slice(0, LINE_CHARS).join('')}…` : l
    })
}
