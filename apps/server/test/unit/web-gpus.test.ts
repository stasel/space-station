import type { GpuCard, Gpus, HostGpus } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import {
  chooseGpus,
  type GpuFields,
  gpuChoiceOf,
  gpuChoices,
  gpuItems,
  gpuLabel,
  NO_MEMORY,
  noGpuText,
  toggleGpu,
  toolkitCommands,
} from '../../../web/src/lib/gpus.ts'

// The GPUs drop-down of the Advanced tab: what it offers for the server's cards and Docker's own GPUs, what a choice
// sets, and its list to choose from (apps/web/src/lib/gpus.ts).

const OFF: Gpus = { type: 'off' }
const fields = (o: Partial<GpuFields> = {}): GpuFields => ({ gpus: OFF, devices: '', groups: '', ...o })
const host = ({ cards = null, ...o }: Partial<HostGpus> = {}): HostGpus => ({
  runtimes: ['runc'],
  cdiDevices: [],
  // as the server tells it, when these are all it has
  cards: cards?.map((c) => ({ ...c, only: !!c.node && cards.filter((x) => x.node).length === 1 })) ?? null,
  ...o,
})
const card = (vendor: GpuCard['vendor'], driver: string | null, o: Partial<GpuCard> = {}): GpuCard => ({
  vendor,
  driver,
  node: null,
  only: false,
  kfd: false,
  groups: [],
  model: null,
  uuid: null,
  ...o,
})

const intel = card('intel', 'i915', { node: '/dev/dri/renderD128', groups: [993] })
const amd = card('amd', 'amdgpu', { node: '/dev/dri/renderD128', kfd: true, groups: [105] })
const nvidia = card('nvidia', 'nvidia', { node: '/dev/dri/renderD129', groups: [993] })

/** Two GPUs as NVIDIA's CDI spec names them: by number, by UUID, and all. */
const server = host({
  runtimes: ['nvidia', 'runc'],
  cdiDevices: [
    'nvidia.com/gpu=10',
    'nvidia.com/gpu=GPU-b',
    'nvidia.com/gpu=all',
    'nvidia.com/gpu=2',
    'nvidia.com/gpu=GPU-a',
    'vendor.com/nic=eth0',
  ],
})
const plain = host({ runtimes: ['nvidia', 'runc'] })
const labels = (h: HostGpus | null, f: Partial<GpuFields> = {}) =>
  gpuChoices(h, fields(f)).map((c) => c.label)
/** The settings after a choice, with nothing remembered of earlier ones. */
const chosenFrom = (value: string, h: HostGpus | null, f: GpuFields) => chooseGpus(value, h, f).fields

describe('the GPUs Docker gives', () => {
  const four = ['None', 'All GPUs', '1 GPU', '2 GPUs', '3 GPUs', '4 GPUs', 'Choose GPUs…']

  it('go up to as many as Docker names or the server has, or to 4 when neither tells', () => {
    expect(labels(server)).toEqual(['None', 'All GPUs', '1 GPU', '2 GPUs', 'Choose GPUs…'])
    expect(labels(plain)).toEqual(four)
    expect(labels(null)).toEqual(four)
    expect(labels({ ...plain, cards: [nvidia] })).toEqual(['None', 'All GPUs', '1 GPU', 'Choose GPUs…'])
    // no card found is no proof that there is none
    expect(labels(host({ cards: [] }))).toEqual(four)
  })

  it('keep a higher number that is set, and always have the value the drop-down shows', () => {
    expect(labels(server, { gpus: { type: 'count', count: 8 } })).toContain('8 GPUs')
    for (const h of [server, plain, null, host({ cards: [intel] }), host({ cards: [intel, nvidia] })])
      for (const gpus of [
        OFF,
        { type: 'all' },
        { type: 'count', count: 2 },
        { type: 'count', count: 8 },
        { type: 'ids', ids: ['0'] },
      ] satisfies Gpus[]) {
        const value = gpuChoiceOf(h, fields({ gpus }))
        expect(gpuChoices(h, fields({ gpus })).map((c) => c.value)).toContain(value)
        expect(chooseGpus(value, h, fields(), { ...NO_MEMORY, ids: ['0'] }).fields).toEqual(fields({ gpus }))
      }
  })
})

