import { describe, expect, it } from 'vitest'
import {
  ALL_CAPABILITIES,
  advancedSchema,
  CAP_NAME_RE,
  CAPABILITIES,
  capabilityWarnings,
  capInfo,
  DEFAULT_CAPABILITIES,
  defaultSpec,
  diffSpecs,
  effectiveCapabilities,
  isCapName,
  normalizeCap,
  type ServiceSpec,
  sameSpec,
  specWarnings,
} from '../src/index.ts'

// The catalog of Linux capabilities behind the Advanced section's pickers, what Docker makes of the two lists, and
// the warnings about them (packages/shared/src/capabilities.ts, specWarnings).

/** Docker's default set (moby oci/caps/defaults.go, Docker Engine 29). */
const DOCKER_DEFAULTS = [
  'AUDIT_WRITE',
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'FSETID',
  'KILL',
  'MKNOD',
  'NET_BIND_SERVICE',
  'NET_RAW',
  'SETFCAP',
  'SETGID',
  'SETPCAP',
  'SETUID',
  'SYS_CHROOT',
]

const settings = (over: { privileged?: boolean; capAdd?: string[]; capDrop?: string[] } = {}) => ({
  privileged: false,
  capAdd: [],
  capDrop: [],
  ...over,
})

const spec = (over: Partial<ServiceSpec['advanced']>): ServiceSpec => {
  const base = defaultSpec({ type: 'image', image: 'nginx:alpine' })
  return { ...base, advanced: { ...base.advanced, ...over } }
}

describe('the catalog', () => {
  it('has every capability Docker accepts once, by a name the spec takes, each with a plain line', () => {
    const names = CAPABILITIES.map((c) => c.name)
    expect(new Set(names).size).toBe(names.length)
    // capabilities(7) up to CHECKPOINT_RESTORE, the 41 Docker knows
    expect(names).toHaveLength(41)
    for (const c of CAPABILITIES) {
      expect(c.name).toMatch(CAP_NAME_RE)
      expect(c.name.startsWith('CAP_')).toBe(false)
      expect(c.summary.length).toBeGreaterThan(5)
      expect(c.summary.length).toBeLessThan(100)
      expect(c.summary).not.toMatch(/\.$/)
    }
    expect(names).toEqual(
      expect.arrayContaining(['NET_ADMIN', 'SYS_ADMIN', 'BPF', 'PERFMON', 'CHECKPOINT_RESTORE']),
    )
    expect(advancedSchema.parse({ capAdd: names, capDrop: [ALL_CAPABILITIES] }).capAdd).toEqual(names)
  })

  it("marks Docker's default set, and only that, as granted by default", () => {
    expect([...DEFAULT_CAPABILITIES].sort()).toEqual(DOCKER_DEFAULTS)
    expect(capInfo('NET_BIND_SERVICE')).toMatchObject({
      default: true,
      summary: 'Listen on ports below 1024',
    })
  })

  it('says why the dangerous ones are, and of no default one', () => {
    for (const name of [
      'SYS_ADMIN',
      'NET_ADMIN',
      'SYS_PTRACE',
      'SYS_MODULE',
      'DAC_READ_SEARCH',
      'SYS_RAWIO',
      'BPF',
      'PERFMON',
      'SYS_TIME',
      'SYSLOG',
      'AUDIT_READ',
      'ALL',
    ])
      expect(capInfo(name)?.risk, name).toBeTruthy()
    for (const c of CAPABILITIES.filter((x) => x.default)) expect(c.risk, c.name).toBeUndefined()
    expect(capInfo('IPC_LOCK')?.risk).toBeUndefined()
    // what the kernel and Docker's seccomp profile refuse in a container is no risk there
    expect(capInfo('AUDIT_CONTROL')?.risk).toBeUndefined()
    expect(capInfo('SYS_BOOT')?.risk).toBeUndefined()
  })

  it('says each risk as one clause that reads after "Adds X: " and on its own after the line', () => {
    for (const info of [...CAPABILITIES, capInfo('ALL')]) {
      if (!info?.risk) continue
      expect(info.risk, info.name).not.toContain(':')
      expect(info.risk, info.name).not.toMatch(/\.$/)
      // in lower case after "Adds X: ", but for a word that is always in upper case (BPF)
      expect(info.risk, info.name).toMatch(/^([a-z]|[A-Z]{2,}\b)/)
      // nothing that points back to the line it follows in the pickers, which the warnings leave out
      expect(info.risk, info.name).not.toMatch(/^(these|this|those)\b/)
      expect(info.risk, info.name).not.toMatch(/\b(these|those) are\b/)
    }
  })
})

