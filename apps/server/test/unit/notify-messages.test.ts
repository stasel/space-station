import type { ContainerSnapshot } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import {
  backupFailed,
  backupRecovered,
  certificateFailed,
  certificateIssued,
  deployFailed,
  diskLow,
  diskRecovered,
  downReason,
  type FailedDeploy,
  heldBack,
  isDown,
  serviceDown,
  serviceRecovered,
  testMessage,
  updateInstalled,
  updatesAvailable,
} from '#/notify/messages.ts'

// What a notification says (apps/server/src/notify/messages.ts).

const api = { project: 'shop', service: 'api' }
const at = Date.UTC(2026, 11, 23, 4, 0)

const failed = (over: Partial<FailedDeploy> = {}): FailedDeploy => ({
  at,
  id: 'dep12',
  seq: 12,
  trigger: 'apply',
  automatic: false,
  error: 'Health check failed',
  interrupted: false,
  previous: 'running',
  ...over,
})

const container = (over: Partial<ContainerSnapshot> = {}): ContainerSnapshot => ({
  id: 'c1',
  name: 'shop-api-12',
  state: 'running',
  health: 'none',
  exitCode: null,
  oomKilled: false,
  restartCount: 0,
  startedAt: at,
  finishedAt: null,
  ...over,
})

describe('deploy failed', () => {
  it('gives the stored error, that the previous version keeps running, and a link to the deployment', () => {
    expect(deployFailed(api, failed())).toEqual({
      event: 'deploy.failed',
      severity: 'error',
      title: 'Deploy failed: shop/api',
      message: 'Deployment #12 failed.\nHealth check failed\nThe previous version keeps running.',
      project: 'shop',
      service: 'api',
      path: '/projects/shop?service=api&deployment=dep12',
      at,
    })
  })

  it('names how it was started, and tells an automatic update from one a user asked for', () => {
    const first = (d: Partial<FailedDeploy>) => deployFailed(api, failed(d)).message.split('\n')[0]
    expect(first({ trigger: 'commit' })).toBe('Deployment #12 failed.')
    expect(first({ trigger: 'redeploy' })).toBe('Deployment #12 (redeploy) failed.')
    expect(first({ trigger: 'rollback' })).toBe('Deployment #12 (rollback) failed.')
    expect(first({ trigger: 'update' })).toBe('Deployment #12 (update) failed.')
    expect(first({ trigger: 'update', automatic: true })).toBe('Deployment #12 (automatic update) failed.')
  })

  it('says a restart cut it short, in place of an error of the version', () => {
    const m = deployFailed(
      api,
      failed({ interrupted: true, error: 'Interrupted by a Space station restart' }),
    )
    expect(m.message).toBe(
      'Deployment #12 was cut short by a restart of Space station.\nThe previous version keeps running.',
    )
  })

  it('claims a running previous version only when there is one', () => {
    const last = (previous: FailedDeploy['previous']) =>
      deployFailed(api, failed({ previous })).message.split('\n').at(-1)
    expect(last('none')).toBe('No earlier version is running.')
    expect(last('stopped')).toBe('The service was stopped, and stays stopped.')
    expect(last('down')).toBe('The previous version is not running.')
    expect(last('restarted')).toBe('The previous version was started again.')
    // Docker does not answer: nothing is said of it
    expect(last('unknown')).toBe('Health check failed')
  })

  it('shortens a long error', () => {
    const { message } = deployFailed(api, failed({ error: 'x'.repeat(5000) }))
    expect(message.length).toBeLessThan(720)
    expect(message).toContain('x…\nThe previous version keeps running.')
  })
})

describe('services', () => {
  it('says why a service is down, from its status and container', () => {
    expect(downReason('crashed', container({ state: 'exited', exitCode: 137 }))).toBe(
      'Its container stopped with exit code 137.',
    )
    expect(downReason('crashed', null)).toBe('Its container stopped.')
    expect(downReason('crashing', container({ recentRestarts: 1 }))).toBe(
      'Its container keeps crashing: Docker restarted it 1 time in the last 10 minutes.',
    )
    expect(downReason('crashing', container({ state: 'restarting' }))).toBe(
      'Its container keeps crashing, and Docker restarts it.',
    )
    expect(downReason('oom', container({ state: 'exited', oomKilled: true }))).toBe(
      'Its container ran out of memory.',
    )
    expect(downReason('oom', container({ recentRestarts: 3, lastRestartOom: true }))).toBe(
      'Its container ran out of memory, and was restarted 3 times in the last 10 minutes.',
    )
    expect(downReason('unhealthy', container({ health: 'unhealthy' }))).toBe(
      'Its container runs, but its health check fails.',
    )
    expect(downReason('missing', null)).toMatch(/^Space station cannot find its container/)
  })

  it('titles each problem as the page calls it; an unhealthy one is a warning', () => {
    const m = (status: 'crashing' | 'crashed' | 'oom' | 'unhealthy' | 'missing') =>
      serviceDown(api, { at, status, container: null })
    expect(m('crashed')).toMatchObject({
      event: 'service.down',
      severity: 'error',
      title: 'Crashed: shop/api',
      path: '/projects/shop?service=api',
    })
    expect(m('crashing').title).toBe('Crashing: shop/api')
    expect(m('oom').title).toBe('Out of memory: shop/api')
    expect(m('missing').title).toBe('Container missing: shop/api')
    expect(m('unhealthy')).toMatchObject({ severity: 'warning', title: 'Unhealthy: shop/api' })
  })

  it('knows which statuses are a problem', () => {
    expect(['crashing', 'crashed', 'oom', 'unhealthy', 'missing'].every(isDown)).toBe(true)
    expect(
      ['new', 'recovering', 'deploying', 'online', 'stopped', 'failed', 'ok'].some((s) => isDown(s)),
    ).toBe(false)
  })

  it('says it is back', () => {
    expect(serviceRecovered(api, at)).toMatchObject({
      event: 'service.recovered',
      severity: 'success',
      title: 'Back online: shop/api',
    })
  })
})

