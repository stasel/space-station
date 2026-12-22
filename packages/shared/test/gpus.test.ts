import { describe, expect, it } from 'vitest'
import {
  canStartFirst,
  chooseStrategy,
  defaultSpec,
  describeGpus,
  describeNewService,
  diffSpecs,
  type GpuCard,
  type Gpus,
  gpusSchema,
  gpuWarnings,
  type HostGpus,
  isCdiName,
  isGpuId,
  type ServiceSpec,
  sameSpec,
  serviceSpecObject,
  serviceSpecSchema,
} from '../src/index.ts'

// GPU access (`advanced.gpus`): the setting and the ids it takes, the review's line, the start-first rule and the
// warnings about what this server offers.

const base = defaultSpec({ type: 'image', image: 'ollama/ollama:latest' })
const spec = (gpus: Gpus): ServiceSpec => ({ ...base, advanced: { ...base.advanced, gpus } })
const OFF: Gpus = { type: 'off' }
const ALL: Gpus = { type: 'all' }
const ids = (...list: string[]): Gpus => ({ type: 'ids', ids: list })

describe('the setting', () => {
  it('is off in a spec stored before it, with or without advanced settings', () => {
    const { gpus: _gpus, ...advanced } = { ...base.advanced, groupAdd: ['110'], privileged: true }
    const old = serviceSpecObject.parse({ ...base, advanced })
    expect(old.advanced).toEqual({ ...advanced, gpus: OFF })
    expect(serviceSpecObject.parse({ source: base.source }).advanced.gpus).toEqual(OFF)
    // and so it is no change against a spec of today
    expect(diffSpecs(old, { ...base, advanced: { ...base.advanced, ...advanced } })).toEqual([])
  })

  it('takes all, a number of them, or ids of either kind', () => {
    for (const gpus of [OFF, ALL, { type: 'count', count: 2 } as const, ids('0', 'nvidia.com/gpu=1')])
      expect(serviceSpecSchema.parse(spec(gpus)).advanced.gpus).toEqual(gpus)
    for (const bad of [
      { type: 'count', count: 0 },
      { type: 'count', count: 1.5 },
      { type: 'count' },
      { type: 'ids', ids: [] },
      { type: 'ids', ids: ['0', '0'] },
      { type: 'ids', ids: ['0,1'] },
      { type: 'some' },
    ])
      expect(gpusSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    expect(gpusSchema.safeParse({ type: 'ids', ids: ['first'] }).error?.issues[0]?.message).toBe(
      'Use a GPU number or UUID (0, GPU-…), or a CDI name (nvidia.com/gpu=0)',
    )
  })

  it('knows a GPU id from other words, and a CDI name from a plain id', () => {
    for (const id of ['0', '12', '0:1', 'GPU-fef8089b', 'MIG-1b3e-4c', 'MIG-GPU-fef8089b/1/2'])
      expect([isGpuId(id), isCdiName(id)], id).toEqual([true, false])
    for (const id of [
      'nvidia.com/gpu=0',
      'nvidia.com/gpu=all',
      'nvidia.com/gpu=0:1',
      'docker.com/gpu=webgpu',
      // a dot in the class, which the CDI specification takes since 0.6
      'vendor.com/gpu.shared=0',
    ])
      expect([isGpuId(id), isCdiName(id)], id).toEqual([true, true])
    // `none` would run the container without a GPU and say nothing
    for (const id of [
      '',
      'all',
      'none',
      'void',
      'gpu',
      '-1',
      '0 1',
      '/dev/dri',
      'nvidia.com/gpu',
      'nvidia.com/gpu=',
    ])
      expect(isGpuId(id), id).toBe(false)
  })
})

describe('the review', () => {
  it('says the change in words, and that it needs a new container', () => {
    expect(diffSpecs(spec(OFF), spec(ALL))).toEqual([
      {
        section: 'advanced',
        label: 'GPUs',
        kind: 'changed',
        before: 'none',
        after: 'all GPUs',
        impact: 'restart',
      },
    ])
    expect(
      [{ type: 'count', count: 1 }, { type: 'count', count: 2 }, ids('0', 'GPU-a')].map((g) =>
        describeGpus(g as Gpus),
      ),
    ).toEqual(['1 GPU', '2 GPUs', '0, GPU-a'])
    expect(describeNewService(spec(ALL)).map((c) => [c.label, c.after])).toEqual([
      ['Source', 'ollama/ollama:latest'],
      ['GPUs', 'all GPUs'],
    ])
  })

  it('takes chosen GPUs as a set: one taken out and picked again is no change', () => {
    expect(sameSpec(spec(ids('0', '1')), spec(ids('1', '0')))).toBe(true)
    expect(diffSpecs(spec(ids('0', '1')), spec(ids('1', '0')))).toEqual([])
    expect(sameSpec(spec(ids('0', '1')), spec(ids('0')))).toBe(false)
  })
})

describe('the start-first rule', () => {
  it('never starts next to a container that holds a GPU, or takes one', () => {
    expect(canStartFirst(spec(OFF), spec(OFF))).toBe(true)
    for (const gpus of [ALL, { type: 'count', count: 1 } as const, ids('0')]) {
      expect(canStartFirst(spec(gpus)), describeGpus(gpus)).toBe(false)
      // turning it off still replaces a container that has it
      expect(canStartFirst(spec(OFF), spec(gpus)), describeGpus(gpus)).toBe(false)
      expect(chooseStrategy(true, spec(gpus), spec(OFF))).toBe('recreate')
    }
  })
})

describe('what this server offers', () => {
  const host = (o: Partial<HostGpus>): HostGpus => ({ runtimes: ['runc'], cdiDevices: [], cards: null, ...o })
  const card = (vendor: GpuCard['vendor'], driver: string | null): GpuCard => ({
    vendor,
    driver,
    node: driver && '/dev/dri/renderD128',
    only: driver !== null,
    kfd: false,
    groups: [],
    model: null,
    uuid: null,
  })
  const NO_GPU =
    'Docker shows no GPU on this server, so the deploy will probably fail. An NVIDIA GPU needs the NVIDIA Container Toolkit'
  /** Docker Desktop on a Mac: a CDI device that is a GPU of sorts, and nothing for `--gpus`. */
  const desktop = host({ cdiDevices: ['docker.com/gpu=webgpu'] })

  it('warns when Docker shows no NVIDIA or AMD GPU, whatever other device it lists', () => {
    for (const gpus of [ALL, { type: 'count', count: 1 } as const, ids('0')])
      expect(gpuWarnings(gpus, desktop), describeGpus(gpus)).toEqual([NO_GPU])
    expect(gpuWarnings(OFF, desktop)).toEqual([])
    expect(gpuWarnings(ids('docker.com/gpu=webgpu'), desktop)).toEqual([])
  })

  it('is quiet with the runtime or a CDI device of either vendor, and while Docker does not answer', () => {
    // the cards found do not count against Docker's own word: an NVIDIA Jetson has no PCI card
    expect(gpuWarnings(ALL, host({ runtimes: ['nvidia', 'runc'], cards: [] }))).toEqual([])
    for (const id of ['nvidia.com/gpu=0', 'amd.com/gpu=0'])
      expect(gpuWarnings(ALL, host({ cdiDevices: [id] })), id).toEqual([])
    expect(gpuWarnings(ALL, null)).toEqual([])
  })

  it('says what the server lacks for the card it has', () => {
    const told = (...cards: GpuCard[]) => gpuWarnings(ALL, host({ cards }))[0]
    expect(told()).toBe(
      'Space station finds no GPU on this server, so the deploy will probably fail. An NVIDIA GPU needs the NVIDIA Container Toolkit',
    )
    expect(told(card('nvidia', 'nvidia'))).toBe(
      'This server has an NVIDIA GPU, but Docker shows no sign of the NVIDIA Container Toolkit, so the deploy will probably fail. Install it and restart Docker',
    )
    // with the driver Linux brings, or none, NVIDIA's toolkit has nothing to give
    for (const driver of ['nouveau', null])
      expect(told(card('nvidia', driver)), String(driver)).toBe(
        "This server has an NVIDIA GPU, but NVIDIA's driver does not run it, so the deploy will probably fail. Install NVIDIA's driver and the NVIDIA Container Toolkit",
      )
    expect(told(card('intel', 'i915'))).toBe(
      'This server has an Intel GPU, which a container gets as a device, so the deploy will probably fail. Choose Intel GPU under GPUs on the Advanced tab instead',
    )
    expect(told(card('amd', 'amdgpu'))).toContain('Choose AMD GPU under GPUs')
    // a card the drop-down does not offer is not the advice
    const missing = { ...card('intel', 'i915'), node: null }
    expect(told(missing)).toBe(
      'This server has an Intel GPU, but it is missing from /dev/dri, so the deploy will probably fail. Pass /dev/dri through to where Docker runs',
    )
    expect(told(missing, card('amd', 'amdgpu'))).toContain('Choose AMD GPU under GPUs')
    expect(told(card('intel', null))).toContain('but Linux has no driver for it')
    for (const vendor of ['nvidia', 'amd'] as const)
      for (const driver of ['vfio-pci', 'nvgrace_gpu_vfio_pci', 'pci-stub', 'pciback'])
        expect(told({ ...card(vendor, driver), node: null }), driver).toContain('kept for a virtual machine')
    // the one the toolkit is for goes before the others
    expect(told(card('intel', 'i915'), card('nvidia', 'nvidia'))).toContain('NVIDIA Container Toolkit')
  })

  it('names the CDI devices Docker does not list, unless it cannot list them', () => {
    expect(
      gpuWarnings(ids('nvidia.com/gpu=0', 'nvidia.com/gpu=3'), host({ cdiDevices: ['nvidia.com/gpu=0'] })),
    ).toEqual(['Docker does not list nvidia.com/gpu=3 on this server'])
    expect(gpuWarnings(ids('nvidia.com/gpu=3'), host({ cdiDevices: null }))).toEqual([])
    expect(gpuWarnings(ids('0', 'nvidia.com/gpu=3'), desktop)).toEqual([
      NO_GPU,
      'Docker does not list nvidia.com/gpu=3 on this server',
    ])
  })
})