describe('names', () => {
  it('normalize to upper case without CAP_, as Docker takes them', () => {
    expect(normalizeCap('net_admin')).toBe('NET_ADMIN')
    expect(normalizeCap(' CAP_SYS_TIME ')).toBe('SYS_TIME')
    expect(normalizeCap('cap_chown')).toBe('CHOWN')
    expect(normalizeCap('all')).toBe('ALL')
  })

  it('are known under any spelling, ALL too, and unknown ones are null', () => {
    expect(capInfo('CAP_NET_ADMIN')?.name).toBe('NET_ADMIN')
    expect(capInfo('net_admin')?.name).toBe('NET_ADMIN')
    expect(capInfo('ALL')?.name).toBe(ALL_CAPABILITIES)
    expect(capInfo('FUTURE_CAP')).toBeNull()
  })

  it('may be any well-formed one: typed or stored, the spec keeps it as written', () => {
    expect(isCapName('future_cap')).toBe(true)
    expect(isCapName('CAP_NET_ADMIN')).toBe(true)
    expect(isCapName('net admin')).toBe(false)
    expect(isCapName('NET-ADMIN')).toBe(false)
    expect(isCapName('X')).toBe(false)
    const parsed = advancedSchema.parse({ capAdd: ['CAP_NET_ADMIN', 'FUTURE_CAP'], capDrop: ['ALL'] })
    expect(parsed.capAdd).toEqual(['CAP_NET_ADMIN', 'FUTURE_CAP'])
    expect(advancedSchema.safeParse({ capAdd: ['net_admin'] }).success).toBe(false)
  })

  it('refuse CAP_ALL, which Docker does not know: every capability is the bare ALL only', () => {
    expect(CAP_NAME_RE.test('CAP_ALL')).toBe(false)
    expect(CAP_NAME_RE.test('ALL')).toBe(true)
    // only that name: one that starts with it is just another name
    expect(CAP_NAME_RE.test('CAP_ALLOW_FUTURE')).toBe(true)
    for (const list of ['capAdd', 'capDrop'] as const) {
      const r = advancedSchema.safeParse({ [list]: ['NET_ADMIN', 'CAP_ALL'] })
      expect(r.error?.issues.map((i) => [i.path.join('.'), i.message])).toEqual([
        [`${list}.1`, 'Write ALL for every capability: Docker does not know CAP_ALL'],
      ])
    }
    expect(advancedSchema.parse({ capAdd: ['ALL'], capDrop: ['ALL'] }).capAdd).toEqual(['ALL'])
  })
})

describe('what Docker makes of the lists', () => {
  const sorted = (s: Set<string>) => [...s].sort()

  it("is Docker's defaults with neither list", () => {
    expect(sorted(effectiveCapabilities(settings()))).toEqual(DOCKER_DEFAULTS)
  })

  it('takes the dropped ones off the defaults first, then puts the added ones on, so one in both stays', () => {
    const caps = effectiveCapabilities(
      settings({ capAdd: ['NET_ADMIN', 'CAP_NET_RAW'], capDrop: ['net_raw', 'MKNOD'] }),
    )
    expect(caps.has('NET_ADMIN')).toBe(true)
    expect(caps.has('NET_RAW')).toBe(true)
    expect(caps.has('MKNOD')).toBe(false)
    expect(caps.has('CHOWN')).toBe(true)
  })

  it('is only the added ones after Drop ALL, and all but the dropped ones after Add ALL', () => {
    expect(
      sorted(effectiveCapabilities(settings({ capAdd: ['CHOWN', 'SETUID'], capDrop: ['ALL'] }))),
    ).toEqual(['CHOWN', 'SETUID'])
    const all = effectiveCapabilities(settings({ capAdd: ['ALL'], capDrop: ['SYS_ADMIN'] }))
    expect(all.size).toBe(40)
    expect(all.has('SYS_ADMIN')).toBe(false)
    // Add ALL comes first: both ALLs are every capability
    expect(effectiveCapabilities(settings({ capAdd: ['ALL'], capDrop: ['ALL'] })).size).toBe(41)
  })

  it('is every capability in privileged mode, whatever the lists say', () => {
    expect(effectiveCapabilities(settings({ privileged: true, capDrop: ['ALL'] })).size).toBe(41)
  })
})

