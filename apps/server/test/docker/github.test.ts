import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { builtImageRepo } from '#/core/naming.ts'
import { execCollect } from '#/docker/exec.ts'
import { readDeploymentLog } from '#/engine/logger.ts'
import { lsRemoteHeads } from '#/github/git.ts'
import { REDACTED } from '#/security/redact.ts'
import { bootPanel, type Harness, waitForDeployment } from './harness.ts'

// A tiny public repository: busybox httpd serving "Hello World" on port 8000.
const REPO = 'crccheck/docker-hello-world'
const PINNED = 'b14fbb192182ea532dd43e806ca6dd544f672973'
const OLDER = 'fee28f90e528190aae0a95e6ed7465c896721968'
/** A secret build value that the build's own output shows: BuildKit echoes the repository's `ADD … /www/index.html`. */
const PRINTED_SECRET = '/www/index.html'

let h: Harness
let projectId = ''
let serviceId = ''
const project = `itest${Math.floor(Math.random() * 1e6)}`

async function served(): Promise<string> {
  const svc = await h.api.services.get.query({ id: serviceId })
  const name = svc.activeDeployment?.containerName
  if (!name) throw new Error('no active container')
  const { docker } = h.panel.app.docker.get()
  const r = await execCollect(docker, docker.getContainer(name), ['wget', '-qO-', 'http://127.0.0.1:8000/'])
  return r.stdout
}

async function deploy(ids: string[]) {
  const results = await Promise.all(ids.map((id) => waitForDeployment(h, id, 600_000)))
  for (const r of results) expect(r.status, r.error ?? '').toBe('active')
  // a deployment is active from the switch-over on, while the engine still writes its last steps (the private names,
  // "Deployed in"): the tests read the whole log
  await Promise.all(ids.map((id) => h.panel.app.engine.whenDone(id)))
  return results
}

beforeAll(async () => {
  h = await bootPanel()
  projectId = (await h.api.projects.create.mutate({ name: 'Builds', slug: project })).id
})

afterAll(async () => {
  await h?.close()
})