describe('updates', () => {
  it('names the installed version when it is known', () => {
    expect(updateInstalled(api, { at, seq: 13, version: '17.7' })).toMatchObject({
      event: 'update.installed',
      title: 'Updated: shop/api to 17.7',
      message: 'The automatic update to 17.7 is live (deployment #13).',
    })
    expect(updateInstalled(api, { at, seq: 13, version: null })).toMatchObject({
      title: 'Updated: shop/api',
      message: 'The automatic update is live (deployment #13).',
    })
  })

  it('lists the services of a check in one message', () => {
    expect(
      updatesAvailable(
        [
          { ...api, version: '1.4.2' },
          { project: 'shop', service: 'db', version: null },
        ],
        at,
      ),
    ).toMatchObject({
      event: 'update.available',
      severity: 'info',
      title: 'Updates available for 2 services',
      message: 'shop/api: 1.4.2\nshop/db',
      project: null,
      service: null,
      path: '/projects',
    })
  })

  it('names and links the one service there is', () => {
    expect(updatesAvailable([{ ...api, version: '1.4.2' }], at)).toMatchObject({
      title: 'Update available: shop/api',
      message: 'Version 1.4.2 is available.',
      project: 'shop',
      service: 'api',
      path: '/projects/shop?service=api',
    })
    expect(updatesAvailable([{ ...api, version: null }], at).message).toBe(
      'A newer image or commit is available.',
    )
  })

  it('names 20 services at most', () => {
    const many = Array.from({ length: 23 }, (_, i) => ({ project: 'p', service: `s${i}`, version: null }))
    const m = updatesAvailable(many, at)
    expect(m.title).toBe('Updates available for 23 services')
    expect(m.message.split('\n')).toHaveLength(21)
    expect(m.message).toMatch(/\nand 3 more$/)
  })
})

describe('Space station itself', () => {
  it('points at the page that says why, as those errors are not redacted for the outside', () => {
    expect(backupFailed(at)).toMatchObject({ event: 'backup.failed', severity: 'error', path: '/system' })
    expect(backupRecovered(at)).toMatchObject({ event: 'backup.recovered', severity: 'success' })
    expect(certificateFailed('example.com', { at, validUntil: null })).toMatchObject({
      event: 'certificate.failed',
      severity: 'error',
      title: 'Certificate failed: example.com',
      path: '/domains',
    })
    expect(certificateIssued('example.com', at)).toMatchObject({ event: 'certificate.issued' })
  })

  it('says until when a certificate that cannot be renewed is valid', () => {
    const m = certificateFailed('example.com', { at, validUntil: Date.UTC(2027, 0, 9, 12) })
    expect(m).toMatchObject({ severity: 'warning', title: 'Certificate renewal failed: example.com' })
    expect(m.message).toContain('valid until 2027-01-09')
  })

  it('says how much of a disk is free, and what helps on the one it is', () => {
    const GB = 1024 ** 3
    const space = { size: 58.4 * GB, free: 5.2 * GB }
    expect(diskLow({ holds: 'docker', ...space }, at)).toEqual({
      event: 'disk.low',
      severity: 'warning',
      title: 'Docker disk nearly full',
      message:
        '5.2 GB of 58.4 GB is free. The images and containers are on it: Clean up on the System page removes the images Space station no longer uses.',
      project: null,
      service: null,
      path: '/system',
      at,
    })
    const data = diskLow({ holds: 'data', ...space }, at)
    expect(data.title).toBe('Data disk nearly full')
    expect(data.message).toContain('the Volumes page shows what takes the most')
    expect(data.message).not.toContain('Clean up')
    const both = diskLow({ holds: 'both', ...space }, at)
    expect(both.title).toBe('Server disk nearly full')
    expect(both.message).toMatch(/Clean up .* Volumes page/)
    expect(diskRecovered({ holds: 'both', size: 58.4 * GB, free: 21 * GB }, at)).toMatchObject({
      event: 'disk.recovered',
      severity: 'success',
      title: 'Server disk has room again',
      message: '21.0 GB of 58.4 GB is free.',
      path: '/system',
    })
  })

  it('counts what was held back', () => {
    expect(heldBack(1, at).message).toContain('1 more message was not sent')
    expect(heldBack(7, at)).toMatchObject({ event: 'held-back', title: '7 more held back' })
    expect(testMessage(at)).toMatchObject({ event: 'test', path: '/settings#notifications' })
  })
})