describe('an Intel or AMD card', () => {
  it('is offered by name, without the GPUs only Docker could give', () => {
    expect(labels(host({ cards: [intel] }))).toEqual(['None', 'Intel GPU'])
    // but not when it is set, or when Docker can
    expect(labels(host({ cards: [intel] }), { gpus: { type: 'all' } })).toEqual([
      'None',
      'Intel GPU',
      'All GPUs',
    ])
    expect(labels(host({ cards: [intel], cdiDevices: ['intel.com/gpu=card0'] }))).toEqual([
      'None',
      'Intel GPU',
      'Choose GPUs…',
    ])
    expect(labels(host({ cards: [amd], cdiDevices: ['amd.com/gpu=0', 'amd.com/gpu=all'] }))).toEqual([
      'None',
      'AMD GPU',
      'All GPUs',
      '1 GPU',
      'Choose GPUs…',
    ])
  })

  it('next to an NVIDIA one says whose GPUs the others are', () => {
    expect(labels(host({ cards: [intel, nvidia] }))).toEqual([
      'None',
      'Intel GPU',
      'All NVIDIA GPUs',
      '1 NVIDIA GPU',
      'Choose NVIDIA GPUs…',
    ])
  })

  it('without a device file is there with the reason, but not to be chosen', () => {
    const label = (driver: string) => labels(host({ cards: [card('amd', driver)] }))[1]
    expect(label('vfio-pci')).toBe('AMD GPU: kept for a virtual machine')
    expect(label('amdgpu')).toBe('AMD GPU: missing from /dev/dri')
    expect(gpuChoices(host({ cards: [card('intel', null)] }), fields())).toEqual([
      { value: 'off', label: 'None' },
      { value: 'card:0', label: 'Intel GPU: Linux has no driver for it', disabled: true },
    ])
  })

  it('fills in Devices and Supplementary groups, after what is there', () => {
    const h = host({ cards: [intel] })
    const value = `card:${intel.node}`
    const chosen = chosenFrom(value, h, fields({ devices: '/dev/ttyUSB0', groups: 'dialout' }))
    expect(chosen).toEqual({
      gpus: OFF,
      devices: '/dev/ttyUSB0\n/dev/dri:/dev/dri:rwm',
      groups: 'dialout\n993',
    })
    expect(gpuChoiceOf(h, chosen)).toBe(value)
    // a group that is there already stays once
    expect(chosenFrom(value, h, fields({ groups: '993' })).groups).toBe('993')
    // ROCm needs /dev/kfd as well
    expect(chosenFrom(`card:${amd.node}`, host({ cards: [amd] }), fields())).toEqual({
      gpus: OFF,
      devices: '/dev/dri:/dev/dri:rwm\n/dev/kfd:/dev/kfd:rwm',
      groups: '105',
    })
  })

  it('gets only its own device file when the server has another card', () => {
    const second = { ...intel, node: '/dev/dri/renderD129' }
    const h = host({ cards: [intel, second] })
    expect(labels(h)).toEqual(['None', 'Intel GPU (renderD128)', 'Intel GPU (renderD129)'])
    const one = chosenFrom(`card:${second.node}`, h, fields())
    expect(one.devices).toBe('/dev/dri/renderD129:/dev/dri/renderD129:rwm')
    // the other one replaces it
    expect(chosenFrom(`card:${intel.node}`, h, one).devices).toBe(
      '/dev/dri/renderD128:/dev/dri/renderD128:rwm',
    )
    expect(chosenFrom(`card:${intel.node}`, host({ cards: [intel, nvidia] }), fields()).devices).toBe(
      '/dev/dri/renderD128:/dev/dri/renderD128:rwm',
    )
  })

  it('gets its own file too next to a device that is no card, as a virtual machine’s display', () => {
    const h: HostGpus = { ...host(), cards: [{ ...intel, only: false }] }
    expect(chosenFrom(`card:${intel.node}`, h, fields()).devices).toBe(
      '/dev/dri/renderD128:/dev/dri/renderD128:rwm',
    )
    // the whole folder holds more than the card
    expect(gpuChoiceOf(h, fields({ devices: '/dev/dri', groups: '993' }))).toBe('devices')
  })

  it('is recognised when the same was set by hand, by an import or by its file', () => {
    const h = host({ cards: [intel] })
    for (const devices of ['/dev/dri', '/dev/dri/:/dev/dri', ' /dev/dri:/dev/dri:rw ', '/dev/dri/renderD128'])
      expect(gpuChoiceOf(h, fields({ devices, groups: 'dialout\n993' })), devices).toBe(`card:${intel.node}`)
    expect(gpuChoiceOf(h, fields({ devices: '/dev/ttyUSB0\n/dev/driver' }))).toBe('off')
  })

  it('reads "Set under Devices" when the devices there match no single card', () => {
    const two = host({ cards: [intel, { ...intel, node: '/dev/dri/renderD129' }] })
    for (const [h, devices] of [
      [two, '/dev/dri'],
      [two, '/dev/dri/renderD128\n/dev/dri/renderD129'],
      [null, '/dev/dri'],
      [host({ cards: [intel] }), '/dev/dri/renderD130'],
    ] as const) {
      expect(gpuChoiceOf(h, fields({ devices })), devices).toBe('devices')
      expect(labels(h, { devices }).at(-1)).toBe('Set under Devices')
      // choosing it changes nothing
      expect(chosenFrom('devices', h, fields({ devices }))).toEqual(fields({ devices }))
    }
  })

  it('without its group or /dev/kfd is not chosen yet, and choosing it adds only what is missing', () => {
    const value = `card:${amd.node}`
    const h = host({ cards: [amd] })
    const imported = fields({ devices: '/dev/dri/renderD128:/dev/dri/renderD128:rw\n/dev/ttyUSB0' })
    expect(gpuChoiceOf(h, imported)).toBe('devices')
    const chosen = chosenFrom(value, h, imported)
    expect(chosen).toEqual({
      gpus: OFF,
      devices: '/dev/dri/renderD128:/dev/dri/renderD128:rw\n/dev/ttyUSB0\n/dev/kfd:/dev/kfd:rwm',
      groups: '105',
    })
    expect(gpuChoiceOf(h, chosen)).toBe(value)
    // a /dev/kfd that is there already stays once
    expect(chosenFrom(value, h, fields({ devices: '/dev/kfd' })).devices).toBe(
      '/dev/kfd\n/dev/dri:/dev/dri:rwm',
    )
  })

  it('leaves its group to another device of the service, which may need it', () => {
    const h = host({ cards: [{ ...intel, groups: [44] }] })
    const webcam = fields({ devices: '/dev/video0\n/dev/dri', groups: '44' })
    expect(chosenFrom('off', h, webcam)).toEqual(fields({ devices: '/dev/video0', groups: '44' }))
    expect(chosenFrom('off', h, fields({ devices: '/dev/dri', groups: 'dialout\n44' }))).toEqual(
      fields({ groups: 'dialout' }),
    )
  })

  it('and what was typed by hand come back with the choice they were under', () => {
    const h = host({ cards: [amd, nvidia] })
    const value = `card:${amd.node}`
    const typed = fields({ devices: '/dev/dri/card0\n/dev/ttyUSB0', groups: '105' })
    let state = { fields: typed, memory: NO_MEMORY }
    const choose = (v: string) => {
      state = chooseGpus(v, h, state.fields, state.memory)
      return state.fields
    }
    choose('off')
    expect(state.fields).toEqual(fields({ devices: '/dev/ttyUSB0', groups: '105' }))
    // still on offer, though nothing under Devices is a card's now
    expect(gpuChoices(h, state.fields, state.memory).at(-1)?.label).toBe('Set under Devices')
    const card = choose(value)
    choose('all')
    choose('count:1')
    expect(choose(value)).toEqual(card)
    expect(choose('devices')).toEqual(typed)
    // an edit since then is the user's: nothing older replaces it
    choose('off')
    state.fields = fields({ devices: '/dev/video0' })
    expect(gpuChoices(h, state.fields, state.memory).map((c) => c.value)).not.toContain('devices')
    expect(choose(value).devices).toContain('/dev/video0\n/dev/dri/renderD128')
  })

  it('is taken out again by another choice and by None, with nothing else', () => {
    const h = host({ cards: [amd, nvidia] })
    const before = fields({ groups: 'dialout' })
    const chosen = chosenFrom(`card:${amd.node}`, h, before)
    expect(chosen.devices).toContain('/dev/kfd')
    expect(chosenFrom('off', h, chosen)).toEqual(before)
    expect(chosenFrom('all', h, chosen)).toEqual({ ...before, gpus: { type: 'all' } })
    // both kinds at once, the card by hand: a change of Docker's GPUs keeps it, None leaves the service no GPU
    const both = { ...chosen, gpus: { type: 'all' } } satisfies GpuFields
    expect(chosenFrom('count:1', h, both)).toEqual({ ...chosen, gpus: { type: 'count', count: 1 } })
    expect(chosenFrom('off', h, both)).toEqual(before)
  })
})

