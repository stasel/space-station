import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runFolderHelper } from '#/docker/folder-helper.ts'
import { cardsScript, parseCards } from '#/docker/gpu-cards.ts'
import { instanceFilter } from '#/docker/labels.ts'
import { bootPanel, type Harness } from './harness.ts'

// The look at the server's graphics cards in the real helper: its script against a made-up server with cards of every
// vendor, as this one may have none, and system.gpus against this server, whatever it has.

let h: Harness
let empty = ''

beforeAll(async () => {
  h = await bootPanel()
  empty = realpathSync(mkdtempSync(join(tmpdir(), 'panel-gpus-')))
})

afterAll(async () => {
  if (empty) rmSync(empty, { recursive: true, force: true })
  await h?.close()
})

/**
 * Shell lines that make a PCI device, as /sys has them: files, a link to its driver, and a folder per device node with
 * a link to it under class/drm.
 */
const pci = (address: string, cls: string, vendor: string, driver: string | null, nodes: string[] = []) => {
  const dir = `/dev/shm/sys/bus/pci/devices/${address}`
  return [
    `mkdir -p ${dir}`,
    `echo ${cls} > ${dir}/class`,
    `echo ${vendor} > ${dir}/vendor`,
    driver ? `ln -s ../../../../bus/pci/drivers/${driver} ${dir}/driver` : '',
    ...nodes.map((n) => `mkdir -p ${dir}/drm/${n} && ln -s ${dir}/drm/${n} /dev/shm/sys/class/drm/${n}`),
  ].join('\n')
}

describe('the look at the graphics cards', () => {
  it('reads each card, its driver, its device file and that file’s group', async () => {
    const { docker } = h.panel.app.docker.get()
    const unnamed = { model: null, uuid: null }
    const made = [
      'mkdir -p /dev/shm/sys/class/drm',
      pci('0000:00:00.0', '0x060000', '0x8086', null),
      pci('0000:00:02.0', '0x030000', '0x8086', 'i915', ['card0', 'renderD128']),
      pci('0000:00:0b.0', '0x120000', '0x8086', 'intel_vpu'),
      pci('0000:01:00.0', '0x030000', '0x10de', 'nvidia', ['card1', 'renderD129']),
      pci('0000:02:00.0', '0x030200', '0x10de', null),
      pci('0000:03:00.0', '0x038000', '0x1002', 'amdgpu', ['card2', 'renderD130']),
      pci('0000:04:00.0', '0x030000', '0x1a03', 'ast', ['card3']),
      // in /sys only, as in an LXC container that was not given the card
      pci('0000:05:00.0', '0x030000', '0x8086', 'xe', ['card4', 'renderD131']),
      // a GPU of another class, which its render node tells, and a virtual display
      pci('0000:06:00.0', '0x120000', '0x8086', 'xe', ['renderD132']),
      pci('0000:07:00.0', '0x030000', '0x1af4', 'virtio-pci', ['renderD133']),
      // a part of the AMD card, which is no device file of another one
      'ln -s ../../devices/platform/amdgpu_xcp_0/drm/renderD134 /dev/shm/sys/class/drm/renderD134',
      // a virtual function of the NVIDIA card, for a virtual machine
      pci('0000:01:00.4', '0x030000', '0x10de', 'nvidia'),
      'ln -s ../0000:01:00.0 /dev/shm/sys/bus/pci/devices/0000:01:00.4/physfn',
      'info=/dev/shm/proc/driver/nvidia/gpus/0000:01:00.0 && mkdir -p $info',
      String.raw`printf 'Model: \t\t NVIDIA GeForce RTX 3090\nIRQ:   \t\t 155\nGPU UUID: \t GPU-fef8089b-1c2d\n' > $info/information`,
      'mkdir -p /dev/shm/dev/dri',
      'cd /dev/shm/dev && touch kfd && for n in 128 129 130 132 133 134; do touch dri/renderD$n; done',
      'chgrp 993 dri/* && chgrp 44 kfd',
    ].join('\n')
    const r = await runFolderHelper(docker, h.panel.app.instanceId, {
      hostPath: empty,
      readOnly: true,
      // only for the made-up groups: the real look has no capability at all
      capAdd: ['CHOWN'],
      script: `set -e\n${made}\nset +e\n${cardsScript('/dev/shm/sys', '/dev/shm/dev', '/dev/shm/proc')}`,
    })
    expect([r.code, r.stderr]).toEqual([0, ''])
    expect(parseCards(r.stdout)).toEqual([
      {
        vendor: 'intel',
        driver: 'i915',
        node: '/dev/dri/renderD128',
        only: false,
        kfd: false,
        groups: [993],
        ...unnamed,
      },
      {
        vendor: 'nvidia',
        driver: 'nvidia',
        node: '/dev/dri/renderD129',
        only: false,
        kfd: false,
        groups: [993],
        model: 'NVIDIA GeForce RTX 3090',
        uuid: 'GPU-fef8089b-1c2d',
      },
      { vendor: 'nvidia', driver: null, node: null, only: false, kfd: false, groups: [], ...unnamed },
      {
        vendor: 'amd',
        driver: 'amdgpu',
        node: '/dev/dri/renderD130',
        only: false,
        kfd: true,
        groups: [993, 44],
        ...unnamed,
      },
      { vendor: 'intel', driver: 'xe', node: null, only: false, kfd: false, groups: [], ...unnamed },
      {
        vendor: 'intel',
        driver: 'xe',
        node: '/dev/dri/renderD132',
        only: false,
        kfd: false,
        groups: [993],
        ...unnamed,
      },
    ])
    // 128, 129, 130, 132 and the display's 133
    expect(r.stdout).toContain('nodes count=5')
  })

  it('answers for this server, and leaves no helper behind', async () => {
    const gpus = await h.api.system.gpus.query()
    expect(gpus?.runtimes).toContain('runc')
    // Docker let the helper see /dev and /sys: a list, not null. Null is also "not yet" on a busy machine, where the look
    // takes longer than a caller waits (GPU_CARDS_WAIT_MS), so it is asked again, as the page does
    await expect
      .poll(async () => (await h.api.system.gpus.query())?.cards, { interval: 1_000, timeout: 60_000 })
      .toBeInstanceOf(Array)
    const { docker } = h.panel.app.docker.get()
    const filters = instanceFilter(h.panel.app.instanceId)
    await expect
      .poll(async () => (await docker.listContainers({ all: true, filters })).length, { timeout: 10_000 })
      .toBe(0)
  })
})
