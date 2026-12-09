import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultSpec, type ServiceSpec, specSectionSchema, specWarnings } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import {
  CHANGE_TAB,
  EDIT_TABS,
  SERVICE_TAB_LABELS,
  SERVICE_TABS,
  serviceTabParam,
  sheetTab,
  stagedTabs,
  warningTab,
} from '../../../web/src/lib/service-tabs.ts'

// The service sheet's tabs (apps/web/src/lib/service-tabs.ts): their order, the ?tab= parameter with the links made
// before the tabs were renamed, and which tab holds each staged section and each risky-settings warning. Pure code;
// the section names and warning paths are read from the code that makes them, so a new one fails here until it has a
// tab.

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
const source = (path: string) => readFileSync(join(root, path), 'utf8')

/** Every `key: 'value'` string literal in a piece of source. */
const literals = (code: string, key: string) =>
  [...code.matchAll(new RegExp(`\\b${key}: '([^']+)'`, 'g'))].map((m) => m[1] as string)

/** The body of a top-level function of a source file, up to the next line that closes one. */
function functionBody(code: string, signature: string): string {
  const start = code.indexOf(signature)
  if (start < 0) throw new Error(`${signature} not found`)
  const end = code.indexOf('\n}\n', start)
  return code.slice(start, end)
}

describe('the tabs', () => {
  it('come in the order the owner asked for, General first, each with a label of its own', () => {
    expect(SERVICE_TABS).toEqual([
      'general',
      'networking',
      'environment',
      'volumes',
      'deployments',
      'metrics',
      'logs',
      'advanced',
    ])
    const labels = SERVICE_TABS.map((t) => SERVICE_TAB_LABELS[t])
    expect(labels).toEqual([
      'General',
      'Networking',
      'Environment',
      'Volumes',
      'Deployments',
      'Metrics',
      'Logs',
      'Advanced',
    ])
    expect([...EDIT_TABS].sort()).toEqual(['advanced', 'environment', 'general', 'networking', 'volumes'])
  })
})

describe('serviceTabParam', () => {
  it('takes every tab as it is', () => {
    for (const t of SERVICE_TABS) expect(serviceTabParam(t)).toBe(t)
  })

  it('sends links made before the rename to the tab that took over what they showed', () => {
    expect(serviceTabParam('variables')).toBe('environment')
    expect(serviceTabParam('settings')).toBe('general')
  })

  it('drops anything else, so the sheet opens on its default', () => {
    for (const junk of [
      undefined,
      null,
      1,
      true,
      '',
      'log',
      'Settings',
      'GENERAL',
      ' general',
      '__proto__',
      'constructor',
      'toString',
      'hasOwnProperty',
      ['general'],
      { tab: 'general' },
    ])
      expect(serviceTabParam(junk)).toBeUndefined()
  })
})

describe('sheetTab', () => {
  it('opens General when the link names no tab', () => {
    expect(sheetTab({})).toBe('general')
  })

  it('opens Deployments for a link to a deployment without a tab, made when Deployments was the default', () => {
    expect(sheetTab({ deployment: 'd1' })).toBe('deployments')
  })

  it('keeps the tab a link names, with a deployment or without', () => {
    for (const t of SERVICE_TABS) {
      expect(sheetTab({ tab: t })).toBe(t)
      expect(sheetTab({ tab: t, deployment: 'd1' })).toBe(t)
    }
  })
})

