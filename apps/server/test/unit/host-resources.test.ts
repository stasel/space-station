import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { HOST_RESOURCES_TTL_MS, hostGpus, hostLimits, hostResources } from '#/docker/host.ts'
import { appRouter } from '#/trpc/router.ts'

// The Docker host's CPUs and memory (apps/server/src/docker/host.ts), which the review's CPU check, the resource
// sliders (system.host, through the router here) and the System page share, and what Docker says about its GPUs. Docker is a stub that only answers
// `docker info`.

const GB = 1024 ** 3

/** An app whose Docker connection answers `docker info` with `info`; a new connection each call. */
function appWith(info: (opts: unknown) => Promise<unknown>): App {
  return { docker: { conn: { docker: { info } } } } as unknown as App
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(1_000_000)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('hostResources', () => {
  it('reads the CPUs and memory, and asks Docker once for callers close together', async () => {
    const info = vi.fn(async () => ({ NCPU: 8, MemTotal: 16 * GB, Name: 'server' }))
    const app = appWith(info)
    const [a, b] = await Promise.all([hostResources(app), hostResources(app)])
    expect(a).toEqual({ cpus: 8, memoryBytes: 16 * GB })
    expect(b).toEqual(a)
    expect(await hostResources(app)).toEqual(a)
    expect(info).toHaveBeenCalledTimes(1)
    // with a deadline: a daemon that never answers must not hold up a review
    expect(info.mock.calls[0]).toEqual([{ abortSignal: expect.any(AbortSignal) }])
  })

  it('asks again once the answer is older than a while, as a resized Docker VM changes it', async () => {
    let cpus = 4
    const info = vi.fn(async () => ({ NCPU: cpus, MemTotal: 8 * GB }))
    const app = appWith(info)
    expect((await hostResources(app))?.cpus).toBe(4)
    cpus = 6
    vi.setSystemTime(1_000_000 + HOST_RESOURCES_TTL_MS - 1)
    expect((await hostResources(app))?.cpus).toBe(4)
    vi.setSystemTime(1_000_000 + HOST_RESOURCES_TTL_MS)
    expect((await hostResources(app))?.cpus).toBe(6)
    expect(info).toHaveBeenCalledTimes(2)
  })

  it('asks a new connection afresh', async () => {
    expect(await hostResources(appWith(async () => ({ NCPU: 2, MemTotal: 4 * GB })))).toEqual({
      cpus: 2,
      memoryBytes: 4 * GB,
    })
    expect(await hostResources(appWith(async () => ({ NCPU: 16, MemTotal: 64 * GB })))).toEqual({
      cpus: 16,
      memoryBytes: 64 * GB,
    })
  })

  it('is null while Docker is not connected or does not answer, and does not keep a failure', async () => {
    expect(await hostResources({ docker: { conn: null } } as unknown as App)).toBeNull()

    let up = false
    const info = vi.fn(async () => {
      if (!up) throw new Error('connect ENOENT /var/run/docker.sock')
      return { NCPU: 8, MemTotal: 16 * GB }
    })
    const app = appWith(info)
    expect(await hostResources(app)).toBeNull()
    up = true
    expect(await hostResources(app)).toEqual({ cpus: 8, memoryBytes: 16 * GB })
    expect(info).toHaveBeenCalledTimes(2)
  })

  it('is null when Docker leaves a number out', async () => {
    expect(await hostResources(appWith(async () => ({ NCPU: 8 })))).toBeNull()
    expect(await hostResources(appWith(async () => ({ NCPU: 0, MemTotal: 16 * GB })))).toBeNull()
    expect(await hostResources(appWith(async () => ({ NCPU: '8', MemTotal: 'lots' })))).toBeNull()
  })
})

describe('hostLimits', () => {
  it('reads which limits the kernel has from the answer hostResources keeps', async () => {
    const info = vi.fn(async () => ({
      NCPU: 4,
      MemTotal: 8 * GB,
      MemoryLimit: true,
      SwapLimit: false,
      PidsLimit: true,
    }))
    const app = appWith(info)
    const [size, limits] = await Promise.all([hostResources(app), hostLimits(app)])
    expect(size?.cpus).toBe(4)
    expect(limits).toEqual({ memory: true, swap: false, pids: true })
    expect(info).toHaveBeenCalledTimes(1)
  })

  it('takes a flag Docker leaves out as nothing said, and is null while Docker cannot be asked', async () => {
    expect(await hostLimits(appWith(async () => ({ NCPU: 4 })))).toEqual({
      memory: true,
      swap: true,
      pids: true,
    })
    expect(await hostLimits({ docker: { conn: null } } as unknown as App)).toBeNull()
    expect(await hostLimits(appWith(() => Promise.reject(new Error('no answer'))))).toBeNull()
  })
})

describe('hostGpus', () => {
  /** An app whose connection speaks `apiVersion`. */
  const speaking = (apiVersion: string, info: () => Promise<unknown>): App =>
    ({ docker: { conn: { apiVersion, docker: { info } } } }) as unknown as App

  it('reads the runtimes and the CDI devices from the answer hostResources keeps', async () => {
    const info = vi.fn(async () => ({
      NCPU: 8,
      MemTotal: 16 * GB,
      Runtimes: { nvidia: { path: 'nvidia-container-runtime' }, runc: { path: 'runc' } },
      DiscoveredDevices: [
        { Source: 'cdi', ID: 'nvidia.com/gpu=0' },
        // the daemon can leave the source out; another source's device is not a CDI name
        { ID: 'nvidia.com/gpu=1' },
        { Source: 'other', ID: 'x' },
      ],
    }))
    const app = speaking('1.52', info)
    expect((await hostResources(app))?.cpus).toBe(8)
    expect(await hostGpus(app)).toEqual({
      runtimes: ['nvidia', 'runc'],
      cdiDevices: ['nvidia.com/gpu=0', 'nvidia.com/gpu=1'],
      // this stub runs no helper: not known (gpu-cards.test.ts has the cards)
      cards: null,
    })
    expect(info).toHaveBeenCalledTimes(1)
  })

  it('tells an Engine that found no CDI device from one too old to list them', async () => {
    const info = async () => ({ Runtimes: { runc: {} } })
    expect(await hostGpus(speaking('1.52', info))).toEqual({
      runtimes: ['runc'],
      cdiDevices: [],
      cards: null,
    })
    expect(await hostGpus(speaking('1.49', info))).toEqual({
      runtimes: ['runc'],
      cdiDevices: null,
      cards: null,
    })
  })

  it('is null while Docker is not connected or does not answer', async () => {
    expect(await hostGpus({ docker: { conn: null } } as unknown as App)).toBeNull()
    expect(await hostGpus(speaking('1.52', () => Promise.reject(new Error('no answer'))))).toBeNull()
  })
})

describe('system.host', () => {
  const caller = (app: App, signedIn = true) =>
    appRouter.createCaller({
      app,
      user: signedIn ? { userId: 'u1', username: 'admin', tokenHash: 'x' } : null,
      token: signedIn ? 't' : null,
      ip: '127.0.0.1',
      userAgent: 'test',
      secure: false,
      reply: {} as never,
    })

  it('gives a signed-in user the CPUs and memory, and null without Docker', async () => {
    const app = appWith(async () => ({ NCPU: 6, MemTotal: 12 * GB }))
    expect(await caller(app).system.host()).toEqual({ cpus: 6, memoryBytes: 12 * GB })
    expect(await caller({ docker: { conn: null } } as unknown as App).system.host()).toBeNull()
    await expect(caller(app, false).system.host()).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })
})