describe('the warnings', () => {
  it('say why a risky capability added is, once, and nothing of a harmless one or of a dropped one', () => {
    expect(
      capabilityWarnings(settings({ capAdd: ['NET_ADMIN', 'CAP_NET_ADMIN', 'IPC_LOCK', 'CHOWN'] })),
    ).toEqual([
      {
        list: 'add',
        message: "Adds NET_ADMIN: in host network mode it can change the server's own network and firewall",
      },
    ])
    expect(capabilityWarnings(settings({ capDrop: ['SYS_ADMIN', 'NET_RAW'] }))).toEqual([])
    expect(capabilityWarnings(settings({ capAdd: ['ALL'] }))[0]?.message).toBe(
      'Adds ALL: nearly as much power over the server as privileged mode',
    )
  })

  it('name a capability the catalog lacks in either list, as it is written', () => {
    expect(capabilityWarnings(settings({ capAdd: ['FUTURE_CAP'], capDrop: ['CAP_OTHER_CAP'] }))).toEqual([
      {
        list: 'add',
        message:
          'FUTURE_CAP is not a capability Space station knows: check the name, as Docker refuses one it does not know',
      },
      {
        list: 'drop',
        message:
          'CAP_OTHER_CAP is not a capability Space station knows: check the name, as Docker refuses one it does not know',
      },
    ])
  })

  it('say an unknown name in both lists once, and nothing of what Docker would make of it, as it refuses it', () => {
    const message =
      'FOO_BAR is not a capability Space station knows: check the name, as Docker refuses one it does not know'
    expect(capabilityWarnings(settings({ capAdd: ['FOO_BAR'], capDrop: ['FOO_BAR'] }))).toEqual([
      { list: 'add', message },
    ])
    expect(capabilityWarnings(settings({ capAdd: ['FOO_BAR'], capDrop: ['cap_foo_bar'] }))).toEqual([
      { list: 'add', message },
    ])
    // as risky-settings warnings, whose lines the pages key by their message: each once
    const messages = specWarnings(spec({ capAdd: ['FOO_BAR', 'CAP_FOO_BAR'], capDrop: ['FOO_BAR'] })).map(
      (w) => w.message,
    )
    expect(messages).toEqual([message])
  })

  it("say what Docker does with one both added and dropped, but not with Drop ALL's usual add-backs", () => {
    const both = (capAdd: string[], capDrop: string[]) =>
      capabilityWarnings(settings({ capAdd, capDrop }))
        .filter((w) => w.list === 'both')
        .map((w) => w.message)
    expect(both(['NET_RAW'], ['CAP_NET_RAW'])).toEqual([
      'NET_RAW is both added and dropped: Docker drops first and then adds, so the container has it',
    ])
    expect(both(['ALL', 'NET_RAW'], ['NET_RAW'])).toEqual([
      'NET_RAW is both added and dropped: with ALL added, Docker leaves out the dropped ones, so the container does not have it',
    ])
    expect(both(['ALL'], ['ALL'])).toEqual([
      'ALL is both added and dropped: Docker gives the container every capability',
    ])
    expect(both(['CHOWN', 'SETUID'], ['ALL'])).toEqual([])
    expect(both(['ALL'], ['SYS_ADMIN'])).toEqual([])
  })

  it('say that privileged mode makes both lists pointless', () => {
    expect(capabilityWarnings(settings({ privileged: true, capDrop: ['ALL'] }))).toEqual([
      {
        list: 'both',
        message:
          'Privileged mode gives the container every capability: the added and dropped ones make no difference',
      },
    ])
    expect(capabilityWarnings(settings({ privileged: true }))).toEqual([])
  })

  it('are risky-settings warnings of the spec, on the list they are about', () => {
    const warnings = (over: Partial<ServiceSpec['advanced']>) =>
      specWarnings(spec(over)).map((w) => [w.level, w.path, w.message.split(':')[0]])
    expect(warnings({ capAdd: ['SYS_ADMIN', 'SYS_NICE'], capDrop: ['SYS_ADMIN', 'FUTURE_CAP'] })).toEqual([
      ['warning', 'advanced.capAdd', 'Adds SYS_ADMIN'],
      ['warning', 'advanced.capDrop', 'FUTURE_CAP is not a capability Space station knows'],
      ['warning', 'advanced.capDrop', 'SYS_ADMIN is both added and dropped'],
    ])
    // a default added back after Drop ALL is the usual hardening, not a risk
    expect(warnings({ capAdd: ['NET_BIND_SERVICE'], capDrop: ['ALL'] })).toEqual([])
  })

  it('leave the review of a change of capabilities as it was', () => {
    const changes = diffSpecs(spec({}), spec({ capAdd: ['NET_ADMIN'], capDrop: ['ALL'] }))
    expect(changes.map((c) => [c.label, c.before, c.after, c.impact])).toEqual([
      ['Added capabilities', '–', 'NET_ADMIN', 'restart'],
      ['Dropped capabilities', '–', 'ALL', 'restart'],
    ])
  })
})

describe('a change of capabilities', () => {
  it('is none when the lists are only reordered, as Docker takes them as sets', () => {
    const before = spec({ capAdd: ['NET_ADMIN', 'SYS_TIME'], capDrop: ['MKNOD', 'NET_RAW'] })
    const after = spec({ capAdd: ['SYS_TIME', 'NET_ADMIN'], capDrop: ['NET_RAW', 'MKNOD'] })
    expect(sameSpec(before, after)).toBe(true)
    expect(diffSpecs(before, after)).toEqual([])
  })

  it('is one when a name is added, taken out or written another way, shown as stored', () => {
    const before = spec({ capAdd: ['NET_ADMIN', 'SYS_TIME'] })
    expect(sameSpec(before, spec({ capAdd: ['SYS_TIME'] }))).toBe(false)
    expect(sameSpec(before, spec({ capAdd: ['SYS_TIME', 'CAP_NET_ADMIN'] }))).toBe(false)
    expect(
      diffSpecs(before, spec({ capAdd: ['SYS_TIME', 'SYS_NICE', 'NET_ADMIN'] })).map((c) => [
        c.before,
        c.after,
      ]),
    ).toEqual([['NET_ADMIN, SYS_TIME', 'SYS_TIME, SYS_NICE, NET_ADMIN']])
  })
})
