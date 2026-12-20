import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import { LABEL } from '#/docker/labels.ts'
import { LINGER_MS, LIST_MS, LiveMetrics, TICK_MS } from '#/metrics/live.ts'
import type { Sample } from '#/metrics/sampler.ts'

// The Metrics tab's live range (metrics/live.ts) against a Docker that streams the stats the test writes: a point
// every 2 s of the readings Docker sends each second, streams only while someone watches.

const MB = 1024 * 1024
const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} }

/** A container's counters so far, as Docker sends them: CPU and network are totals. */
interface Counts {
  cpu: number
  sys: number
  rx: number
  tx: number
  read: boolean
}

class StreamingDocker {
  running: { id: string; serviceId: string }[] = []
  readonly lists: { filters: { status: string[]; label: string[] } }[] = []
  /** Each stats stream opened, by container id, and whether it was aborted. */
  readonly streams = new Map<string, { stream: PassThrough; signal: AbortSignal }>()
  readonly opened: string[] = []
  readonly #counts = new Map<string, Counts>()

  async listContainers(opts: { filters: { status: string[]; label: string[] } }) {
    this.lists.push(opts)
    return this.running
      .filter((c) => opts.filters.label.includes(`${LABEL.serviceId}=${c.serviceId}`))
      .map((c) => ({ Id: c.id }))
  }

  getContainer(id: string) {
    return {
      stats: async (opts: { stream: true; abortSignal: AbortSignal }) => {
        const stream = new PassThrough()
        opts.abortSignal.addEventListener('abort', () => stream.destroy())
        this.streams.set(id, { stream, signal: opts.abortSignal })
        this.opened.push(id)
        return stream
      },
    }
  }

  /**
   * Docker's reading of a container: `cpu` percent of one core since the previous reading, the memory it uses, and
   * the bytes it received and sent since then. The first reading of a stream has no previous one (no precpu_stats).
   */
  read(id: string, r: { cpu: number; mem: number; rx?: number; tx?: number }): void {
    const c = this.#counts.get(id) ?? { cpu: 0, sys: 0, rx: 0, tx: 0, read: false }
    const pre = { cpu_usage: { total_usage: c.cpu }, system_cpu_usage: c.sys }
    c.cpu += r.cpu * 10
    c.sys += 1000
    c.rx += r.rx ?? 0
    c.tx += r.tx ?? 0
    const stats = {
      cpu_stats: { cpu_usage: { total_usage: c.cpu }, system_cpu_usage: c.sys, online_cpus: 1 },
      precpu_stats: c.read ? pre : {},
      memory_stats: { usage: r.mem, limit: 1024 * MB, stats: {} },
      networks: { eth0: { rx_bytes: c.rx, tx_bytes: c.tx } },
    }
    c.read = true
    this.#counts.set(id, c)
    this.streams.get(id)?.stream.write(`${JSON.stringify(stats)}\n`)
  }
}

let live: LiveMetrics | undefined
beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  live?.stop()
  live = undefined
  vi.useRealTimers()
})

function setup() {
  const docker = new StreamingDocker()
  const app = { log: quiet, docker: { conn: { docker } }, instanceId: 'live-test' } as unknown as App
  live = new LiveMetrics(app)
  return { docker, live }
}

/** A viewer: the points it got, and its off(). */
function viewer(live: LiveMetrics, serviceId: string) {
  const points: Sample[] = []
  const { samples, off } = live.watch(serviceId, (s) => points.push(s))
  return { samples, points, off }
}

