import { describe, expect, it } from 'vitest'
import {
  defaultSpec,
  deployIssues,
  type Healthcheck,
  type Mount,
  type ServiceSpec,
  serviceSpecObject,
  serviceSpecSchema,
  specSectionSchema,
} from '../src/index.ts'

const base = defaultSpec({ type: 'image', image: 'postgres:17' })
const issues = (spec: unknown) =>
  serviceSpecSchema.safeParse(spec).error?.issues.map((i) => [i.path.join('.'), i.message]) ?? []

describe('a tmpfs on the path of another mount', () => {
  const withTmpfs = (mounts: Mount[], ...targets: string[]): ServiceSpec => ({
    ...base,
    mounts,
    advanced: { ...base.advanced, tmpfs: targets.map((target) => ({ target, sizeMb: null })) },
  })
  const volume: Mount = {
    type: 'volume',
    volume: 'pgdata',
    target: '/var/lib/postgresql/data',
    readOnly: false,
  }
  const bind: Mount = { type: 'bind', source: '/srv/conf', target: '/etc/app', readOnly: true }

  it('is refused: Docker would mount it over the volume, and the data would go to memory', () => {
    expect(issues(withTmpfs([volume], '/var/lib/postgresql/data'))).toEqual([
      ['advanced.tmpfs.0.target', '/var/lib/postgresql/data is mounted twice'],
    ])
    expect(issues(withTmpfs([volume, bind], '/tmp', '/etc/app'))).toEqual([
      ['advanced.tmpfs.1.target', '/etc/app is mounted twice'],
    ])
  })

  it('is refused with or without a trailing slash on either side', () => {
    expect(issues(withTmpfs([volume], '/var/lib/postgresql/data/'))).toEqual([
      ['advanced.tmpfs.0.target', '/var/lib/postgresql/data is mounted twice'],
    ])
    expect(issues(withTmpfs([{ ...bind, target: '/etc/app//' }], '/etc/app'))).toEqual([
      ['advanced.tmpfs.0.target', '/etc/app is mounted twice'],
    ])
  })

  it('is refused however the volume path is spelled: Docker cleans it, then drops the volume for the tmpfs', () => {
    expect(
      issues(withTmpfs([{ ...volume, target: '/var/lib//postgresql/./data' }], '/var/lib/postgresql/data')),
    ).toEqual([['advanced.tmpfs.0.target', '/var/lib/postgresql/data is mounted twice']])
    expect(issues(withTmpfs([volume], '/var/lib/./postgresql//data'))).toEqual([
      ['advanced.tmpfs.0.target', '/var/lib/postgresql/data is mounted twice'],
    ])
  })

  it('twice is refused too (Docker keeps only one of them)', () => {
    expect(issues(withTmpfs([], '/run', '/tmp', '/run/'))).toEqual([
      ['advanced.tmpfs.2.target', '/run is mounted twice'],
    ])
  })

  it('on a path of its own, or below a mount, is fine', () => {
    expect(issues(withTmpfs([volume, bind], '/tmp', '/run', '/var/lib/postgresql/data/tmp'))).toEqual([])
  })

  it('in a stored spec still loads (it was accepted before)', () => {
    expect(serviceSpecObject.safeParse(withTmpfs([volume], '/var/lib/postgresql/data')).success).toBe(true)
  })
})

describe('what Docker refuses when it creates the container', () => {
  const refused = (spec: ServiceSpec) => {
    // a stored spec still loads
    expect(serviceSpecObject.safeParse(spec).success).toBe(true)
    return issues(spec)
  }

  it('a relative working directory', () => {
    const withDir = (workingDir: string) => ({ ...base, deploy: { ...base.deploy, workingDir } })
    expect(refused(withDir('app'))).toEqual([['deploy.workingDir', 'Use an absolute path starting with /']])
    expect(deployIssues(withDir('./app').deploy).map((i) => i.field)).toEqual(['workingDir'])
    expect(issues(withDir(''))).toEqual([])
    expect(issues(withDir('/app'))).toEqual([])
  })

  it('a mount on /, however it is spelled', () => {
    const message = 'Docker cannot mount on /: use a path below it'
    const spec: ServiceSpec = {
      ...base,
      mounts: [
        { type: 'volume', volume: 'data', target: '/', readOnly: false },
        { type: 'bind', source: '/srv', target: '//./', readOnly: true },
      ],
      advanced: { ...base.advanced, tmpfs: [{ target: '/', sizeMb: null }] },
    }
    expect(refused(spec)).toEqual([
      ['mounts.0.target', message],
      ['mounts.1.target', message],
      ['advanced.tmpfs.0.target', message],
    ])
    // the whole file system of the server is a source Docker takes
    const root: Mount = { type: 'bind', source: '/', target: '/host', readOnly: true }
    expect(issues({ ...base, mounts: [root] })).toEqual([])
  })

  it('an extra host without an IP address', () => {
    const withHosts = (...extraHosts: string[]) => ({
      ...base,
      advanced: { ...base.advanced, extraHosts },
    })
    expect(refused(withHosts('ok:10.0.0.5', 'nas:not.an.ip', 'old:010.0.0.1'))).toEqual([
      ['advanced.extraHosts.1', 'not.an.ip is not an IP address: use one, or host-gateway for the server'],
      ['advanced.extraHosts.2', '010.0.0.1 is not an IP address: use one, or host-gateway for the server'],
    ])
    expect(
      issues(withHosts('host.docker.internal:host-gateway', 'v6:fd00::10', 'lo:::1', 'm:::ffff:10.0.0.5')),
    ).toEqual([])
  })
})

describe('an uptime health check', () => {
  const withHealth = (healthcheck: Healthcheck, healthTimeoutSeconds: number): ServiceSpec => ({
    ...base,
    deploy: { ...base.deploy, healthcheck, healthTimeoutSeconds },
  })
  const message = 'Give up after (120s) must be longer than the 180s of uptime the health check waits for'

  it('as long as the timeout or longer is refused: the health gate gives up first, so it never passes', () => {
    expect(issues(withHealth({ type: 'uptime', seconds: 180 }, 120))).toEqual([
      ['deploy.healthTimeoutSeconds', message],
    ])
    expect(issues(withHealth({ type: 'uptime', seconds: 60 }, 60))).toHaveLength(1)
    expect(
      deployIssues({
        healthcheck: { type: 'uptime', seconds: 180 },
        healthTimeoutSeconds: 120,
        workingDir: '',
      }),
    ).toEqual([{ field: 'healthTimeoutSeconds', message }])
  })

  it('shorter than the timeout is fine, and so are the other checks with any timeout', () => {
    expect(issues(withHealth({ type: 'uptime', seconds: 59 }, 60))).toEqual([])
    expect(issues(withHealth({ type: 'uptime', seconds: 5 }, 10))).toEqual([])
    expect(issues(withHealth({ type: 'http', port: 80, path: '/' }, 10))).toEqual([])
    expect(issues(withHealth({ type: 'command', command: ['true'], intervalSeconds: 300 }, 10))).toEqual([])
    expect(issues(withHealth({ type: 'image' }, 10))).toEqual([])
  })

  it('too long in a stored spec or a staged section still parses; the full-spec check refuses it', () => {
    const spec = withHealth({ type: 'uptime', seconds: 180 }, 120)
    expect(serviceSpecObject.safeParse(spec).success).toBe(true)
    // services.update parses the section, then checks the whole spec with serviceSpecSchema
    expect(specSectionSchema.safeParse({ section: 'deploy', value: spec.deploy }).success).toBe(true)
    expect(serviceSpecSchema.safeParse(spec).success).toBe(false)
  })
})
