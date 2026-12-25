import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { App } from '#/app.ts'
import type { FolderHelperResult, runFolderHelper } from '#/docker/folder-helper.ts'
import {
  cardsScript,
  GPU_CARDS_DEADLINE_MS,
  GPU_CARDS_RETRY_MS,
  GPU_CARDS_TTL_MS,
  GPU_CARDS_WAIT_MS,
  gpuCards,
  knownGpuCards,
  parseCards,
} from '#/docker/gpu-cards.ts'

// The server's graphics cards (apps/server/src/docker/gpu-cards.ts): what is read of the helper's lines, and how often
// it is asked. The helper is a fake one; test/docker/gpu-cards.test.ts runs its script in the real one.

const line = (o: {
  at?: string
  class?: string
  vendor: string
  device?: string
  driver?: string
  node?: string
  gid?: string
}) =>
  `card at=${o.at ?? '0000:00:02.0'} class=${o.class ?? '0x030000'} vendor=${o.vendor} device=${o.device ?? ''} driver=${o.driver ?? ''} node=${o.node ?? ''} gid=${o.gid ?? ''}`

/** A card whose driver tells no model or UUID. */
const UNNAMED = { model: null, uuid: null }

describe('parseCards', () => {
  it('reads the cards of the three vendors, with the group of their device file', () => {
    expect(
      parseCards(
        [
          line({ vendor: '0x8086', driver: 'i915', node: 'renderD128', gid: '993' }),
          line({ vendor: '0x10de', driver: 'nvidia', node: 'renderD129', gid: '993' }),
          line({ at: '0000:02:00.0', class: '0x030200', vendor: '0x10de', driver: 'nouveau' }),
        ].join('\n'),
      ),
    ).toEqual([
      {
        vendor: 'intel',
        driver: 'i915',
        node: '/dev/dri/renderD128',
        only: false,
        kfd: false,
        groups: [993],
        ...UNNAMED,
      },
      {
        vendor: 'nvidia',
        driver: 'nvidia',
        node: '/dev/dri/renderD129',
        only: false,
        kfd: false,
        groups: [993],
        ...UNNAMED,
      },
      { vendor: 'nvidia', driver: 'nouveau', node: null, only: false, kfd: false, groups: [], ...UNNAMED },
    ])
  })

  it('gives an AMD card /dev/kfd, and its group when that is another one', () => {
    const amd = line({ vendor: '0x1002', driver: 'amdgpu', node: 'renderD128', gid: '105' })
    expect(parseCards(`${amd}\nkfd gid=105\n`)[0]).toMatchObject({ kfd: true, groups: [105] })
    expect(parseCards(`${amd}\nkfd gid=44\n`)[0]).toMatchObject({ kfd: true, groups: [105, 44] })
    expect(parseCards(amd)[0]).toMatchObject({ kfd: false, groups: [105] })
    // an Intel card next to it does not need it
    expect(
      parseCards(`${line({ vendor: '0x8086', driver: 'i915', node: 'renderD129', gid: '105' })}\nkfd gid=44`),
    ).toEqual([
      {
        vendor: 'intel',
        driver: 'i915',
        node: '/dev/dri/renderD129',
        only: false,
        kfd: false,
        groups: [105],
        ...UNNAMED,
      },
    ])
  })

  it('leaves out what is no GPU of theirs: a virtual display, a BMC, an Intel NPU', () => {
    expect(
      parseCards(
        [
          line({ vendor: '0x1af4', driver: 'virtio-pci', node: 'renderD128' }),
          line({ vendor: '0x1a03', driver: 'ast' }),
          line({ class: '0x120000', vendor: '0x8086', driver: 'intel_vpu' }),
          '',
        ].join('\n'),
      ),
    ).toEqual([])
    // the console chip of an older server, which looks like a card
    for (const device of ['0x515e', '0x5969'])
      expect(parseCards(line({ vendor: '0x1002', device, driver: 'radeon', node: 'renderD128' }))).toEqual([])
    // a render node makes it a GPU, whatever its class: some of Intel's are no display controllers
    expect(
      parseCards(line({ class: '0x120000', vendor: '0x8086', driver: 'xe', node: 'renderD128' })),
    ).toHaveLength(1)
    // AMD's Instinct cards are processing accelerators
    expect(
      parseCards(line({ class: '0x120000', vendor: '0x1002', driver: 'amdgpu', node: 'renderD128' })),
    ).toHaveLength(1)
  })

  it('knows whether /dev/dri has the card’s file alone, and that /dev/kfd is amdgpu’s', () => {
    const intel = line({ vendor: '0x8086', driver: 'i915', node: 'renderD128' })
    expect(parseCards(`${intel}\nnodes count=1`)[0]?.only).toBe(true)
    // the other one is a virtual machine's display, say, which is no card in the list
    expect(parseCards(`${intel}\nnodes count=2`)[0]?.only).toBe(false)
    expect(parseCards(`${line({ vendor: '0x8086' })}\nnodes count=1`)[0]?.only).toBe(false)
    const old = line({ vendor: '0x1002', driver: 'radeon', node: 'renderD128' })
    expect(parseCards(`${old}\nkfd gid=44`)[0]).toMatchObject({ kfd: false, groups: [] })
  })

  it('has the model and UUID NVIDIA’s driver tells', () => {
    const named = (uuid: string) =>
      parseCards(
        `${line({ vendor: '0x10de', driver: 'nvidia' })} uuid=${uuid} model=NVIDIA GeForce RTX 3090`,
      )[0]
    expect(named('GPU-fef8089b-1c2d')).toMatchObject({
      vendor: 'nvidia',
      driver: 'nvidia',
      model: 'NVIDIA GeForce RTX 3090',
      uuid: 'GPU-fef8089b-1c2d',
    })
    expect(named('GPU-????????-????')?.uuid).toBeNull()
  })

  it('counts an older card’s second function, which no driver takes, as the same card', () => {
    const first = line({ vendor: '0x8086', driver: 'i915', node: 'renderD128' })
    const second = line({ at: '0000:00:02.1', class: '0x038000', vendor: '0x8086' })
    expect(parseCards(`${first}\n${second}`)).toHaveLength(1)
    // another card without a driver is one, and so is a function that has a driver (a virtual one, say)
    expect(parseCards(`${first}\n${line({ at: '0000:03:00.0', vendor: '0x8086' })}`)).toHaveLength(2)
    expect(
      parseCards(
        `${first}\n${line({ at: '0000:00:02.1', vendor: '0x8086', driver: 'i915', node: 'renderD129' })}`,
      ),
    ).toHaveLength(2)
  })

  it('counts an older card once when Linux has no driver for it at all', () => {
    const card = (slot: string) => [
      line({ at: `${slot}.0`, vendor: '0x1002', device: '0x5b60' }),
      line({ at: `${slot}.1`, class: '0x038000', vendor: '0x1002', device: '0x5b70' }),
    ]
    expect(parseCards(card('0000:03:00').join('\n'))).toEqual([
      { vendor: 'amd', driver: null, node: null, only: false, kfd: false, groups: [], ...UNNAMED },
    ])
    // two of them are two cards
    expect(parseCards([...card('0000:03:00'), ...card('0000:04:00')].join('\n'))).toHaveLength(2)
    // the function with the driver stands for the card, wherever it is in the slot
    const [first = '', second = ''] = card('0000:03:00')
    expect(
      parseCards(`${first}\n${second.replace('driver=', 'driver=radeon')}`).map((c) => c.driver),
    ).toEqual(['radeon'])
    // one with a device file of its own is never left out
    expect(parseCards(`${first}\n${second.replace('node=', 'node=renderD128')}`)).toHaveLength(2)
  })

  it('names no group a container cannot join, or need not', () => {
    for (const gid of ['', '0', '65534', 'render'])
      expect(
        parseCards(line({ vendor: '0x8086', driver: 'i915', node: 'renderD128', gid }))[0]?.groups,
      ).toEqual([])
  })
})

