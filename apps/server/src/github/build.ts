import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type { GithubSource, Variables } from '@space-station/shared'
import type { App } from '#/app.ts'
import { builtImageRepo } from '#/core/naming.ts'
import { isOurs, LABEL } from '#/docker/labels.ts'
import { type ImageInfo, inspectImage } from '#/engine/images.ts'
import { Semaphore } from '#/engine/locks.ts'
import type { LogSink } from '#/engine/logger.ts'
import { run } from '#/security/spawn.ts'
import { fetchCommit, readCommit } from './git.ts'

/** Builds run one at a time: they are heavy on CPU, memory and disk. */
const builds = new Semaphore(1)

/** A build of this install runs or waits for the slot. */
export function buildRunning(): boolean {
  return builds.full
}

/**
 * Runs `fn` holding the build slot when no build runs or waits for it, else answers null at once. The manual cleanup
 * empties Docker's build cache this way (engine/cleanup.ts): a prune while a build runs would take the layers it is
 * using, and a build asked for meanwhile waits until the prune is done.
 */
export function tryBuildSlot<T>(fn: () => Promise<T>): Promise<T> | null {
  // the check and Semaphore.run's claim of the slot happen in the same tick
  if (builds.full) return null
  return builds.run(fn)
}

export const BUILD_KEY_LABEL = 'space-station.build-key'

/** The longest a build may take: one that hangs would keep the build slot, and every other build waiting. */
const BUILD_TIMEOUT_MINUTES = 60

export interface BuildInput {
  app: App
  projectSlug: string
  serviceSlug: string
  serviceId: string
  seq: number
  source: GithubSource
  sha: string
  /** The service's variables (to find build args) and their resolved values. */
  variables: Variables
  env: Record<string, string>
  token: string | null
  /**
   * The deploy log. The build's own output goes to its `build` log when it has one (a DeploymentLogger), else here
   * too.
   */
  log: LogSink & { build?: LogSink }
  signal: AbortSignal
}

/** Work-dir prefixes whose leftovers this process has removed. */
const swept = new Set<string>()

/**
 * A new empty directory in the system temp dir, for one build. Its name carries this install's id: the first one of
 * a kind in this process removes those an interrupted run of the same install left behind (a restart or crash
 * mid-build skips the cleanup), and never another instance's, e.g. a dev server's next to test runs.
 */
export function workDir(app: App, kind: 'build' | 'caddy'): string {
  const prefix = `space-station-${kind}-${app.instanceId}-`
  if (!swept.has(prefix)) {
    swept.add(prefix)
    for (const name of readdirSync(tmpdir()))
      if (name.startsWith(prefix)) rmSync(join(tmpdir(), name), { recursive: true, force: true })
  }
  return mkdtempSync(join(tmpdir(), prefix))
}

/** What makes two builds interchangeable: same commit, same build settings, same build-time values. */
export function buildKey(
  source: GithubSource,
  sha: string,
  args: [string, string][],
  secrets: [string, string][],
) {
  const h = createHash('sha256')
  h.update(
    JSON.stringify({
      repo: source.repo.toLowerCase(),
      sha,
      rootDir: source.rootDir,
      dockerfile: source.dockerfile,
      target: source.target,
      args,
      // secret values change the key without being stored in it
      secrets: secrets.map(([k, v]) => [k, createHash('sha256').update(v).digest('hex')]),
    }),
  )
  return h.digest('hex').slice(0, 32)
}

/**
 * Why a build failed, from the end of buildx's output: BuildKit's last "ERROR: …" line (the step that failed and
 * how), else the last few lines.
 */
export function buildFailureSummary(stderr: string): string {
  const lines = stderr.trim().split(/\r?\n/)
  const error = lines.findLast((l) => l.startsWith('ERROR:'))
  return error ?? lines.slice(-4).join('\n')
}

/** Keeps a user-supplied relative path inside the checkout. */
export function insideCheckout(root: string, rel: string): string {
  const full = resolve(root, rel || '.')
  if (full !== root && !full.startsWith(root + sep)) throw new Error(`${rel} points outside the repository`)
  return full
}

export function buildValues(variables: Variables, env: Record<string, string>) {
  const args: [string, string][] = []
  const secrets: [string, string][] = []
  for (const [key, v] of Object.entries(variables).sort(([a], [b]) => a.localeCompare(b))) {
    if (!v.buildArg) continue
    const value = env[key] ?? v.value
    ;(v.secret ? secrets : args).push([key, value])
  }
  return { args, secrets }
}

/**
 * Names the docker CLI reads from its own environment, which find it, its plugins and the Docker it builds on. A build
 * argument reaches the CLI under its own name, so one of these would change the command rather than the build. Only
 * exact names: `BUILDKIT_INLINE_CACHE` and the like are real build arguments, and DOCKER_VERSION is a common one.
 */
const CLI_ENV: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
  'DOCKER_API_VERSION',
  'BUILDX_BUILDER',
  'BUILDX_CONFIG',
])

/**
 * Builds the commit into <prefix>/<project>-<service>:<seq>-<sha7>, or reuses an image this service built from the
 * same commit and settings. Build args and secrets reach the docker CLI through its environment, so values never
 * appear in the command line: an argument under its own name (`--build-arg KEY`), which must not be one the CLI uses
 * itself (CLI_ENV), a secret under a name of Space station's (`--secret id=KEY,env=…`), so any name works. A build
 * also reports the commit's message and author as the checkout has them (null when it reused an image).
 */
export async function buildFromGitHub(b: BuildInput): Promise<
  ImageInfo & {
    tag: string
    reused: boolean
    commit: { message: string | null; author: string | null } | null
  }
