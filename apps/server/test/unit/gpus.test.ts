import { defaultSpec, type Gpus, type ServiceSpec, serviceSpecObject } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import { parseCards } from '#/docker/gpu-cards.ts'
import { gpuHint } from '#/docker/host.ts'
import { containerCreateOptions, containerFingerprint } from '#/engine/spec-to-container.ts'
import { translateCompose } from '#/import/compose.ts'
import { translateDockerRun } from '#/import/docker-run.ts'

// GPU access on the server: the device requests of the container, its fingerprint, what a failed deploy adds to
// Docker's message, and both imports. No database, no Docker (test/docker/gpus.test.ts has the failing deploy).

const base = defaultSpec({ type: 'image', image: 'ollama/ollama:latest' })
const spec = (gpus: Gpus): ServiceSpec => ({ ...base, advanced: { ...base.advanced, gpus } })
const ids = (...list: string[]): Gpus => ({ type: 'ids', ids: list })

const requestsOf = (gpus: Gpus) =>
  containerCreateOptions({
    instanceId: 'inst',
    projectSlug: 'ai',
    serviceSlug: 'ollama',
    serviceId: 'svc_1234567890',
    deploymentId: 'dep_1234567890',
    seq: 1,
    spec: spec(gpus),
    env: {},
    image: 'sha256:img',
    serverLanIp: '',
  }).HostConfig?.DeviceRequests

describe('the container', () => {
  it('asks Docker for GPUs as docker run --gpus does', () => {
    const gpu = [['gpu']]
    expect(requestsOf({ type: 'off' })).toBeUndefined()
    expect(requestsOf({ type: 'all' })).toEqual([{ Driver: '', Count: -1, Capabilities: gpu }])
    expect(requestsOf({ type: 'count', count: 2 })).toEqual([{ Driver: '', Count: 2, Capabilities: gpu }])
    expect(requestsOf(ids('0', 'GPU-fef8'))).toEqual([
      { Driver: '', Count: 0, DeviceIDs: ['0', 'GPU-fef8'], Capabilities: gpu },
    ])
  })

  it('asks for CDI names in a request of their own, which takes nothing but the names', () => {
    expect(requestsOf(ids('nvidia.com/gpu=0'))).toEqual([{ Driver: 'cdi', DeviceIDs: ['nvidia.com/gpu=0'] }])
    expect(requestsOf(ids('nvidia.com/gpu=1', '0'))).toEqual([
      { Driver: '', Count: 0, DeviceIDs: ['0'], Capabilities: [['gpu']] },
      { Driver: 'cdi', DeviceIDs: ['nvidia.com/gpu=1'] },
    ])
  })

  it('is a new one for another choice, and the same one for a spec stored before the setting', () => {
    const fp = (s: ServiceSpec) => containerFingerprint(s, { A: '1' }, 'sha256:img')
    const all = [
      spec({ type: 'off' }),
      spec({ type: 'all' }),
      spec({ type: 'count', count: 1 }),
      spec(ids('0')),
    ]
    expect(new Set(all.map(fp)).size).toBe(all.length)
    expect(fp(spec(ids('0', '1')))).toBe(fp(spec(ids('1', '0'))))
    const { gpus: _gpus, ...advanced } = base.advanced
    expect(fp(serviceSpecObject.parse({ ...base, advanced }))).toBe(fp(base))
  })
})

