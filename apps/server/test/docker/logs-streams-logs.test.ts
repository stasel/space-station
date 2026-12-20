import { defaultSpec } from '@space-station/shared'
import type Docker from 'dockerode'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSession, validateSession } from '#/auth/sessions.ts'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { storeSpec } from '#/core/specs.ts'
import { baseLabels } from '#/docker/labels.ts'
import { containerLogStream, type RuntimeLine, tailContainerLogs } from '#/docker/logs.ts'
import { ensureImage } from '#/engine/images.ts'
import { appRouter } from '#/trpc/router.ts'
import { bootPanel, type Harness } from './harness.ts'

let h: Harness
let docker: Docker
const STAMP = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/

beforeAll(async () => {
  h = await bootPanel()
  docker = h.panel.app.docker.get().docker
  await ensureImage(docker, PROBE_IMAGE)
})

afterAll(async () => {
  // removes every container of this throwaway instance, ours included
  await h?.close()
})

/** A container of this test panel (its labels), with the 'local' log driver the panel gives services. */
async function container(script: string, opts: { tty?: boolean } = {}) {
  const c = await docker.createContainer({
    Image: PROBE_IMAGE,
    Cmd: ['sh', '-c', script],
    Tty: !!opts.tty,
    Labels: baseLabels(h.panel.app.instanceId, 'probe'),
    NetworkDisabled: true,
    HostConfig: { NetworkMode: 'none', LogConfig: { Type: 'local', Config: {} } },
  })
  await c.start()
  return c
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('containerLogStream() against Docker', () => {
  for (const tty of [false, true])
    it(`joins lines Docker cut into 16 KB partial messages (${tty ? 'TTY' : 'multiplexed'})`, async () => {
      // 40,000 bytes, and 9,000 three-byte characters: a 16 KB cut falls inside one of them
      const c = await container(
        `head -c 40000 /dev/zero | tr '\\0' a; echo; yes '€' | head -n 9000 | tr -d '\\n'; echo; echo done`,
        { tty },
      )
      await c.wait()
      const lines = await tailContainerLogs(docker, c.id, 100)
      expect(lines.map((l) => l.m)).toEqual(['a'.repeat(40_000), '€'.repeat(9000), 'done'])
      expect(lines.every((l) => Number.isFinite(l.t) && l.t > Date.now() - 600_000)).toBe(true)
    })

  it("passes on '\\r' progress while the container is still writing it", async () => {
    // ~45 KB of progress without a single '\n', then the container keeps running
    const c = await container(
      `i=0; while [ $i -lt 3000 ]; do printf '\\r%05d progress' $i; i=$((i+1)); done; sleep 120`,
    )
    const ac = new AbortController()
    const seen: RuntimeLine[] = []
    const t0 = Date.now()
    for await (const batch of containerLogStream(docker, c.id, {
      tail: 100,
      follow: true,
      signal: ac.signal,
    })) {
      seen.push(...batch)
      if (seen.length > 100 || Date.now() - t0 > 20_000) ac.abort()
    }
    expect(seen.length).toBeGreaterThan(100)
    // (the last one is the piece still pending when following stopped)
    expect(
      seen
        .slice(0, -1)
        .filter((l) => l.m)
        .every((l) => /^\d{5} progress$/.test(l.m)),
    ).toBe(true)
    expect(seen.some((l) => STAMP.test(l.m))).toBe(false)
  })

  it('re-opens a log at a millisecond (Docker takes the fractional since, and includes it)', async () => {
    const c = await container('echo one; sleep 0.3; echo two; sleep 0.3; echo three')
    await c.wait()
    const all = await tailContainerLogs(docker, c.id, 100)
    expect(all.map((l) => l.m)).toEqual(['one', 'two', 'three'])
    const since = all[1]?.t ?? 0
    const again: RuntimeLine[] = []
    for await (const batch of containerLogStream(docker, c.id, { since, follow: false })) again.push(...batch)
    expect(again.map((l) => l.m)).toEqual(['two', 'three'])
  })
})

describe('deployments.runtimeLog against Docker', () => {
  it('keeps following a container across a restart', async () => {
    const { app } = h.panel
    const c = await container('echo started; sleep 300')
    // a service whose active deployment runs that container, straight in the throwaway panel's database
    const t = Date.now()
    app.db.run(
      `INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_rtlog01', 'rtlog', 'rtlog', :t, :t)`,
      { t },
    )
    app.db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, created_at, updated_at)
       VALUES ('svc_rtlog01', 'prj_rtlog01', 'api', 'api', :spec, :t, :t)`,
      { spec: storeSpec(app.box, defaultSpec({ type: 'image', image: PROBE_IMAGE })), t },
    )
    app.db.run(
      `INSERT INTO deployments (id, service_id, seq, status, trigger, spec, container_id, container_name, created_at)
       VALUES ('dep_rtlog01', 'svc_rtlog01', 1, 'active', 'apply', :spec, :c, 'rtlog-api-1', :t)`,
      { spec: storeSpec(app.box, defaultSpec({ type: 'image', image: PROBE_IMAGE })), c: c.id, t },
    )
    app.db.run(`UPDATE services SET active_deployment_id = 'dep_rtlog01' WHERE id = 'svc_rtlog01'`)
    // subscriptions go over the WebSocket, with a session
    const userId = app.db.get<{ id: string }>('SELECT id FROM users')?.id ?? ''
    const { token } = createSession(app.db, userId, '127.0.0.1', 'test', { bound: false })
    const credentials = { token, plain: false, key: undefined }
    const ac = new AbortController()
    const ws = appRouter.createCaller(
      {
        app,
        user: validateSession(app.db, credentials),
        token,
        credentials,
        ip: '127.0.0.1',
        userAgent: 'test',
        secure: false,
        reply: null,
      },
      { signal: ac.signal },
    )
    const items: { lines: RuntimeLine[]; note: string | null }[] = []
    const consumed = (async () => {
      for await (const item of await ws.deployments.runtimeLog({ serviceId: 'svc_rtlog01' })) items.push(item)
    })()
    const started = () => items.flatMap((i) => i.lines).filter((l) => l.m === 'started').length
    const until = async (ok: () => boolean, ms = 30_000) => {
      const t0 = Date.now()
      while (!ok()) {
        if (Date.now() - t0 > ms) throw new Error(`timed out: ${JSON.stringify(items)}`)
        await sleep(100)
      }
    }
    await until(() => started() === 1)
    // sh ignores SIGTERM as PID 1: killed after 1 s, then started again
    await c.restart({ t: 1 })
    await until(() => started() === 2)
    await sleep(2000)
    expect(started()).toBe(2)
    expect(items.at(-1)?.note ?? null).toBeNull()
    ac.abort()
    await consumed
  })
})
