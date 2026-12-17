import { existsSync, readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import {
  canStartFirst,
  diffSpecs,
  IN_PROGRESS_DEPLOYMENT,
  idSchema,
  SECRET_MASK,
  type SpecChange,
  type Variables,
} from '@space-station/shared'
import { z } from 'zod'
import type { App } from '#/app.ts'
import { channel, type LogLine } from '#/bus.ts'
import { deploymentSecrets, domainNames, resolveEnv, secretsFor } from '#/core/env.ts'
import { globalSecrets } from '#/core/global-vars.ts'
import {
  type DeploymentRow,
  deploymentEnv,
  deploymentSettings,
  deploymentSpec,
  getDeployment,
  getProject,
  getService,
  listServices,
  type Service,
} from '#/core/records.ts'
import { secretValues } from '#/core/specs.ts'
import { isNotFound } from '#/docker/client.ts'
import { containerLogStream, type RuntimeLine } from '#/docker/logs.ts'
import { rollbackProblems } from '#/engine/apply.ts'
import { readDeploymentLog, runtimeLogFile } from '#/engine/logger.ts'
import { createRedactor } from '#/security/redact.ts'
import { fail, notFound, protectedProcedure, router } from '../init.ts'
import { deploymentSummary, requireService } from '../views.ts'

/** How often a runtime log checks on a deployment without a container yet, or on a stopped container. */
const POLL_MS = 1500

/** Waits, or less when the signal aborts (never throws). */
const pause = (ms: number, signal: AbortSignal | undefined) =>
  delay(ms, undefined, { signal }).catch(() => undefined)

/** Container output of a deployment whose container is gone (or never existed). */
function savedRuntimeLog(app: App, d: DeploymentRow, tail: number): { lines: RuntimeLine[]; note: string } {
  const file = runtimeLogFile(app, d.id)
  if (existsSync(file)) {
    const lines = readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as RuntimeLine)
    return { lines: lines.slice(-tail), note: 'The container was removed; showing its saved last lines' }
  }
  // container_name stays when retention removes the container
  return {
    lines: [],
    note: d.container_name ? 'The container was removed' : 'This deployment has no container',
  }
}

const logInput = z.object({ id: idSchema, kind: z.enum(['deploy', 'build']).default('deploy') })

/** Variables the panel sets itself whose value is only known when the deploy runs: never a difference. */
const UNTRACKED_ENV = new Set(['SPACE_STATION_GIT_SHA'])

/** The service's variables that are secret now: in its applied settings or in its staged ones. */
const secretKeysNow = (svc: Service): Set<string> =>
  new Set(
    [svc.spec, svc.draft].flatMap((spec) =>
      Object.entries(spec?.variables ?? {}).flatMap(([k, v]) => (v.secret ? [k] : [])),
    ),
  )

const own = (vars: Variables, key: string) => (Object.hasOwn(vars, key) ? vars[key] : undefined)

/**
 * A settings diff of two snapshots as the browser may see it today. A variable that is secret now (`secretKeys`)
 * shows no value, even where both snapshots had it plain (made secret since, its value kept), and no text holds a
 * value that is secret now (`redact`), e.g. inside another variable or a command.
 */
function hideSecrets(
  changes: SpecChange[],
  before: Variables,
  after: Variables,
  secretKeys: ReadonlySet<string>,
  redact: (text: string) => string,
): SpecChange[] {
  return changes.map((c) => {
    const out = { ...c }
    if (c.section === 'variables' && secretKeys.has(c.label)) {
      out.secret = true
      const b = own(before, c.label)
      const a = own(after, c.label)
      // only its flags changed (plain → secret): the texts name the flags, not the value
      if (!b || !a || b.value !== a.value) {
        out.before = b ? SECRET_MASK : null
        out.after = a ? (b ? 'new value' : SECRET_MASK) : null
      }
    }
    if (out.before !== null) out.before = redact(out.before)
    if (out.after !== null) out.after = redact(out.after)
    return out
  })
}