describe('the hint on a failed deploy', () => {
  it('says what to fix for the errors Docker gives about GPUs, and nothing for others', () => {
    for (const m of [
      'could not select device driver "" with capabilities: [[gpu]]',
      // Engine 29.3 and newer, without NVIDIA's toolkit
      'failed to discover GPU vendor from CDI: no known GPU vendor found',
    ])
      expect(gpuHint(m), m).toContain('needs the NVIDIA Container Toolkit')
    // CDI itself is off: the toolkit may be there, and a number works without CDI
    expect(gpuHint('could not select device driver "cdi" with capabilities: []')).toMatch(
      /^CDI is off in this server's Docker: name the GPU by its number or UUID/,
    )
    // NVIDIA's own way since Engine 29.2: a number would not help
    expect(
      gpuHint(
        'no CDI device driver registered: could not select device driver "" with capabilities: [[gpu]]',
      ),
    ).toMatch(/^CDI is off in this server's Docker, .*: turn CDI on/)
    // with the words for the card the server has
    const intel = parseCards('card class=0x030000 vendor=0x8086 driver=i915 node=renderD128')
    expect(gpuHint('failed to discover GPU vendor from CDI: no known GPU vendor found', intel)).toBe(
      "This server has an Intel GPU, which a container gets as a device. Choose Intel GPU under GPUs on the Advanced tab instead (see GPUs in docs/server-setup.md), or set GPUs to None on the service's Advanced tab",
    )
    // the toolkit wrote its CDI file, but Docker has not been started since; a GPU that is not found may be NVIDIA's too
    const nvidia = parseCards('card class=0x030000 vendor=0x10de driver=nvidia')
    for (const cards of [null, [], nvidia, [...intel, ...nvidia]])
      expect(gpuHint('AMD CDI spec not found', cards)).toBe(
        "Docker did not find the NVIDIA Container Toolkit when it started: restart Docker, or choose the GPU by its CDI name (nvidia.com/gpu=all) on the service's Advanced tab. If neither helps, install the toolkit again (see GPUs in docs/server-setup.md)",
      )
    // a file left behind by an NVIDIA card that is gone
    expect(gpuHint('AMD CDI spec not found', intel)).toContain('Choose Intel GPU under GPUs')
    expect(gpuHint('CDI device injection failed: unresolvable CDI devices nvidia.com/gpu=3')).toContain(
      'no CDI device of that name',
    )
    expect(gpuHint('driver failed programming external connectivity')).toBeNull()
  })
})

const noEnv = new Map<string, string>()

/** The GPUs of a one-service Compose file with these lines under the service, and the notes as `level: text`. */
function compose(lines: string) {
  const indented = lines
    .trim()
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n')
  const s = translateCompose(`services:\n  ai:\n    image: ollama/ollama\n${indented}\n`, noEnv, false)
    .services[0]
  return { gpus: s?.spec.advanced.gpus, notes: s?.notes.map((n) => `${n.level}: ${n.text}`) }
}
const reservation = (item: string) =>
  compose(`deploy: { resources: { reservations: { devices: [${item}] } } }`)

describe('importing a Compose file', () => {
  it('reads gpus: and device reservations, without a note', () => {
    expect(compose('gpus: all')).toEqual({ gpus: { type: 'all' }, notes: [] })
    expect(compose('gpus: [{ driver: nvidia, count: 2 }]')).toEqual({
      gpus: { type: 'count', count: 2 },
      notes: [],
    })
    expect(reservation('{ driver: nvidia, count: 1, capabilities: [gpu] }')).toEqual({
      gpus: { type: 'count', count: 1 },
      notes: [],
    })
    expect(reservation('{ count: all, capabilities: [gpu, compute, utility] }')).toEqual({
      gpus: { type: 'all' },
      notes: [],
    })
    // Compose gives every GPU when neither a count nor ids are named; `docker compose config` writes all as -1
    expect(reservation('{ capabilities: [gpu] }').gpus).toEqual({ type: 'all' })
    expect(reservation('{ count: -1, capabilities: [gpu] }').gpus).toEqual({ type: 'all' })
    expect(reservation('{ device_ids: ["0", "3"], capabilities: [gpu] }').gpus).toEqual(ids('0', '3'))
    expect(compose('restart: always')).toEqual({ gpus: { type: 'off' }, notes: [] })
  })

  it('reads CDI names under devices:, next to device files', () => {
    expect(compose('devices: ["nvidia.com/gpu=0", "/dev/ttyUSB0"]')).toEqual({
      gpus: ids('nvidia.com/gpu=0'),
      notes: [],
    })
    expect(reservation('{ driver: cdi, device_ids: [nvidia.com/gpu=1], capabilities: [gpu] }').gpus).toEqual(
      ids('nvidia.com/gpu=1'),
    )
  })

  it('says what it leaves out', () => {
    expect(reservation('{ count: 2, device_ids: ["0"], capabilities: [gpu] }')).toEqual({
      gpus: ids('0'),
      notes: ['skip: A count of 2 GPUs next to their ids is left out'],
    })
    expect(reservation('{ count: 1, capabilities: [gpu, compute, video] }')).toEqual({
      gpus: { type: 'count', count: 1 },
      notes: [
        'warn: GPU capabilities video are left out: set the variable NVIDIA_DRIVER_CAPABILITIES to compute,video instead',
      ],
    })
    expect(reservation('{ capabilities: [tpu] }')).toEqual({
      gpus: { type: 'off' },
      notes: ['skip: A device reservation is left out: only GPUs are imported'],
    })
    expect(reservation('{ driver: acme, count: 1, capabilities: [gpu] }')).toEqual({
      gpus: { type: 'off' },
      notes: ['skip: Devices of the acme driver are left out'],
    })
    expect(reservation('{ device_ids: [first], capabilities: [gpu] }')).toEqual({
      gpus: { type: 'off' },
      notes: ['skip: GPU first could not be read'],
    })
    expect(compose('gpus: all\ndevices: ["nvidia.com/gpu=0"]')).toEqual({
      gpus: { type: 'all' },
      notes: ['skip: GPUs nvidia.com/gpu=0 are left out: it gets all GPUs'],
    })
  })

  it('reads the NVIDIA runtime, the way to ask before gpus:, with the GPUs its variable names', () => {
    const note = 'info: The nvidia runtime is imported as the GPUs setting'
    expect(compose('runtime: nvidia')).toEqual({ gpus: { type: 'all' }, notes: [note] })
    const visible = (v: string) =>
      compose(`runtime: nvidia\nenvironment: { NVIDIA_VISIBLE_DEVICES: "${v}" }`).gpus
    expect(visible('all')).toEqual({ type: 'all' })
    expect(visible('0,GPU-fef8')).toEqual(ids('0', 'GPU-fef8'))
    for (const none of ['none', 'void', '', ' ']) expect(visible(none), none).toEqual({ type: 'off' })
    // what the file asks for by name wins
    expect(compose('runtime: nvidia\ngpus: [{ count: 1 }]')).toEqual({
      gpus: { type: 'count', count: 1 },
      notes: [],
    })
    // a value from the .env becomes a reference in the variable, and is read as what it stands for
    const from = (value: string) => {
      const file = `services:\n  ai:\n    image: ollama/ollama\n    runtime: nvidia\n    environment:\n      NVIDIA_VISIBLE_DEVICES: "${value}"\n`
      const s = translateCompose(file, new Map([['GPU', '1']]), false).services[0]
      expect(s?.spec.variables.NVIDIA_VISIBLE_DEVICES?.value).toContain('${{shared.')
      return s?.spec.advanced.gpus
    }
    expect(from('${GPU}')).toEqual(ids('1'))
    expect(from('${OTHER:-0,2}')).toEqual(ids('0', '2'))
    expect(from('${OTHER:-none}')).toEqual({ type: 'off' })
    // one that cannot be read is not passed over in silence
    expect(compose('runtime: nvidia\nenvironment: { NVIDIA_VISIBLE_DEVICES: "first" }')).toEqual({
      gpus: { type: 'all' },
      notes: ['warn: NVIDIA_VISIBLE_DEVICES could not be read: it gets all GPUs'],
    })
    expect(compose('runtime: runsc')).toEqual({ gpus: { type: 'off' }, notes: ['skip: runtime is left out'] })
  })

  it('says so when it cannot keep every GPU named, however the file names them', () => {
    const named = (count: number) => Array.from({ length: count }, (_, i) => String(i))
    const kept = 'skip: Only the first 32 GPUs are kept'
    const runtime = 'info: The nvidia runtime is imported as the GPUs setting'
    const old = (count: number) =>
      compose(`runtime: nvidia\nenvironment: { NVIDIA_VISIBLE_DEVICES: "${named(count).join(',')}" }`)
    expect(old(32)).toEqual({ gpus: ids(...named(32)), notes: [runtime] })
    expect(old(33)).toEqual({ gpus: ids(...named(32)), notes: [runtime, kept] })
    // one named twice is one GPU
    expect(
      compose(`runtime: nvidia\nenvironment: { NVIDIA_VISIBLE_DEVICES: "0,${named(32).join(',')}" }`).notes,
    ).toEqual([runtime])
    const list = named(33).map((id) => `"${id}"`)
    expect(reservation(`{ device_ids: [${list.join(', ')}], capabilities: [gpu] }`)).toEqual({
      gpus: ids(...named(32)),
      notes: [kept],
    })
  })
})

describe('importing docker run', () => {
  const run = (flags: string) => {
    const s = translateDockerRun(`docker run ${flags} ollama/ollama`, noEnv, false).services[0]
    return { gpus: s?.spec.advanced.gpus, notes: s?.notes.map((n) => `${n.level}: ${n.text}`) }
  }

  it('reads --gpus in every form Docker takes', () => {
    expect(run('--gpus all')).toEqual({ gpus: { type: 'all' }, notes: [] })
    expect(run('--gpus=2')).toEqual({ gpus: { type: 'count', count: 2 }, notes: [] })
    expect(run('--gpus count=2').gpus).toEqual({ type: 'count', count: 2 })
    expect(run('--gpus device=0').gpus).toEqual(ids('0'))
    expect(run(`--gpus '"device=0,2"'`).gpus).toEqual(ids('0', '2'))
    expect(run('--gpus device=0,2').gpus).toEqual(ids('0', '2'))
    // without a count or ids, one GPU
    expect(run('--gpus driver=nvidia').gpus).toEqual({ type: 'count', count: 1 })
    expect(run(`--gpus 'all,capabilities=utility'`)).toEqual({ gpus: { type: 'all' }, notes: [] })
    expect(run(`--gpus 'all,"capabilities=compute,video"'`)).toEqual({
      gpus: { type: 'all' },
      notes: [
        'warn: GPU capabilities video are left out: set the variable NVIDIA_DRIVER_CAPABILITIES to compute,video instead',
      ],
    })
  })

  it('reads CDI names of --device, and --runtime nvidia', () => {
    expect(run('--device nvidia.com/gpu=all --device /dev/ttyUSB0')).toEqual({
      gpus: ids('nvidia.com/gpu=all'),
      notes: [],
    })
    expect(run('--runtime=nvidia -e NVIDIA_VISIBLE_DEVICES=1').gpus).toEqual(ids('1'))
    const many = Array.from({ length: 33 }, (_, i) => i).join(',')
    expect(run(`--runtime=nvidia -e NVIDIA_VISIBLE_DEVICES=${many}`).notes).toContain(
      'skip: Only the first 32 GPUs are kept',
    )
    expect(run('--runtime runsc').notes).toEqual(['skip: --runtime is left out'])
  })
})