describe('CHANGE_TAB', () => {
  // SpecChange['section'] in packages/shared/src/diff.ts: every section a staged change can name
  const diff = source('packages/shared/src/diff.ts')
  const union = diff.match(/export interface SpecChange \{\s*section:([\s\S]*?)\n {2}label:/)?.[1] ?? ''
  const changeSections = [...union.matchAll(/'([a-z]+)'/g)].map((m) => m[1] as string)

  it('has a tab for exactly the sections a staged change can name', () => {
    expect(changeSections.length).toBeGreaterThan(5)
    expect(Object.keys(CHANGE_TAB).sort()).toEqual([...new Set(changeSections)].sort())
    // and every section diffSpecs and describeNewService actually emit is one of them
    for (const s of literals(diff, 'section')) expect(changeSections).toContain(s)
  })

  it('covers every section the sheet stages, as the server accepts them', () => {
    const accepted = specSectionSchema.options.map((o) => o.shape.section.value)
    const settings = source('apps/web/src/features/service-settings.tsx')
    const staged = [
      ...literals(settings, 'section'),
      ...[...settings.matchAll(/isStaged\(\w+, '(\w+)'\)/g)].map((m) => m[1]),
    ]
    expect(staged.length).toBeGreaterThan(5)
    for (const s of [...accepted, ...staged]) expect(Object.keys(CHANGE_TAB)).toContain(s)
  })

  it('puts each section on the tab the owner asked for', () => {
    expect(CHANGE_TAB).toEqual({
      service: 'general',
      source: 'general',
      variables: 'environment',
      ports: 'networking',
      networking: 'networking',
      mounts: 'volumes',
      deploy: 'advanced',
      resources: 'advanced',
      advanced: 'advanced',
    })
    for (const t of Object.values(CHANGE_TAB)) expect(EDIT_TABS.has(t)).toBe(true)
  })
})

describe('warningTab', () => {
  /** Every path specWarnings can emit, with its tab. A new one fails the tests below until it is listed here. */
  const expected: Record<string, string> = {
    'advanced.privileged': 'advanced',
    'advanced.capAdd': 'advanced',
    'advanced.devices': 'advanced',
    'networking.mode': 'networking',
    mounts: 'volumes',
    ports: 'networking',
    'resources.ulimits': 'advanced',
  }

  it('knows every path specWarnings emits, by its source', () => {
    const body = functionBody(source('packages/shared/src/validators.ts'), 'export function specWarnings(')
    const paths = [...new Set(literals(body, 'path'))]
    expect(paths.sort()).toEqual(Object.keys(expected).sort())
    for (const p of paths) {
      expect(warningTab(p)).toBe(expected[p])
      // through a section the tabs know, not the fallback
      expect(Object.keys(CHANGE_TAB)).toContain(p.split('.')[0])
    }
  })

  it('puts every warning of a spec that sets them all off on its tab', () => {
    const base = defaultSpec({ type: 'image', image: 'nginx:alpine' })
    const spec: ServiceSpec = {
      ...base,
      advanced: {
        ...base.advanced,
        privileged: true,
        capAdd: ['NET_ADMIN'],
        devices: [{ hostPath: '/dev/dri', containerPath: '/dev/dri', permissions: 'rwm' }],
      },
      networking: { mode: 'host', shared: [] },
      mounts: [
        { type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock', readOnly: false },
      ],
      ports: [
        {
          containerPort: 22,
          protocol: 'tcp',
          name: '',
          proxy: [{ domainId: 'd1', subdomain: 'ssh' }],
          host: { hostPort: 2222, hostIp: '0.0.0.0' },
        },
      ],
      resources: { ...base.resources, ulimits: [{ name: 'nofile', soft: 100, hard: 100 }] },
    }
    const warnings = specWarnings(spec, { serverLanIp: '' })
    expect(new Set(warnings.map((w) => w.path))).toEqual(new Set(Object.keys(expected)))
    for (const w of warnings) expect(warningTab(w.path)).toBe(expected[w.path])
  })

  it('shows a path it does not know on General, where the sheet opens', () => {
    for (const p of ['', 'healthcheck', 'nothing.here', '__proto__', 'toString.x'])
      expect(warningTab(p)).toBe('general')
    // a deeper path of a known section stays with its section
    expect(warningTab('deploy.healthcheck.port')).toBe('advanced')
  })
})

describe('stagedTabs', () => {
  it('marks the tabs whose sections have staged changes', () => {
    const tabs = stagedTabs({
      isNew: false,
      pendingDelete: 0,
      changes: [
        { section: 'variables' },
        { section: 'ports' },
        { section: 'networking' },
        { section: 'deploy' },
      ],
    })
    expect([...tabs].sort()).toEqual(['advanced', 'environment', 'networking'])
  })

  it('singles out no tab of a new service, which is staged as a whole', () => {
    expect(stagedTabs({ isNew: true, pendingDelete: 0, changes: [{ section: 'service' }] }).size).toBe(0)
  })

  it('marks General for a staged deletion, where the Danger zone takes it back', () => {
    expect([...stagedTabs({ isNew: false, pendingDelete: 1, changes: [] })]).toEqual(['general'])
  })

  it('marks nothing without staged changes', () => {
    expect(stagedTabs({ isNew: false, pendingDelete: 0, changes: [] }).size).toBe(0)
  })
})