describe('the setup of NVIDIA’s toolkit', () => {
  it('is shown for a card that only lacks it, once a service asks for a GPU', () => {
    const h = host({ cards: [nvidia] })
    expect(toolkitCommands(h, { type: 'all' })).toEqual([
      'sudo nvidia-ctk runtime configure --runtime=docker',
      'sudo systemctl restart docker',
    ])
    expect(toolkitCommands(h, OFF)).toBeNull()
    expect(toolkitCommands({ ...h, runtimes: ['nvidia', 'runc'] }, { type: 'all' })).toBeNull()
    // the driver comes first, which these commands do not install
    expect(toolkitCommands(host({ cards: [card('nvidia', 'nouveau')] }), { type: 'all' })).toBeNull()
    expect(toolkitCommands(host({ cards: [intel] }), { type: 'all' })).toBeNull()
    expect(toolkitCommands(null, { type: 'all' })).toBeNull()
  })
})

describe('the list to choose from', () => {
  const list = (h: HostGpus | null, chosen: string[] = [], search = '') =>
    gpuItems(h, chosen, search).map((i) => `${i.label}${i.chosen ? ' ✓' : ''}`)

  it('has the numbered GPUs first, then those by UUID, without "all" and other devices', () => {
    expect(list(server)).toEqual(['GPU 2', 'GPU 10', 'nvidia.com/gpu=GPU-a', 'nvidia.com/gpu=GPU-b'])
    expect(gpuItems(server, [], 'GPU 2')).toEqual([
      { id: 'nvidia.com/gpu=2', label: 'GPU 2', detail: 'nvidia.com/gpu=2', chosen: false },
    ])
    expect(gpuLabel('GPU-a', null)).toBe('GPU-a')
    const byCdi = host({ cdiDevices: ['amd.com/gpu=1', 'amd.com/gpu=0', 'amd.com/gpu=all'] })
    expect(list(byCdi)).toEqual(['AMD GPU 0', 'AMD GPU 1'])
    expect(gpuChoices(byCdi, fields()).map((c) => c.value)).toEqual([
      'off',
      'all',
      'count:1',
      'count:2',
      'ids',
    ])
  })

  it('has the server’s NVIDIA cards by model, stored by the UUID that stays theirs', () => {
    const a = { ...nvidia, model: 'NVIDIA GeForce RTX 3090', uuid: 'GPU-aa' }
    const b = { ...nvidia, model: 'NVIDIA RTX A2000', uuid: 'GPU-bb' }
    const cards = [a, intel, b, card('nvidia', 'vfio-pci')]
    expect(gpuItems({ ...plain, cards }, ['GPU-bb'], '')).toEqual([
      { id: 'GPU-aa', label: 'NVIDIA GeForce RTX 3090', detail: 'GPU-aa', chosen: false },
      { id: 'GPU-bb', label: 'NVIDIA RTX A2000', detail: 'GPU-bb', chosen: true },
    ])
    expect(list({ ...plain, cards }, [], 'a2000')).toEqual(['NVIDIA RTX A2000'])
    expect(gpuLabel('nvidia.com/gpu=GPU-bb', { ...plain, cards })).toBe('NVIDIA RTX A2000')
    expect(labels({ ...plain, cards })).toContain('2 NVIDIA GPUs')
    // Docker's names of the same cards are not a second entry, those of parts of one are
    const cdiDevices = [
      'nvidia.com/gpu=0',
      'nvidia.com/gpu=GPU-aa',
      'nvidia.com/gpu=0:1',
      'nvidia.com/gpu=all',
    ]
    expect(list({ ...plain, cards, cdiDevices })).toEqual([
      'NVIDIA GeForce RTX 3090',
      'NVIDIA RTX A2000',
      'nvidia.com/gpu=0:1',
    ])
  })

  it('has them by number when neither their UUIDs nor Docker’s names are known', () => {
    const two = { ...plain, cards: [nvidia, intel, nvidia, card('nvidia', 'vfio-pci')] }
    expect(gpuItems(two, ['1'], '')).toEqual([
      { id: '0', label: 'GPU 0', detail: null, chosen: false },
      { id: '1', label: 'GPU 1', detail: null, chosen: true },
    ])
    expect(list({ ...server, cards: [nvidia] })).toHaveLength(4)
  })

  it('takes a number and the CDI name of the same GPU as one', () => {
    expect(list(server, ['2'])[0]).toBe('GPU 2 ✓')
    expect(toggleGpu(['2', '10'], 'nvidia.com/gpu=2')).toEqual(['10'])
    expect(toggleGpu(['10'], 'nvidia.com/gpu=2')).toEqual(['10', 'nvidia.com/gpu=2'])
    // typing the number finds the one Docker names, rather than offering a second
    expect(gpuItems(server, [], '2').map((i) => i.id)).toEqual(['nvidia.com/gpu=2'])
  })

  it('offers a typed id that is not listed, and says how when there is nothing', () => {
    expect(list(plain, [], '0')).toEqual(['GPU 0'])
    expect(list(plain, [], 'nvidia.com/gpu=1')).toEqual(['GPU 1'])
    expect(list(plain, [], 'first')).toEqual([])
    expect(noGpuText(plain)).toMatch(/^Docker names no GPU on this server\. To add one, type its number/)
    expect(noGpuText(server)).toMatch(/^No GPU matches\./)
    // no answer yet is not "no GPU"
    expect(noGpuText(null)).toMatch(/^This server's GPUs are not known yet\. To add one/)
  })
})
