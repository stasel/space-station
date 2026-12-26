import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runFolderHelper } from '#/docker/folder-helper.ts'
import { hostResources } from '#/docker/host.ts'
import { cpuPercent, parseCpuTimes, parseLoad, parseMemory } from '#/metrics/host.ts'
import { bootPanel, type Harness } from './harness.ts'

// What metrics/host.ts builds on, held to a real Docker host: a container without limits sees the server's own CPU,
// memory and load in /proc, and its root folder reports the disk Docker keeps images and containers on. The numbers
// are read by a helper container and given to the same parsers. And system.load on a real start, whose reader is fixed.

let h: Harness

beforeAll(async () => {
  h = await bootPanel()
})

afterAll(() => h?.close())

describe('what a container sees of its server', () => {
  it('is the memory, the CPUs and the disk of the Docker host, not numbers of its own', async () => {
    const { docker } = h.panel.app.docker.get()
    const { DockerRootDir } = (await docker.info()) as { DockerRootDir: string }
    const r = await runFolderHelper(docker, h.panel.app.instanceId, {
      // Docker's own folder, only to ask which disk it is on
      hostPath: DockerRootDir,
      readOnly: true,
      script: [
        'cat /proc/stat',
        'echo ---',
        'cat /proc/meminfo',
        'echo ---',
        'cat /proc/loadavg',
        'echo ---',
        "stat -f -c '%S %b %a' /",
        "stat -f -c '%S %b %a' /folder",
        'echo ---',
        'sleep 1; cat /proc/stat',
      ].join('; '),
    })
    expect([r.code, r.stderr]).toEqual([0, ''])
    const [stat = '', meminfo = '', loadavg = '', disks = '', later = ''] = r.stdout.split('---\n')

    const host = await hostResources(h.panel.app)
    expect(host).not.toBeNull()
    expect(parseMemory(meminfo).memTotal).toBe(host?.memoryBytes)
    expect(parseMemory(meminfo).mem).toBeGreaterThan(0)
    expect(stat.match(/^cpu\d+ /gm)).toHaveLength(host?.cpus ?? 0)
    expect(parseLoad(loadavg)).toBeGreaterThanOrEqual(0)
    const [before, after] = [parseCpuTimes(stat), parseCpuTimes(later)]
    // a second of every core, in hundredths; a busy machine gives the helper its turn late
    expect(after.total - before.total).toBeGreaterThan((host?.cpus ?? 0) * 50)
    expect(cpuPercent(before, after)).toBeGreaterThanOrEqual(0)

    const [root, own] = disks
      .trim()
      .split('\n')
      .map((line) => {
        const [unit = 0, blocks = 0, free = 0] = line.split(' ').map(Number)
        return { size: unit * blocks, free: unit * free }
      })
    expect(root?.size).toBeGreaterThan(0)
    expect(root?.size).toBe(own?.size)
    // something may write between the two
    expect(Math.abs((root?.free ?? 0) - (own?.free ?? 0))).toBeLessThan(1024 ** 3)
  })
})

describe('system.load', () => {
  it('gives the first sample and the disks soon after the start', async () => {
    const got = await h.api.system.load.query({ range: '1h' })
    expect(got.current).toMatchObject({ cpu: 12.5, temp: 48.5 })
    expect(got.disks.map((d) => [d.holds, d.nearlyFull])).toEqual([
      ['data', false],
      ['docker', false],
    ])
    // a refused range, and a longer one that has nothing yet
    await expect(h.api.system.load.query({ range: '10m' as '1h' })).rejects.toThrow()
    expect((await h.api.system.load.query({ range: '7d' })).points.length).toBeLessThanOrEqual(1)
  })
})