const later = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe('live metrics', () => {
  it('make a point every 2 s of the two readings Docker sends in that time, averaged', async () => {
    const { docker, live } = setup()
    docker.running = [{ id: 'c1', serviceId: 'svc_a' }]
    const v = viewer(live, 'svc_a')
    await later(0)
    expect(docker.opened).toEqual(['c1'])
    // only this instance's containers of the service
    expect(docker.lists[0]?.filters).toEqual({
      status: ['running'],
      label: [`${LABEL.instance}=live-test`, `${LABEL.role}=service`, `${LABEL.serviceId}=svc_a`],
    })

    // the stream's first reading has no CPU to tell: it only starts the counters
    await later(500)
    docker.read('c1', { cpu: 99, mem: 100 * MB })
    await later(1000)
    docker.read('c1', { cpu: 20, mem: 100 * MB, rx: 2 * MB })
    await later(500)
    expect(v.points).toHaveLength(1)
    expect(v.points[0]).toMatchObject({ cpu: 20, mem: 100 * MB, rx: 2 * MB, tx: 0 })

    await later(500)
    docker.read('c1', { cpu: 40, mem: 100 * MB, rx: 2 * MB, tx: 1 * MB })
    await later(1000)
    docker.read('c1', { cpu: 60, mem: 200 * MB, rx: 4 * MB })
    await later(500)
    expect(v.points).toHaveLength(2)
    expect(v.points[1]).toMatchObject({
      cpu: 50,
      mem: 150 * MB,
      memLimit: 1024 * MB,
      rx: 3 * MB,
      tx: 0.5 * MB,
    })
    expect((v.points[1] as Sample).t - (v.points[0] as Sample).t).toBe(TICK_MS)

    // no reading since the last point: no point
    await later(TICK_MS)
    expect(v.points).toHaveLength(2)
  })

  it('add up the old and the new container while a start-first deploy runs both', async () => {
    const { docker, live } = setup()
    docker.running = [
      { id: 'old', serviceId: 'svc_a' },
      { id: 'new', serviceId: 'svc_a' },
      // another service's container is not streamed
      { id: 'other', serviceId: 'svc_b' },
    ]
    const v = viewer(live, 'svc_a')
    await later(0)
    expect(docker.opened.sort()).toEqual(['new', 'old'])
    await later(500)
    docker.read('old', { cpu: 0, mem: 0 })
    docker.read('new', { cpu: 0, mem: 0 })
    await later(1000)
    docker.read('old', { cpu: 2, mem: 300 * MB, rx: 1 * MB })
    docker.read('new', { cpu: 60, mem: 180 * MB, rx: 2 * MB })
    await later(500)
    expect(v.points).toEqual([expect.objectContaining({ cpu: 62, mem: 480 * MB, rx: 3 * MB })])
  })

  it('stream a container that starts at the next listing, and stop with one that stops', async () => {
    const { docker, live } = setup()
    const v = viewer(live, 'svc_a')
    await later(0)
    expect(docker.opened).toEqual([])
    // a deploy started it
    docker.running = [{ id: 'c1', serviceId: 'svc_a' }]
    await later(LIST_MS)
    expect(docker.opened).toEqual(['c1'])
    docker.read('c1', { cpu: 0, mem: 0 })
    await later(1000)
    docker.read('c1', { cpu: 10, mem: 50 * MB })
    await later(TICK_MS)
    const made = v.points.length
    expect(made).toBeGreaterThan(0)

    // it stopped: Docker ends its stream, and nothing more comes
    docker.running = []
    docker.streams.get('c1')?.stream.end()
    await later(LIST_MS)
    expect(v.points).toHaveLength(made)
    expect(docker.opened).toEqual(['c1'])
  })

  it('share one set of streams between viewers, and end them a minute after the last one leaves', async () => {
    const { docker, live } = setup()
    docker.running = [{ id: 'c1', serviceId: 'svc_a' }]
    const first = viewer(live, 'svc_a')
    await later(0)
    docker.read('c1', { cpu: 0, mem: 0 })
    for (let i = 0; i < 6; i++) {
      await later(1000)
      docker.read('c1', { cpu: 10, mem: 50 * MB })
    }
    await later(1000)
    expect(first.points).toHaveLength(3)

    // a second viewer gets the points made so far, and the same stream
    const second = viewer(live, 'svc_a')
    expect(second.samples).toEqual(first.points)
    first.off()
    second.off()
    // off() twice does no harm
    second.off()

    // back within the minute: the stream still ran, and made a point of the reading left over
    await later(LINGER_MS - 10_000)
    const third = viewer(live, 'svc_a')
    expect(third.samples).toHaveLength(4)
    expect(third.samples.slice(0, 3)).toEqual(first.points)
    expect(docker.opened).toEqual(['c1'])
    third.off()

    await later(LINGER_MS - 1)
    expect(docker.streams.get('c1')?.signal.aborted).toBe(false)
    await later(1)
    expect(docker.streams.get('c1')?.signal.aborted).toBe(true)
    expect(live.watched()).toEqual([])
    // no more listings once nobody watches
    const lists = docker.lists.length
    await later(LIST_MS * 3)
    expect(docker.lists).toHaveLength(lists)
  })

  it('keep the last 10 minutes: 300 points', async () => {
    const { docker, live } = setup()
    docker.running = [{ id: 'c1', serviceId: 'svc_a' }]
    const v = viewer(live, 'svc_a')
    await later(500)
    for (let s = 0; s < 11 * 60; s++) {
      docker.read('c1', { cpu: s % 100, mem: 10 * MB })
      await later(1000)
    }
    const next = viewer(live, 'svc_a')
    expect(next.samples).toHaveLength(300)
    const first = next.samples[0] as Sample
    const last = next.samples.at(-1) as Sample
    expect(last.t - first.t).toBe(10 * 60_000 - TICK_MS)
    expect(v.points.length).toBeGreaterThan(300)
  })

  it('stop every stream when the server stops', async () => {
    const { docker, live } = setup()
    docker.running = [{ id: 'c1', serviceId: 'svc_a' }]
    viewer(live, 'svc_a')
    await later(0)
    live.stop()
    expect(docker.streams.get('c1')?.signal.aborted).toBe(true)
    expect(live.watched()).toEqual([])
  })
})
