import { describe, expect, it } from 'vitest'
import { type ServiceMenuInput, serviceMenu } from '../../../web/src/lib/service-actions.ts'
import {
  autoWhen,
  hourLabel,
  lastCheckText,
  newerText,
  type UpdateInfo,
  updateArrows,
  updateState,
} from '../../../web/src/lib/updates.ts'

// What the web app says about image updates (apps/web/src/lib/updates.ts): the arrows of the card and the sheet, the
// Updates part of the Source section and Settings, and the card menu's Update item (lib/service-actions.ts).

const none: UpdateInfo = {
  kind: 'image',
  pinned: false,
  auto: false,
  checkedAt: 1,
  available: false,
  version: null,
  message: null,
  running: null,
  newer: [],
  error: null,
}

describe('the arrows of the card and the sheet', () => {
  it('has one colour for an update within the tag and another for a version beyond it, both when both hold', () => {
    expect(updateArrows({ ...none, available: true, version: '1.2.10' })).toEqual([
      { tone: 'available', text: 'Update available: 1.2.10' },
    ])
    expect(updateArrows({ ...none, available: true, version: '1.2.10', auto: true })[0]?.text).toBe(
      'Update available: 1.2.10. It installs automatically.',
    )
    expect(updateArrows({ ...none, newer: ['2.1'] })).toEqual([
      { tone: 'newer', text: '2.1 is out: change the tag to move to it' },
    ])
    expect(updateArrows({ ...none, available: true, version: '1.2.10', newer: ['2.1', '1.3'] })).toEqual([
      { tone: 'available', text: 'Update available: 1.2.10' },
      { tone: 'newer', text: '2.1 and 1.3 are out: change the tag to move to one' },
    ])
    expect(updateArrows({ ...none, kind: 'github', available: true, version: 'abc1234' })[0]?.text).toBe(
      'Update available: commit abc1234',
    )
  })

  it('are not there when nothing is newer, the source is pinned, or the service was never applied', () => {
    expect(updateArrows(none)).toEqual([])
    expect(updateArrows({ ...none, pinned: true, newer: ['2'] })).toEqual([])
    expect(updateArrows(null)).toEqual([])
  })
})

describe('the Updates part of Source', () => {
  it('says what Update installs, or what holds without one, and what runs now', () => {
    expect(updateState({ ...none, available: true, version: '1.2.10', running: '1.2.9' }, '1.2')).toEqual({
      update: 'Update available: 1.2.10',
      state: null,
      running: 'Runs 1.2.9',
    })
    expect(updateState({ ...none, available: true }, '1.2').update).toBe('A newer 1.2 image is available')
    expect(
      updateState(
        {
          ...none,
          kind: 'github',
          available: true,
          version: 'bbb2222',
          message: 'Fix it',
          running: 'aaa1111',
        },
        'main',
      ),
    ).toEqual({
      update: 'Update available: commit bbb2222 "Fix it"',
      state: null,
      running: 'Runs commit aaa1111',
    })
    expect(updateState({ ...none, running: '1.2.9' }, '1.2')).toEqual({
      update: null,
      state: 'Up to date',
      running: 'Runs 1.2.9',
    })
    expect(updateState({ ...none, checkedAt: null }, '1.2').state).toBe('Not checked yet')
    expect(updateState({ ...none, pinned: true }, '1.2').state).toBe('Pinned to a digest: it never changes')
  })

  it('names the versions beyond the tag in one sentence', () => {
    expect(newerText({ newer: ['2.1'], pinned: false })).toBe('2.1 is out: change the tag to move to it')
    expect(newerText({ newer: ['3.0', '2.1', '1.3'], pinned: false })).toBe(
      '3.0, 2.1 and 1.3 are out: change the tag to move to one',
    )
    expect(newerText({ newer: [], pinned: false })).toBeNull()
    expect(newerText({ newer: ['2.1'], pinned: true })).toBeNull()
  })

  it('says when automatic updates run, and what the last pass found', () => {
    expect(hourLabel(4)).toBe('04:00')
    expect(autoWhen(23, 'Europe/Amsterdam')).toBe('Daily at 23:00 (Europe/Amsterdam)')
    expect(lastCheckText({ checked: 3, available: 1, failed: 0 })).toBe('3 services, 1 update available')
    expect(lastCheckText({ checked: 1, available: 0, failed: 2 })).toBe('1 service, 2 checks failed')
  })
})

describe('the card menu', () => {
  const service: ServiceMenuInput = {
    status: 'online',
    desiredState: 'running',
    hasActiveDeployment: true,
    isNew: false,
    pendingDelete: 0,
    sourceType: 'image',
    staged: false,
    urls: [],
  }
  const controls = (s: ServiceMenuInput) => serviceMenu(s)[1] ?? []

  it('offers Update only while one is available, under the redeploy rule', () => {
    expect(controls(service).map((i) => i.action)).toEqual(['stop', 'restart', 'redeploy'])
    const update = { available: true, kind: 'image' as const, version: '1.2.10' }
    expect(controls({ ...service, update }).at(-1)).toEqual({
      action: 'update',
      label: 'Update to 1.2.10',
      unavailable: null,
    })
    expect(controls({ ...service, update: { ...update, version: null } }).at(-1)?.label).toBe(
      'Update to the newer image',
    )
    expect(controls({ ...service, update, status: 'deploying' }).at(-1)?.unavailable).toBe(
      'A deployment is under way',
    )
    expect(controls({ ...service, update, desiredState: 'stopped', status: 'stopped' }).at(-1)?.note).toBe(
      'Starts the service too',
    )
    expect(serviceMenu({ ...service, update }, 'update')[1]?.at(-1)?.unavailable).toBe('Starting the update…')
  })
})