> {
  const { app, source, sha, log, signal } = b
  const buildLog = log.build ?? log
  /** What the deploy log tells about the build, and the build log as well. */
  const both = (m: string) => {
    log.sys(m)
    if (buildLog !== log) buildLog.sys(m)
  }
  const { docker } = app.docker.get()
  const { args, secrets } = buildValues(b.variables, b.env)
  const key = buildKey(source, sha, args, secrets)
  const repo = builtImageRepo(b.projectSlug, b.serviceSlug)
  const tag = `${repo}:${b.seq}-${sha.slice(0, 7)}`

  // only this service's own builds: an image of another service or install (or any image carrying the label) is
  // never tagged or deployed here, and deleting a service never pulls an image from under another one
  const existing = await docker.listImages({
    filters: {
      label: [
        `${LABEL.managed}=true`,
        `${LABEL.instance}=${app.instanceId}`,
        `${LABEL.serviceId}=${b.serviceId}`,
        `${BUILD_KEY_LABEL}=${key}`,
      ],
    },
  })
  for (const img of existing) {
    if (!isOurs(img.Labels, app.instanceId) || img.Labels?.[LABEL.serviceId] !== b.serviceId) continue
    const info = await inspectImage(docker, img.Id)
    if (!info) continue
    both(`Reusing the image built from ${sha.slice(0, 7)} with the same settings (${img.Id.slice(7, 19)})`)
    await docker
      .getImage(img.Id)
      .tag({ repo, tag: tag.slice(repo.length + 1) })
      .catch(() => {})
    return { ...info, tag, reused: true, commit: null }
  }

  const taken = args.find(([k]) => CLI_ENV.has(k))
  if (taken)
    throw new Error(
      `${taken[0]} cannot be available at build time: the docker command that builds the image uses that name itself. Give the build another name for it.`,
    )
  if (builds.full) both('Waiting for another build to finish')
  return builds.run(async () => {
    if (signal.aborted) throw new Error('Cancelled')
    const dir = workDir(app, 'build')
    try {
      if (buildLog !== log) log.sys(`Building ${tag}: its output is in the build log`)
      buildLog.sys(`Fetching ${source.repo}@${sha.slice(0, 7)}`)
      await fetchCommit({
        repo: source.repo,
        sha,
        dir,
        token: b.token,
        onLine: (l) => buildLog.out(l),
        signal,
      })
      const commit = await readCommit(dir, signal).catch(() => null)
      const context = insideCheckout(dir, source.rootDir)
      const dockerfile = insideCheckout(context, source.dockerfile)
      if (!existsSync(dockerfile))
        throw new Error(
          `${source.rootDir ? `${source.rootDir}/` : ''}${source.dockerfile} is not in the repository`,
        )

      const argv = [
        'buildx',
        'build',
        '--progress=plain',
        '--load',
        '--file',
        dockerfile,
        '--tag',
        tag,
        '--label',
        `${LABEL.managed}=true`,
        '--label',
        `${LABEL.instance}=${app.instanceId}`,
        '--label',
        `${LABEL.role}=image`,
        '--label',
        `${LABEL.serviceId}=${b.serviceId}`,
        '--label',
        `${BUILD_KEY_LABEL}=${key}`,
        '--label',
        `org.opencontainers.image.source=https://github.com/${source.repo}`,
        '--label',
        `org.opencontainers.image.revision=${sha}`,
        '--build-arg',
        `SPACE_STATION_GIT_SHA=${sha}`,
      ]
      if (source.target) argv.push('--target', source.target)
      const env: Record<string, string> = app.cfg.dockerHost ? { DOCKER_HOST: app.cfg.dockerHost } : {}
      for (const [k, v] of args) {
        argv.push('--build-arg', k)
        env[k] = v
      }
      for (const [i, [k, v]] of secrets.entries()) {
        // never the name of a build argument, which would then carry the secret
        let name = `SPACE_STATION_SECRET_${i}`
        while (name in env) name += '_'
        argv.push('--secret', `id=${k},env=${name}`)
        env[name] = v
      }
      argv.push(context)
      if (secrets.length)
        buildLog.sys(
          `Build secrets ${secrets.map(([k]) => k).join(', ')} are available to RUN --mount=type=secret,id=<name>`,
        )
      buildLog.sys(`docker buildx build ${source.target ? `--target ${source.target} ` : ''}→ ${tag}`)
      const t0 = Date.now()
      const r = await run('docker', argv, {
        env,
        signal,
        timeoutMs: BUILD_TIMEOUT_MINUTES * 60_000,
        onLine: (line) => buildLog.out(line),
      })
      if (signal.aborted) throw new Error('Cancelled')
      if (r.timedOut)
        throw new Error(
          `The build was stopped after ${BUILD_TIMEOUT_MINUTES} minutes, the longest a build may take`,
        )
      if (r.code !== 0) {
        const summary = buildFailureSummary(r.stderr)
        throw new Error(`The build failed (exit ${r.code})${summary ? `:\n${summary}` : ''}`)
      }
      both(`Built in ${Math.round((Date.now() - t0) / 1000)}s`)
      const info = await inspectImage(docker, tag)
      if (!info) throw new Error(`The image ${tag} is missing after the build`)
      return { ...info, tag, reused: false, commit }
    } catch (err) {
      // the deploy log reports the failure itself; the build log ends with it too
      if (buildLog !== log)
        buildLog.err(signal.aborted ? 'Build cancelled' : err instanceof Error ? err.message : String(err))
      throw err
    } finally {
      // not rmSync: a checkout can have tens of thousands of files, and the whole server would wait for it
      await rm(dir, { recursive: true, force: true })
    }
  }, signal)
}
