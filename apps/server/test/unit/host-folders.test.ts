import { TRPCError } from '@trpc/server'
import type Docker from 'dockerode'
import { describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { DockerUnavailableError } from '#/app.ts'
import { CALL_TIMEOUT_MS } from '#/docker/client.ts'
import { ExecTimeoutError } from '#/docker/exec.ts'
import type { FolderHelperOptions, FolderHelperResult, runFolderHelper } from '#/docker/folder-helper.ts'
import {
  HOST_FOLDER_HELPERS,
  HOST_FOLDER_QUEUE,
  HOST_FOLDERS_CACHE_MS,
  HOST_FOLDERS_OUTPUT_MAX,
  HostFoldersBusyError,
  helperQueue,
  LIST_SCRIPT,
  listHostFolders,
  parseFolderNames,
} from '#/docker/host-folders.ts'
import { appRouter } from '#/trpc/router.ts'

// The host folder field's suggestions: how the helper's `find -print0` output is read, the limits on helpers, what
// becomes an answer and what an error, with a fake helper container, and the procedure's error codes. The path rules
// are packages/shared paths.ts (packages/shared/test/paths.test.ts).

type Run = typeof runFolderHelper

/** `find /folder … -print0` output for these names (raw bytes allowed). */
const findOutput = (...names: (string | Buffer)[]) =>
  Buffer.concat(names.flatMap((n) => [Buffer.from('/folder/'), Buffer.from(n), Buffer.from([0])]))

/** An App with a connected Docker, as far as listHostFolders reads it; a new one per test, so no cache is shared. */
const fakeApp = (connected = true) =>
  ({
    instanceId: 'hf-test',
    docker: {
      get: () => {
        if (!connected) throw new DockerUnavailableError('Docker is not connected')
        return { docker: {} as Docker }
      },
    },
  }) as unknown as App

/** A helper that answers each path from `answers`, records what it was asked, and can be held back. */
function fakeHelper(
  answers: Record<string, FolderHelperResult | Error>,
  calls: FolderHelperOptions[] = [],
): Run {
  return async (_docker, _id, o) => {
    calls.push(o)
    const a = answers[o.hostPath]
    if (a === undefined) throw new Error(`unexpected lookup of ${o.hostPath}`)
    if (a instanceof Error) throw a
    return a
  }
}

const ok = (out: Buffer): FolderHelperResult => ({
  code: 0,
  stdout: out.toString(),
  stderr: '',
  stdoutBytes: out,
})

/** Docker's refusal of a bind mount, as dockerode throws it. */
const dockerError = (statusCode: number, message: string) =>
  Object.assign(new Error(`(HTTP code ${statusCode}) ${message}`), { statusCode, json: { message } })

describe('parseFolderNames', () => {
  it('reads names with spaces and newlines, and sorts them as people read them', () => {
    const out = findOutput('media', 'My Files', 'line\nbreak', 'data10', 'data2', 'Backups')
    expect(parseFolderNames(out)).toEqual({
      folders: ['Backups', 'data2', 'data10', 'line\nbreak', 'media', 'My Files'],
      truncated: false,
    })
  })

  it('leaves out a name that is not UTF-8, which no mount could name, and keeps the rest', () => {
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9]) // "café" in Latin-1
    expect(parseFolderNames(findOutput('a', latin1, 'b')).folders).toEqual(['a', 'b'])
    // valid UTF-8 beyond ASCII is kept
    expect(parseFolderNames(findOutput('café', 'データ')).folders).toEqual(['café', 'データ'])
  })

  it('drops a name cut off at the output limit, and anything that is not an entry of the folder', () => {
    const whole = findOutput('a', 'b')
    const cut = Buffer.concat([whole, Buffer.from('/folder/half-a-na')])
    expect(parseFolderNames(cut, { cut: true })).toEqual({ folders: ['a', 'b'], truncated: true })
    const odd = Buffer.concat([findOutput('a'), Buffer.from('/elsewhere/x\0'), Buffer.from('/folder/\0')])
    expect(parseFolderNames(odd).folders).toEqual(['a'])
    expect(parseFolderNames(Buffer.alloc(0))).toEqual({ folders: [], truncated: false })
  })

  it('lists at most 500 names, the first in order, and says there are more', () => {
    const names = Array.from({ length: 501 }, (_, i) => `d${String(i).padStart(3, '0')}`)
    const r = parseFolderNames(findOutput(...names.toReversed()))
    expect(r.folders).toHaveLength(500)
    expect(r.folders[0]).toBe('d000')
    expect(r.folders.at(-1)).toBe('d499')
    expect(r.truncated).toBe(true)
    expect(parseFolderNames(findOutput(...names.slice(0, 500))).truncated).toBe(false)
  })
})