describe('GitHub builds', () => {
  it('builds the branch head of a public repository and runs it', async () => {
    serviceId = (
      await h.api.services.create.mutate({
        projectId,
        name: 'Hello',
        source: {
          type: 'github',
          repo: REPO,
          branch: 'master',
          commit: null,
          rootDir: '',
          dockerfile: 'Dockerfile',
          target: '',
        },
      })
    ).id
    const target = { kind: 'service' as const, serviceId }
    await h.api.variables.upsert.mutate({ target, key: 'APP_VERSION', value: '1.2.3', buildArg: true })
    await h.api.variables.upsert.mutate({
      target,
      key: 'NPM_TOKEN',
      value: 'build-secret-value-123',
      secret: true,
      buildArg: true,
    })
    await h.api.variables.upsert.mutate({
      target,
      key: 'WWW',
      value: PRINTED_SECRET,
      secret: true,
      buildArg: true,
    })
    const svc = await h.api.services.get.query({ id: serviceId })
    const deploySettings = svc.effective?.deploy
    if (!deploySettings) throw new Error('no deploy settings')
    await h.api.services.update.mutate({
      id: serviceId,
      change: {
        section: 'deploy',
        value: { ...deploySettings, watchSeconds: 2, healthTimeoutSeconds: 60, stopTimeoutSeconds: 2 },
      },
    })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    const [d] = await deploy(deploymentIds)
    expect(d?.gitSha).toMatch(/^[0-9a-f]{40}$/)
    // from the API, or (rate limited without a token) from the checkout
    expect(d?.gitMessage).toBeTruthy()
    // the test run's SPACE_STATION_DOCKER_PREFIX names the repository, apart from a dev instance's panel/... tags
    expect(d?.imageRef).toBe(`${builtImageRepo(project, 'hello')}:1-${d?.gitSha?.slice(0, 7)}`)
    expect(d?.imageRef?.startsWith('panel/')).toBe(false)
    expect(await served()).toContain('Hello World')

    // the build's output is in the build log, apart from the deploy steps
    const log = (kind: 'deploy' | 'build') =>
      readDeploymentLog(h.panel.app, d?.id ?? '', kind)
        .map((l) => l.m)
        .join('\n')
    const build = log('build')
    const steps = log('deploy')
    expect(build).toContain('docker buildx build')
    expect(build).toMatch(/^Built in \d+s$/m)
    expect(steps).not.toContain('docker buildx build')
    expect(steps).toContain('its output is in the build log')
    expect(steps).toMatch(/^Built in \d+s$/m)
    expect(steps).toMatch(/^Deployed in \d+s$/m)
    // build secrets never reach either log, not even where the build prints one
    expect(build).toContain(`ADD index.html ${REDACTED}`)
    for (const text of [build, steps]) {
      expect(text).not.toContain(PRINTED_SECRET)
      expect(text).not.toContain('build-secret-value-123')
    }
  })

  it('builds a pinned commit, and reuses the image when nothing changed', async () => {
    const svc = await h.api.services.get.query({ id: serviceId })
    const source = svc.effective?.source
    if (source?.type !== 'github') throw new Error('not a GitHub source')
    await h.api.services.update.mutate({
      id: serviceId,
      change: { section: 'source', value: { ...source, commit: PINNED } },
    })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    const [pinned] = await deploy(deploymentIds)
    expect(pinned?.gitSha).toBe(PINNED)

    const { deploymentId } = await h.api.services.redeploy.mutate({ id: serviceId })
    const [again] = await deploy([deploymentId])
    expect(again?.gitSha).toBe(PINNED)
    expect(again?.imageId).toBe(pinned?.imageId)
    const log = readDeploymentLog(h.panel.app, deploymentId, 'deploy')
      .map((l) => l.m)
      .join('\n')
    expect(log).toContain('Reusing the image')
  })

  it('builds the branch head on the apply that unpins the commit', async () => {
    const svc = await h.api.services.get.query({ id: serviceId })
    const source = svc.effective?.source
    if (source?.type !== 'github') throw new Error('not a GitHub source')
    await h.api.services.update.mutate({
      id: serviceId,
      change: { section: 'source', value: { ...source, commit: null } },
    })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    const [unpinned] = await deploy(deploymentIds)
    const head = (await lsRemoteHeads(REPO, null)).find((b) => b.name === 'master')?.sha
    expect(head).not.toBe(PINNED)
    expect(unpinned?.gitSha).toBe(head)
    const log = readDeploymentLog(h.panel.app, unpinned?.id ?? '')
      .map((l) => l.m)
      .join('\n')
    expect(log).not.toContain('Keeping commit')
  })

  it('deploys a chosen commit and rolls back to an earlier deployment', async () => {
    const { deploymentId } = await h.api.services.deployCommit.mutate({ id: serviceId, sha: OLDER })
    const [older] = await deploy([deploymentId])
    expect(older?.gitSha).toBe(OLDER)
    expect(older?.trigger).toBe('commit')
    expect(await served()).toContain('Hello World')

    const list = await h.api.deployments.list.query({ serviceId })
    const first = list.find((x) => x.seq === 1)
    if (!first) throw new Error('first deployment missing')
    const rb = await h.api.services.rollback.mutate({ deploymentId: first.id })
    const [rolled] = await deploy([rb.deploymentId])
    expect(rolled?.gitSha).toBe(first.gitSha)
    // the image built for #1 went with its container (retention), so the rollback builds its commit again
    expect(
      readDeploymentLog(h.panel.app, rb.deploymentId, 'deploy')
        .map((l) => l.m)
        .join('\n'),
    ).toContain('The image of deployment #1 is gone; rebuilding its commit')
  })

  it('fails clearly for a branch that does not exist', async () => {
    const svc = await h.api.services.get.query({ id: serviceId })
    const source = svc.effective?.source
    if (source?.type !== 'github') throw new Error('not a GitHub source')
    await h.api.services.update.mutate({
      id: serviceId,
      change: { section: 'source', value: { ...source, commit: null, branch: 'no-such-branch-xyz' } },
    })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    const [d] = await Promise.all(deploymentIds.map((id) => waitForDeployment(h, id, 120_000)))
    expect(d?.status).toBe('failed')
    expect(d?.error ?? '').toMatch(/no-such-branch-xyz|Not found/)
    // the previous deployment keeps running
    expect(await served()).toContain('Hello World')
  })

  it('masks a build secret in the reason the build failed, in the deployment and its step', async () => {
    const svc = await h.api.services.get.query({ id: serviceId })
    const source = svc.effective?.source
    if (source?.type !== 'github') throw new Error('not a GitHub source')
    // BuildKit names the missing stage in its error, here a secret's value
    const stage = 'panel-secret-stage-name'
    await h.api.variables.upsert.mutate({
      target: { kind: 'service', serviceId },
      key: 'STAGE',
      value: stage,
      secret: true,
      buildArg: true,
    })
    await h.api.services.update.mutate({
      id: serviceId,
      change: { section: 'source', value: { ...source, branch: 'master', commit: null, target: stage } },
    })
    const { deploymentIds } = await h.api.changes.deploy.mutate({ projectId })
    const [d] = await Promise.all(deploymentIds.map((id) => waitForDeployment(h, id, 600_000)))
    expect(d?.status).toBe('failed')
    expect(d?.error).toContain(REDACTED)
    const failed = d?.steps.find((s) => s.status === 'failed')
    expect(failed?.step).toBe('source')
    expect(failed?.detail).toContain(REDACTED)
    for (const text of [d?.error, ...(d?.steps ?? []).map((s) => s.detail)])
      expect(text ?? '').not.toContain(stage)
    expect(await served()).toContain('Hello World')
  })
})