describe('gpuCards', () => {
  const INTEL = line({ vendor: '0x8086', driver: 'i915', node: 'renderD128', gid: '993' })
  const answer = (stdout: string, code = 0): FolderHelperResult => ({ code, stdout, stderr: '' })
  /** An app with a connection of its own. */
  const app = () => ({ instanceId: 'inst', docker: { conn: { docker: {} } } }) as unknown as App
  const helper = (fn: () => Promise<FolderHelperResult>) => vi.fn(fn as unknown as typeof runFolderHelper)

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('looks once for callers close together, reading /dev only, and again after a while', async () => {
    const a = app()
    const run = helper(async () => answer(INTEL))
    expect(knownGpuCards(a)).toBeNull()
    const [one, two] = await Promise.all([gpuCards(a, run), gpuCards(a, run)])
    expect(one).toEqual(two)
    expect(one).toHaveLength(1)
    expect(knownGpuCards(a)).toEqual(one)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0]?.slice(1)).toEqual([
      'inst',
      { hostPath: '/dev', readOnly: true, noSelinux: true, script: cardsScript() },
    ])
    vi.advanceTimersByTime(GPU_CARDS_TTL_MS - 1)
    await gpuCards(a, run)
    expect(run).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    await gpuCards(a, run)
    expect(run).toHaveBeenCalledTimes(2)
    // a reconnect looks again
    await gpuCards(app(), run)
    expect(run).toHaveBeenCalledTimes(3)
  })

  it('is null when it could not look, which is not no card, and tries again sooner', async () => {
    const a = app()
    let fails = true
    const run = helper(async () => {
      if (fails) throw new Error('mounts denied')
      return answer('')
    })
    expect(await gpuCards(a, run)).toBeNull()
    expect(await gpuCards(a, run)).toBeNull()
    expect(run).toHaveBeenCalledTimes(1)
    fails = false
    vi.advanceTimersByTime(GPU_CARDS_RETRY_MS)
    expect(await gpuCards(a, run)).toEqual([])
    expect(
      await gpuCards(
        app(),
        helper(async () => answer(INTEL, 1)),
      ),
    ).toBeNull()
    expect(await gpuCards({ docker: { conn: null } } as unknown as App, run)).toBeNull()
  })

  it('does not hold up a caller for long, and has the answer for the next one', async () => {
    const a = app()
    let done = (_: FolderHelperResult) => {}
    const run = helper(() => new Promise((resolve) => (done = resolve)))
    const first = gpuCards(a, run)
    await vi.advanceTimersByTimeAsync(GPU_CARDS_WAIT_MS)
    expect(await first).toBeNull()
    // nor the next one at all: its time is counted from the start of the lookup
    expect(await gpuCards(a, run)).toBeNull()
    done(answer(INTEL))
    await vi.advanceTimersByTimeAsync(0)
    expect(await gpuCards(a, run)).toHaveLength(1)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('starts another lookup when one hangs', async () => {
    const a = app()
    let hangs = true
    const run = helper(() => (hangs ? new Promise(() => {}) : Promise.resolve(answer(INTEL))))
    const first = gpuCards(a, run)
    await vi.advanceTimersByTimeAsync(GPU_CARDS_DEADLINE_MS - 1)
    expect(await first).toBeNull()
    hangs = false
    expect(await gpuCards(a, run)).toBeNull()
    expect(run).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(await gpuCards(a, run)).toHaveLength(1)
    expect(run).toHaveBeenCalledTimes(2)
  })
})