export const deploymentsRouter = router({
  list: protectedProcedure
    .input(z.object({ serviceId: idSchema, limit: z.number().int().min(1).max(200).default(50) }))
    .query(({ ctx, input }) => {
      const svc = requireService(ctx.app, input.serviceId)
      const rows = ctx.app.db.all<DeploymentRow>(
        'SELECT * FROM deployments WHERE service_id = :s ORDER BY seq DESC LIMIT :l',
        {
          s: svc.id,
          l: input.limit,
        },
      )
      return rows.map((r) => ({ ...deploymentSummary(r), active: r.id === svc.activeDeploymentId }))
    }),

  get: protectedProcedure.input(z.object({ id: idSchema })).query(({ ctx, input }) => {
    const { app } = ctx
    const d = getDeployment(app, input.id) ?? notFound('Deployment')
    const svc = requireService(app, d.service_id)
    const prev = app.db.get<DeploymentRow>(
      `SELECT * FROM deployments WHERE service_id = :s AND seq < :seq AND status IN ('active', 'superseded', 'removed') ORDER BY seq DESC LIMIT 1`,
      { s: d.service_id, seq: d.seq },
    )
    const domains = domainNames(app)
    const steps = app.db.all<{
      id: number
      step: string
      status: string
      detail: string | null
      started_at: number
      finished_at: number | null
    }>(
      'SELECT id, step, status, detail, started_at, finished_at FROM deployment_steps WHERE deployment_id = :d ORDER BY id',
      { d: d.id },
    )
    const project = getProject(app, svc.projectId) ?? notFound('Project')
    const services = listServices(app, project.id)
    // the settings as written, references and all, as the diff compares them
    const spec = deploymentSettings(app, d)
    // stored redacted with the secrets of their time; redacted again with today's (staged ones too), for a value made
    // secret since. The settings diff too: it holds the values of the snapshots, which may have been plain then
    const redact = createRedactor([
      ...deploymentSecrets(app, project, services, spec, deploymentEnv(app, d)),
      ...secretsFor(project, services, { staged: true }),
    ])
    for (const s of steps) if (s.detail) s.detail = redact(s.detail)
    const prevSpec = prev ? deploymentSettings(app, prev) : null
    return {
      ...deploymentSummary(d),
      /** Names downloaded logs. */
      serviceSlug: svc.slug,
      active: d.id === svc.activeDeploymentId,
      steps,
      changes: prevSpec
        ? hideSecrets(
            diffSpecs(prevSpec, spec, { domainName: (id) => domains.get(id) }),
            prevSpec.variables,
            spec.variables,
            secretKeysNow(svc),
            redact,
          )
        : [],
      previousSeq: prev?.seq ?? null,
    }
  }),

  cancel: protectedProcedure.input(z.object({ id: idSchema })).mutation(({ ctx, input }) => {
    if (!ctx.app.engine.cancel(input.id)) fail('This deployment is not running')
    return { ok: true }
  }),

  /**
   * One log of a deployment: its deploy steps (`kind` 'deploy', the default) or the output of its image build (a
   * GitHub source's, 'build'). The stored history, then live lines until the deployment finishes.
   */
  log: protectedProcedure.input(logInput).subscription(async function* ({ ctx, input, signal }) {
    const { app } = ctx
    const d = getDeployment(app, input.id) ?? notFound('Deployment')
    const ch = channel<LogLine[] | 'done'>(signal)
    const offLine = app.bus.onDeploymentLog(d.id, (l) => {
      if (l.k === input.kind) ch.push([l])
    })
    const offDone = app.bus.onDeploymentDone(d.id, () => ch.push('done'))
    try {
      const history = readDeploymentLog(app, d.id, input.kind)
      let last = history.at(-1)?.n ?? 0
      yield { lines: history, done: false }
      const current = getDeployment(app, d.id)
      if (!current || (!IN_PROGRESS_DEPLOYMENT.has(current.status) && current.started_at === null)) {
        // gone, or it never ran (cancelled while queued, or its variables did not resolve): nothing more comes
        yield { lines: [], done: true }
        return
      }
      // the final status is written before the engine is done with a deployment: after a start-first switch-over
      // ('active') it still drains and stops the previous container, and logs that. Finished = the engine let go of it
      // (the listeners above were attached before the history was read, so no line in between is lost).
      if (!IN_PROGRESS_DEPLOYMENT.has(current.status))
        void app.engine.whenDone(d.id).then(() => ch.push('done'))
      for await (const item of ch.iterator) {
        if (item === 'done') {
          yield { lines: [], done: true }
          return
        }
        const fresh = item.filter((l) => l.n > last)
        if (fresh.length) {
          last = fresh.at(-1)?.n ?? last
          yield { lines: fresh, done: false }
        }
      }
    } finally {
      offLine()
      offDone()
    }
  }),

  /**
   * Container output of a deployment (or of the active one), following new lines while it runs. It keeps following
   * across stops and restarts (a crash its restart policy undoes, Restart, Stop then Start): each time the container
   * runs again the log is re-opened where it left off. While the deployment still pulls or builds, it waits for the
   * container to be created.
   */
  runtimeLog: protectedProcedure
    .input(
      z.object({
        serviceId: idSchema,
        deploymentId: idSchema.optional(),
        tail: z.number().int().min(1).max(10_000).default(500),
      }),
    )
    .subscription(async function* ({ ctx, input, signal }) {
      const { app } = ctx
      const svc = requireService(app, input.serviceId)
      const id = input.deploymentId ?? svc.activeDeploymentId ?? ''
      let d = getDeployment(app, id)
      if (!d) {
        yield { lines: [] as RuntimeLine[], note: 'No deployment yet' as string | null }
        return
      }
      if (!d.container_id && IN_PROGRESS_DEPLOYMENT.has(d.status)) {
        yield { lines: [], note: 'Waiting for the container to be created…' }
        while (d && !d.container_id && IN_PROGRESS_DEPLOYMENT.has(d.status)) {
          await pause(POLL_MS, signal)
          if (signal?.aborted) return
          d = getDeployment(app, id)
        }
        if (!d) return
        if (d.container_id) yield { lines: [], note: null }
      }
      const containerId = d.container_id
      if (!containerId) {
        yield savedRuntimeLog(app, d, input.tail)
        return
      }
      const gone = { lines: [], note: 'The container no longer exists' }

      let tail: number | undefined = input.tail
      let since: number | undefined
      /** The newest line's time, and how many times each line was seen at that millisecond. */
      let lastT: number | undefined
      let atLast = new Map<string, number>()
      let note: string | null = null
      while (!signal?.aborted) {
        const { docker } = app.docker.get()
        const opened = Date.now()
        // Docker's `since` includes its own millisecond: the lines of it seen before are dropped
        const repeat = since === undefined ? new Map<string, number>() : new Map(atLast)
        try {
          for await (const batch of containerLogStream(docker, containerId, {
            tail,
            since,
            follow: true,
            signal,
          })) {
            const fresh: RuntimeLine[] = []
            for (const l of batch) {
              const key = `${l.s}\n${l.m}`
              const left = l.t === since ? (repeat.get(key) ?? 0) : 0
              if (left > 0) {
                repeat.set(key, left - 1)
                continue
              }
              if (lastT === undefined || l.t > lastT) {
                lastT = l.t
                atLast = new Map()
              }
              if (l.t === lastT) atLast.set(key, (atLast.get(key) ?? 0) + 1)
              fresh.push(l)
            }
            if (fresh.length || note !== null) yield { lines: fresh, note: null }
            note = null
          }
        } catch (err) {
          if (!isNotFound(err)) throw err
          yield gone
          return
        }
        if (signal?.aborted) return
        // the stream ended: the container stopped (or is between a crash and its restart)
        while (true) {
          let state: { Status: string; Running: boolean; Restarting: boolean }
          try {
            state = (await docker.getContainer(containerId).inspect()).State
          } catch (err) {
            if (!isNotFound(err)) throw err
            yield gone
            return
          }
          if (state.Running && !state.Restarting) break
          const current = getDeployment(app, id)
          const followed =
            !!current &&
            (IN_PROGRESS_DEPLOYMENT.has(current.status) || getService(app, svc.id)?.activeDeploymentId === id)
          if (!followed) {
            // an older deployment's container: nothing starts it again
            yield { lines: [], note: 'Container stopped' }
            return
          }
          const text = state.Restarting
            ? 'Container restarting…'
            : state.Status === 'created'
              ? 'Waiting for the container to start…'
              : 'Container stopped; waiting for it to start…'
          if (note !== text) {
            note = text
            yield { lines: [], note }
          }
          await pause(POLL_MS, signal)
          if (signal?.aborted) return
        }
        if (note !== null) {
          note = null
          yield { lines: [], note: null }
        }
        // a stream that ended at once on a running container: don't spin
        if (Date.now() - opened < POLL_MS) await pause(POLL_MS, signal)
        if (lastT !== undefined) {
          since = lastT
          tail = undefined
        }
      }
    }),

  /**
   * What rolling back to a deployment changes, from the service's current settings: the settings diff (secret
   * values masked, those secret now too), and the variables whose deployed values differ (shared and referenced ones
   * too), by name only. `problems`: what the rollback is refused for (as an apply of those settings would be);
   * `warnings`: what could not be checked. `strategy`: how the rollback replaces the container, as the engine will
   * choose it (a rollback always starts a new container, never updates one in place); `running`: whether the
   * current container runs, which a 'recreate' stops first.
   */
  rollbackPreview: protectedProcedure
    .input(z.object({ deploymentId: idSchema }))
    .query(async ({ ctx, input }) => {
      const { app } = ctx
      const target = getDeployment(app, input.deploymentId) ?? notFound('Deployment')
      const svc = requireService(app, target.service_id)
      const project = getProject(app, svc.projectId) ?? notFound('Project')
      const services = listServices(app, project.id)
      // the settings a rollback restores, as written: compared with the current ones
      const targetSpec = deploymentSettings(app, target)
      const domains = domainNames(app)
      const secrets = [
        ...secretsFor(project, services),
        ...secretsFor(project, services, { staged: true }),
        ...globalSecrets(app),
        ...secretValues(targetSpec.variables),
      ].filter((v) => v.length >= 4)
      const changes = hideSecrets(
        diffSpecs(svc.spec, targetSpec, { domainName: (id) => domains.get(id) }),
        svc.spec?.variables ?? {},
        targetSpec.variables,
        secretKeysNow(svc),
        createRedactor(secrets),
      )
      // what a deploy of the current settings resolves to, against what the rollback deploys (its snapshot)
      let now: Record<string, string> = {}
      try {
        now = resolveEnv(app, project, services, svc.slug, { staged: false, domains }).env
      } catch {
        // never applied: every variable of the snapshot is new
      }
      const then = deploymentEnv(app, target)
      const listed = new Set(changes.filter((c) => c.section === 'variables').map((c) => c.label))
      const isSecret = (key: string) =>
        Boolean(svc.spec?.variables[key]?.secret || targetSpec.variables[key]?.secret) ||
        [now[key], then[key]].some((v) => v !== undefined && secrets.some((sv) => v.includes(sv)))
      const env = [...new Set([...Object.keys(now), ...Object.keys(then)])]
        .filter((key) => !UNTRACKED_ENV.has(key) && !listed.has(key) && now[key] !== then[key])
        .sort()
        .map((key) => ({
          key,
          kind: (now[key] === undefined ? 'added' : then[key] === undefined ? 'removed' : 'changed') as
            | 'added'
            | 'removed'
            | 'changed',
          secret: isSecret(key),
        }))
      const { problems, warnings } = await rollbackProblems(app, project, svc, targetSpec)
      // as the engine chooses it for a trigger other than 'apply': start-first when the current container runs and
      // the new one can run next to it, else recreate (the current one stops first; one with devices holds them)
      const active = svc.activeDeploymentId ? getDeployment(app, svc.activeDeploymentId) : null
      const running = app.engine.states.get(active?.container_id)?.state === 'running'
      const strategy: 'start-first' | 'recreate' =
        running && canStartFirst(targetSpec, active ? deploymentSpec(app, active) : null)
          ? 'start-first'
          : 'recreate'
      return { seq: target.seq, changes, env, problems, warnings, strategy, running }
    }),
})