describe('helperQueue', () => {
  it('runs two at once, lets the next ones wait their turn in order, and refuses beyond the queue', async () => {
    const q = helperQueue(2, 1)
    const release: (() => void)[] = []
    const order: string[] = []
    const job = (name: string) => () =>
      new Promise<string>((resolve) => {
        order.push(name)
        release.push(() => resolve(name))
      })
    const a = q.run(job('a'))
    const b = q.run(job('b'))
    const c = q.run(job('c'))
    await expect(q.run(job('d'))).rejects.toBeInstanceOf(HostFoldersBusyError)
    await Promise.resolve()
    expect(order).toEqual(['a', 'b'])
    expect([q.active, q.waiting]).toEqual([2, 1])
    release.shift()?.()
    await a
    // c took a's slot
    await new Promise((r) => setTimeout(r, 0))
    expect(order).toEqual(['a', 'b', 'c'])
    expect([q.active, q.waiting]).toEqual([2, 0])
    for (const r of release.splice(0)) r()
    expect(await Promise.all([b, c])).toEqual(['b', 'c'])
    expect([q.active, q.waiting]).toEqual([0, 0])
  })

  it('frees the slot of a lookup that fails', async () => {
    const q = helperQueue(1, 0)
    await expect(q.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    expect(await q.run(async () => 'next')).toBe('next')
  })

  it('is set to 2 helpers at once for the server', () => {
    expect(HOST_FOLDER_HELPERS).toBe(2)
    expect(HOST_FOLDER_QUEUE).toBeGreaterThan(0)
  })
})

describe('listHostFolders', () => {
  it('lists through a read-only helper with the listing script, and answers the sorted sub-folders', async () => {
    const calls: FolderHelperOptions[] = []
    const run = fakeHelper({ '/srv': ok(findOutput('www', 'media')) }, calls)
    expect(await listHostFolders(fakeApp(), '/srv/', { run })).toEqual({
      path: '/srv',
      state: 'folder',
      exists: true,
      folders: ['media', 'www'],
      truncated: false,
      problem: null,
    })
    expect(calls).toEqual([
      {
        hostPath: '/srv',
        readOnly: true,
        script: LIST_SCRIPT,
        timeoutMs: 5_000,
        callTimeoutMs: CALL_TIMEOUT_MS,
      },
    ])
    // no capabilities and no user: root held to the folder's permissions
    expect(calls[0]?.capAdd).toBeUndefined()
    expect(LIST_SCRIPT).toContain('find /folder -mindepth 1 -maxdepth 1 -type d -print0')
    expect(LIST_SCRIPT).toContain(`head -c ${HOST_FOLDERS_OUTPUT_MAX}`)
  })

  it('answers exists: false when Docker says nothing is at the path', async () => {
    const run = fakeHelper({
      '/srv/nope': dockerError(
        400,
        'invalid mount config for type "bind": bind source path does not exist: /srv/nope',
      ),
    })
    expect(await listHostFolders(fakeApp(), '/srv/nope', { run })).toMatchObject({
      state: 'missing',
      exists: false,
      folders: [],
      problem: null,
    })
  })

  it('tells a path Docker cannot mount apart from a missing one', async () => {
    // Docker Desktop's answer, as dockerode throws it there: no JSON body, the message after a prefix
    const denied = Object.assign(
      new Error(
        '(HTTP code 500) server error - mounts denied: \nThe path /Volumes/disk is not shared from the host and is not known to Docker.\nYou can configure shared paths from Docker -> Preferences... -> Resources -> File Sharing.',
      ),
      { statusCode: 500 },
    )
    const run = fakeHelper({ '/Volumes/disk': denied })
    const r = await listHostFolders(fakeApp(), '/Volumes/disk', { run })
    expect(r.state).toBe('unavailable')
    expect(r.exists).toBe(true)
    expect(r.problem).toBe(
      'Docker cannot mount /Volumes/disk: mounts denied: The path /Volumes/disk is not shared from the host and is not known to Docker. You can configure shared paths from Docker -> Preferences... -> Resources -> File Sharing.',
    )
  })

  it('says a file is not a folder, and a folder it may not read is access denied', async () => {
    const run = fakeHelper({
      '/etc/hosts': { code: 10, stdout: '', stderr: '' },
      '/root': { code: 0, stdout: '', stderr: 'find: /folder: Permission denied\n' },
    })
    expect(await listHostFolders(fakeApp(), '/etc/hosts', { run })).toMatchObject({
      state: 'not-a-folder',
      exists: true,
      problem: '/etc/hosts is a file, not a folder',
    })
    expect(await listHostFolders(fakeApp(), '/root', { run })).toMatchObject({
      state: 'denied',
      exists: true,
      folders: [],
      problem: 'Access denied: Space station may not read the folder /root',
    })
  })

  it('marks a listing cut at the output limit as truncated', async () => {
    const big = Buffer.concat([findOutput('a'), Buffer.alloc(HOST_FOLDERS_OUTPUT_MAX, 0x61)])
    const run = fakeHelper({ '/big': ok(big) })
    expect(await listHostFolders(fakeApp(), '/big', { run })).toMatchObject({
      folders: ['a'],
      truncated: true,
    })
  })

  it('keeps an answer for a few seconds, shares one lookup between callers, and does not keep errors', async () => {
    const app = fakeApp()
    const calls: FolderHelperOptions[] = []
    let t = 1_000
    const now = () => t
    const run = fakeHelper({ '/srv': ok(findOutput('a')) }, calls)
    const [x, y] = await Promise.all([
      listHostFolders(app, '/srv', { run, now }),
      listHostFolders(app, '/srv/', { run, now }),
    ])
    expect(x).toEqual(y)
    expect(calls).toHaveLength(1)
    t += HOST_FOLDERS_CACHE_MS - 1
    await listHostFolders(app, '/srv', { run, now })
    expect(calls).toHaveLength(1)
    t += 1
    await listHostFolders(app, '/srv', { run, now })
    expect(calls).toHaveLength(2)

    let fail = true
    const flaky: Run = async (d, id, o) => {
      if (fail) throw new Error('connect ECONNREFUSED')
      return run(d, id, o)
    }
    await expect(listHostFolders(app, '/flaky', { run: flaky, now })).rejects.toThrow('ECONNREFUSED')
    fail = false
    const ran = calls.length
    await expect(
      listHostFolders(app, '/flaky', { run: fakeHelper({ '/flaky': ok(findOutput('b')) }, calls), now }),
    ).resolves.toMatchObject({ folders: ['b'] })
    expect(calls).toHaveLength(ran + 1)
  })

  it('runs at most two helpers at once and refuses lookups beyond the queue', async () => {
    const app = fakeApp()
    let running = 0
    let most = 0
    const release: (() => void)[] = []
    const run: Run = async () => {
      running++
      most = Math.max(most, running)
      await new Promise<void>((r) => release.push(r))
      running--
      return ok(findOutput('x'))
    }
    const lookups = Array.from({ length: HOST_FOLDER_HELPERS + HOST_FOLDER_QUEUE }, (_, i) =>
      listHostFolders(app, `/p${i}`, { run }),
    )
    await expect(listHostFolders(app, '/one-too-many', { run })).rejects.toBeInstanceOf(HostFoldersBusyError)
    await new Promise((r) => setTimeout(r, 0))
    expect(running).toBe(HOST_FOLDER_HELPERS)
    let done = false
    const all = Promise.all(lookups).then(() => {
      done = true
    })
    while (!done) {
      for (const r of release.splice(0)) r()
      await new Promise((r) => setTimeout(r, 0))
    }
    await all
    expect(most).toBe(HOST_FOLDER_HELPERS)
  })

  it('fails at once without Docker, and passes on errors other than a refused mount', async () => {
    await expect(listHostFolders(fakeApp(false), '/srv', { run: fakeHelper({}) })).rejects.toBeInstanceOf(
      DockerUnavailableError,
    )
    const run = fakeHelper({ '/srv': dockerError(404, 'No such image: busybox:1.37') })
    await expect(listHostFolders(fakeApp(), '/srv', { run })).rejects.toThrow('No such image')
  })

  it("answers that the listing took too long only when the script's time ran out", async () => {
    const run = fakeHelper({
      '/slow': new ExecTimeoutError(5_000),
      // the helper's image could not be pulled: an error of the lookup, though its words say "timed out" too
      '/srv': new Error('Get "https://registry-1.docker.io/v2/": net/http: TLS handshake timed out'),
    })
    expect(await listHostFolders(fakeApp(), '/slow', { run })).toMatchObject({
      state: 'unavailable',
      exists: true,
      problem: 'Listing the folders of /slow took too long',
    })
    await expect(listHostFolders(fakeApp(), '/srv', { run })).rejects.toThrow('TLS handshake timed out')
  })
})

describe('a folder on a network mount that is down', () => {
  it('answers that Docker did not answer in time, and frees its helper for the next lookup', async () => {
    const app = fakeApp()
    // Docker never answers for it: the calls end at their deadline, as dockerode ends them
    let deadline = () => {}
    const passed = new Promise<void>((r) => (deadline = r))
    const run: Run = async (_docker, _id, o) => {
      if (!o.hostPath.startsWith('/mnt/nas')) return ok(findOutput('www'))
      await passed
      throw Object.assign(new Error('The operation was aborted'), {
        name: 'AbortError',
        cause: new DOMException('The operation timed out.', 'TimeoutError'),
      })
    }
    const dead = Array.from({ length: HOST_FOLDER_HELPERS }, (_, i) =>
      listHostFolders(app, `/mnt/nas/${i}`, { run }),
    )
    const next = listHostFolders(app, '/srv', { run })
    deadline()
    expect(await Promise.all(dead)).toMatchObject(
      Array.from({ length: HOST_FOLDER_HELPERS }, (_, i) => ({
        state: 'unavailable',
        exists: true,
        problem: `Docker did not answer in time for /mnt/nas/${i}: is it on a network mount that is down?`,
      })),
    )
    expect(await next).toMatchObject({ state: 'folder', folders: ['www'] })
  })
})

describe('hostFolders.list', () => {
  /** The procedure, called as a signed-in user, on `app`. */
  const caller = (app: App) =>
    appRouter.createCaller({
      app,
      user: { userId: 'u1', username: 'admin', tokenHash: 'x' },
      token: 't',
      ip: '127.0.0.1',
      userAgent: 'test',
      secure: false,
      reply: {} as never,
    })
  /** The tRPC error a call fails with. */
  const failure = async (p: Promise<unknown>): Promise<TRPCError> => {
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    )
    if (!(err instanceof TRPCError)) throw new Error(`expected a TRPCError, got ${String(err)}`)
    return err
  }

  it('refuses a path that is not absolute, with .. or NUL, before any helper runs', async () => {
    const api = caller(fakeApp(false))
    expect((await failure(api.hostFolders.list({ path: 'srv' }))).code).toBe('BAD_REQUEST')
    expect((await failure(api.hostFolders.list({ path: '/srv/../etc' }))).code).toBe('BAD_REQUEST')
    expect((await failure(api.hostFolders.list({ path: '/srv/\0' }))).code).toBe('BAD_REQUEST')
    expect((await failure(api.hostFolders.list({ path: `/${'a'.repeat(1024)}` }))).code).toBe('BAD_REQUEST')
  })

  it('says TOO_MANY_REQUESTS when the helpers and the queue are full, which the browser retries', async () => {
    const app = fakeApp()
    const release: (() => void)[] = []
    const held: Run = async () => {
      await new Promise<void>((r) => release.push(r))
      return ok(findOutput('x'))
    }
    const waiting = Array.from({ length: HOST_FOLDER_HELPERS + HOST_FOLDER_QUEUE }, (_, i) =>
      listHostFolders(app, `/held${i}`, { run: held }),
    )
    const err = await failure(caller(app).hostFolders.list({ path: '/srv' }))
    expect(err.code).toBe('TOO_MANY_REQUESTS')
    expect(err.message).toBe('Too many folder lookups at once: try again in a moment')
    let done = false
    const all = Promise.all(waiting).then(() => {
      done = true
    })
    while (!done) {
      for (const r of release.splice(0)) r()
      await new Promise((r) => setTimeout(r, 0))
    }
    await all
  })

  it('passes on Docker being unavailable, and says what else went wrong', async () => {
    const off = await failure(caller(fakeApp(false)).hostFolders.list({ path: '/srv' }))
    expect(off.code).toBe('PRECONDITION_FAILED')
    expect(off.message).toContain('Docker is unavailable')
    // the helper's image cannot be looked up: an error, never "took too long"
    const app = {
      instanceId: 'hf-test',
      docker: {
        get: () => ({
          docker: {
            getImage: () => ({
              inspect: () => Promise.reject(new Error('net/http: TLS handshake timed out')),
            }),
          } as unknown as Docker,
        }),
      },
    } as unknown as App
    const err = await failure(caller(app).hostFolders.list({ path: '//srv/./media/' }))
    expect(err.code).toBe('BAD_REQUEST')
    expect(err.message).toBe('Cannot list the folders of /srv/media: net/http: TLS handshake timed out')
  })
})
