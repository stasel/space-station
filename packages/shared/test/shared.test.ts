import { describe, expect, it } from 'vitest'
import {
  canStartFirst,
  chooseStrategy,
  defaultSpec,
  diffSpecs,
  diffVariables,
  externalRouteInputSchema,
  externalTargetProblem,
  formatShellWords,
  githubSourceSchema,
  normalizeExternalTarget,
  normalizeImageRef,
  parseDotenv,
  parseExternalTarget,
  parseGithubRepo,
  parseShellWords,
  resolveServiceEnv,
  type ServiceSpec,
  SLUG_RE,
  serializeDotenv,
  serviceSpecSchema,
  serviceStatus,
  specWarnings,
  uniqueVolumeName,
} from '../src/index.ts'

describe('dotenv', () => {
  it('parses comments, export, quotes, inline comments and multiline values', () => {
    const { entries, errors } = parseDotenv(
      [
        '# comment',
        'export A=1',
        'B = two words # trailing comment',
        "C='single $NOT #kept'",
        'D="line1\\nline2 \\"q\\" \\$x"',
        'E="real',
        'newline"',
        'F=',
        'G=a#b',
        // an empty value with a comment, as an example file has them
        'H= # change me',
        'I=\t# tab',
        'J=   # several # blanks',
        'K=#abc',
        'L= #abc',
        'M=  "x" # quoted',
        'N=  padded  ',
        'discovery.type=single-node',
      ].join('\n'),
    )
    expect(errors).toEqual([])
    expect(Object.fromEntries(entries.map((e) => [e.key, e.value]))).toEqual({
      A: '1',
      B: 'two words',
      C: 'single $NOT #kept',
      D: 'line1\nline2 "q" $x',
      E: 'real\nnewline',
      F: '',
      G: 'a#b',
      H: '',
      I: '',
      J: '',
      K: '#abc',
      L: '',
      M: 'x',
      N: 'padded',
      'discovery.type': 'single-node',
    })
  })

  it('gives every assignment in order, with the $ that is only a $ doubled in its template', () => {
    const { assignments, entries } = parseDotenv(
      ['A=${X}', 'B="${X}"', "C='$a ${X}'", 'D="a\\$b\\n${X}"', "E='${X}'", 'A=${A}$$'].join('\n'),
    )
    expect(assignments).toEqual([
      { key: 'A', value: '${X}', template: '${X}' },
      { key: 'B', value: '${X}', template: '${X}' },
      { key: 'C', value: '$a ${X}', template: '$$a $${X}' },
      { key: 'D', value: 'a$b\n${X}', template: 'a$$b\n${X}' },
      { key: 'E', value: '${X}', template: '$${X}' },
      { key: 'A', value: '${A}$$', template: '${A}$$' },
    ])
    // a name set twice is one entry, with its last value
    expect(entries.map((e) => e.key)).toEqual(['B', 'C', 'D', 'E', 'A'])
  })

  it('reports bad lines with their line number', () => {
    const { errors } = parseDotenv('OK=1\njust text\n1BAD=x\nQ="open')
    expect(errors.map((e) => e.line)).toEqual([2, 3, 4])
  })

  it('round-trips any value, including $ # quotes backslashes and newlines', () => {
    const tricky = [
      '',
      'plain',
      'a b',
      ' lead',
      'trail ',
      '$HOME',
      '${{shared.X}}',
      'a#b',
      'a #b',
      "it's",
      '"dq"',
      'back\\slash',
      'multi\nline\r\n',
      `mix 'a' "b" \\n $c #d`,
    ]
    const entries = tricky.map((value, i) => ({ key: `K${i}`, value }))
    const { entries: back, errors } = parseDotenv(serializeDotenv(entries))
    expect(errors).toEqual([])
    expect(back).toEqual(entries)
  })

  it('round-trips random strings', () => {
    const alphabet = 'ab $#\'"\\\n\r\t=xyz{}'
    for (let n = 0; n < 300; n++) {
      const value = Array.from(
        { length: Math.floor(Math.random() * 12) },
        () => alphabet[Math.floor(Math.random() * alphabet.length)],
      ).join('')
      const { entries } = parseDotenv(serializeDotenv([{ key: 'V', value }]))
      expect(entries[0]?.value).toBe(value)
    }
  })
})

describe('shell words', () => {
  it('splits like a shell without expanding', () => {
    expect(parseShellWords(`node server.js --name "my app" 'a b' c\\ d $HOME`)).toEqual([
      'node',
      'server.js',
      '--name',
      'my app',
      'a b',
      'c d',
      '$HOME',
    ])
    expect(() => parseShellWords('echo "open')).toThrow()
  })
  it('joins lines continued with a backslash, without an empty word for the break', () => {
    expect(
      parseShellWords('postgres \\\n  -c max_connections=200 \\\n  -c shared_buffers=256MB \\\n'),
    ).toEqual(['postgres', '-c', 'max_connections=200', '-c', 'shared_buffers=256MB'])
    expect(parseShellWords('a \\')).toEqual(['a'])
    // inside a word and in double quotes both are dropped, in single quotes they are the text
    expect(parseShellWords('ab\\\ncd "e\\\nf" \'g\\\nh\'')).toEqual(['abcd', 'ef', 'g\\\nh'])
    // an empty word is still one when it is written
    expect(parseShellWords("a '' \\\n b")).toEqual(['a', '', 'b'])
  })
  it('formats so that parsing gives the same argv', () => {
    const argv = ['sh', '-c', `echo "hi" && echo 'x' $Y`]
    expect(parseShellWords(formatShellWords(argv))).toEqual(argv)
    // a script of several lines, which a Compose file's block scalar brings
    const script = ['/bin/sh', '-c', "mc alias set local http://minio:9000 a b\nmc mb 'local/data'\nexit 0\n"]
    expect(parseShellWords(formatShellWords(script))).toEqual(script)
  })
})

describe('variable references', () => {
  const scope = (vars: Record<string, string>, slug: string) => ({
    vars,
    builtins: { SPACE_STATION_SERVICE: slug, SPACE_STATION_PRIVATE_DOMAIN: `${slug}.p.internal` },
  })
  it('resolves shared, cross-service, self and built-in references', () => {
    const services = new Map([
      ['db', scope({ USER: 'app', PASSWORD: '${{shared.DB_PASS}}' }, 'db')],
      [
        'api',
        scope(
          {
            HOST: '${{db.SPACE_STATION_PRIVATE_DOMAIN}}',
            URL: 'postgres://${{db.USER}}:${{db.PASSWORD}}@${{HOST}}/x',
            'discovery.type': 'single',
          },
          'api',
        ),
      ],
    ])
    const r = resolveServiceEnv('api', { shared: { DB_PASS: 'pw' }, services })
    expect(r.errors).toEqual([])
    expect(r.env.URL).toBe('postgres://app:pw@db.p.internal/x')
    expect(r.env.SPACE_STATION_SERVICE).toBe('api')
    expect([...r.dependsOn.services]).toEqual(['db'])
  })
  it('resolves server-wide references from services and shared values, and globals through each other', () => {
    const services = new Map([
      ['db', scope({ TZ: '${{global.TZ}}' }, 'db')],
      ['app', scope({ TZ: '${{shared.ZONE}}', OWNER: '${{global.OWNER}}', DB_TZ: '${{db.TZ}}' }, 'app')],
    ])
    const global = { TZ: 'Europe/Amsterdam', UID: '1000', OWNER: '${{UID}}:${{global.UID}}' }
    const r = resolveServiceEnv('app', { shared: { ZONE: '${{global.TZ}}' }, global, services })
    expect(r.errors).toEqual([])
    expect(r.env).toMatchObject({ TZ: 'Europe/Amsterdam', OWNER: '1000:1000', DB_TZ: 'Europe/Amsterdam' })
    // every server-wide name the service's values reach, through its shared values and the other globals too
    expect([...r.dependsOn.global].sort()).toEqual(['OWNER', 'TZ', 'UID'])
    expect([...r.dependsOn.services]).toEqual(['db'])
  })
  it('keeps server-wide values to server-wide references, and reports missing and circular ones', () => {
    const services = new Map([
      ['db', scope({ USER: 'app' }, 'db')],
      [
        'a',
        scope(
          {
            A: '${{global.FROM_SHARED}}',
            B: '${{global.FROM_DB}}',
            C: '${{global.NOPE}}',
            D: '${{global.X}}',
          },
          'a',
        ),
      ],
    ])
    const global = { FROM_SHARED: '${{shared.K}}', FROM_DB: '${{db.USER}}', X: '${{Y}}', Y: '${{global.X}}' }
    const r = resolveServiceEnv('a', { shared: { K: 'v' }, global, services })
    const by = Object.fromEntries(r.errors.map((e) => [e.key, e.message]))
    expect(by.A).toBe(
      '${{shared.K}} in global.FROM_SHARED: a server-wide variable can only reference other server-wide variables',
    )
    expect(by.B).toMatch(/^\$\{\{db\.USER\}\} in global\.FROM_DB: a server-wide variable can only/)
    expect(by.C).toBe('${{global.NOPE}} is not defined in server-wide variables')
    expect(by.D).toBe('Circular reference: a.D → global.X → global.Y → global.X')
    expect(r.env.A).toBe('')
  })
  it('resolves a dotted server-wide name the same in every project, whatever its services are called', () => {
    const global = { 'cluster.name': 'c1', URL: 'es://${{cluster.name}}' }
    for (const others of [[], ['cluster']]) {
      const services = new Map([
        ['api', scope({ A: '${{global.URL}}' }, 'api')],
        ...others.map((slug) => [slug, scope({ name: 'not this one' }, slug)] as const),
      ])
      const r = resolveServiceEnv('api', { shared: {}, global, services })
      expect(r.errors).toEqual([])
      expect(r.env.A).toBe('es://c1')
    }
  })
  it('reports missing and circular references', () => {
    const services = new Map([['a', scope({ X: '${{Y}}', Y: '${{X}}', Z: '${{shared.NOPE}}' }, 'a')]])
    const r = resolveServiceEnv('a', { shared: {}, services })
    expect(r.errors.some((e) => e.message.includes('Circular'))).toBe(true)
    expect(r.errors.some((e) => e.message.includes('shared.NOPE'))).toBe(true)
  })
})

const base = (): ServiceSpec => defaultSpec({ type: 'image', image: 'nginx:alpine' })

describe('spec diff and strategy', () => {
  it('tags live and restart changes', () => {
    const a = base()
    const b: ServiceSpec = {
      ...a,
      resources: { ...a.resources, cpus: 1 },
      deploy: { ...a.deploy, restartPolicy: 'always' },
      networking: { ...a.networking, shared: ['monitoring'] },
    }
    const changes = diffSpecs(a, b)
    expect(changes.every((c) => c.impact === 'live')).toBe(true)
    const c: ServiceSpec = { ...b, variables: { A: { value: 'x', secret: true, buildArg: false } } }
    const vc = diffSpecs(b, c)
    expect(vc).toHaveLength(1)
    expect(vc[0]?.impact).toBe('restart')
    expect(vc[0]?.after).not.toContain('x')
  })
  it('tags a variable whose value stays as a restart only when its flags change a build', () => {
    const change = (
      before: { value?: string; secret?: boolean; buildArg?: boolean },
      after: { value?: string; secret?: boolean; buildArg?: boolean },
    ) => {
      const variable = (v: typeof before) => ({ A: { value: 'x', secret: false, buildArg: false, ...v } })
      return diffVariables(variable(before), variable(after)).map((c) => [c.before, c.after, c.impact])
    }
    // the container gets the value and no flags
    expect(change({}, { secret: true })).toEqual([['plain', 'secret', 'live']])
    expect(change({ secret: true }, {})).toEqual([['secret', 'plain', 'live']])
    // a build gets the value, or no longer does; a secret one moves from its args to its secrets
    expect(change({}, { buildArg: true })).toEqual([['plain', 'build arg', 'restart']])
    expect(change({ buildArg: true }, { buildArg: true, secret: true })).toEqual([
      ['build arg', 'secret, build arg', 'restart'],
    ])
    expect(change({}, { value: 'y', secret: true })).toEqual([['x', 'new value', 'restart']])
  })
  it('only starts new containers next to old ones without host ports or mounts', () => {
    const a = base()
    expect(canStartFirst(a)).toBe(true)
    expect(
      canStartFirst({
        ...a,
        ports: [{ containerPort: 5432, protocol: 'tcp', hostPort: 5432, hostIp: '' }],
      }),
    ).toBe(false)
    expect(
      canStartFirst({ ...a, mounts: [{ type: 'volume', volume: 'data', target: '/data', readOnly: false }] }),
    ).toBe(false)
  })
  it('never starts a new container next to an old one that holds devices, or would hold them itself', () => {
    const a = base()
    const usb: ServiceSpec = {
      ...a,
      advanced: {
        ...a.advanced,
        devices: [
          { hostPath: '/dev/bus/usb/001/004', containerPath: '/dev/bus/usb/001/004', permissions: 'rwm' },
        ],
      },
    }
    const privileged: ServiceSpec = { ...a, advanced: { ...a.advanced, privileged: true } }
    // an rtl_433 without volumes or host ports: the old container keeps the dongle claimed while it runs
    expect(canStartFirst(usb)).toBe(false)
    expect(chooseStrategy(true, usb)).toBe('recreate')
    expect(canStartFirst(privileged)).toBe(false)
    // the device goes away with this deploy: the old container still holds it until it stops
    expect(canStartFirst(a, usb)).toBe(false)
    expect(canStartFirst(a, privileged)).toBe(false)
    expect(chooseStrategy(true, a, usb)).toBe('recreate')
    expect(canStartFirst(a, a)).toBe(true)
    expect(chooseStrategy(true, a, null)).toBe('start-first')
    // a live update keeps the container (and its devices)
    expect(chooseStrategy(false, usb, usb)).toBe('live')
  })
  it('validates ports and warns about risky settings', () => {
    const a = base()
    const dup = serviceSpecSchema.safeParse({
      ...a,
      ports: [
        { containerPort: 80, protocol: 'tcp', hostPort: 8080, hostIp: '' },
        { containerPort: 81, protocol: 'tcp', hostPort: 8080, hostIp: '' },
      ],
    })
    expect(dup.success).toBe(false)
    const risky: ServiceSpec = {
      ...a,
      mounts: [
        { type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock', readOnly: false },
      ],
      ports: [{ containerPort: 5432, protocol: 'tcp', hostPort: 5432, hostIp: '0.0.0.0' }],
      routes: [
        {
          domainId: 'dom_12345678',
          subdomain: 'db',
          containerPort: 5432,
          bufferRequests: false,
          http3: true,
        },
      ],
    }
    const w = specWarnings(risky).map((x) => x.message)
    expect(w.some((m) => m.includes('Docker socket'))).toBe(true)
    expect(w.some((m) => m.includes('PostgreSQL'))).toBe(true)
    expect(w.some((m) => m.includes('ufw'))).toBe(true)
  })
})

describe('status and helpers', () => {
  const c = {
    id: 'x',
    name: 'x',
    health: 'none' as const,
    exitCode: null,
    oomKilled: false,
    restartCount: 0,
    startedAt: 1,
    finishedAt: null,
  }
  it('maps container state to service status', () => {
    const s = (over: object) =>
      serviceStatus({
        hasActiveDeployment: true,
        desiredState: 'running',
        deploying: false,
        latestFailed: false,
        container: { ...c, state: 'running' },
        ...over,
      })
    expect(s({})).toBe('online')
    expect(s({ deploying: true })).toBe('deploying')
    expect(s({ container: null })).toBe('missing')
    expect(s({ container: { ...c, state: 'exited', exitCode: 137, oomKilled: true } })).toBe('oom')
    expect(s({ container: { ...c, state: 'exited', exitCode: 1 } })).toBe('crashed')
    expect(s({ container: { ...c, state: 'restarting' } })).toBe('crashing')
    expect(s({ hasActiveDeployment: false, latestFailed: true })).toBe('failed')
  })
  it('makes a default volume name unique on the server, as a slug', () => {
    expect(uniqueVolumeName('postgres-data', new Set())).toBe('postgres-data')
    expect(uniqueVolumeName('postgres-data', new Set(['postgres-data']))).toBe('postgres-data-2')
    expect(uniqueVolumeName('postgres-data', new Set(['postgres-data', 'postgres-data-2']))).toBe(
      'postgres-data-3',
    )
    // shortened to stay within 32 characters, never ending in a dash before the number
    const long = 'a-very-long-service-name-data-xy'
    expect(long).toHaveLength(32)
    const name = uniqueVolumeName(long, new Set([long]))
    expect(name).toBe('a-very-long-service-name-data-2')
    expect(name).toMatch(SLUG_RE)
    expect(
      uniqueVolumeName('abcdefghijklmnopqrstuvwxyz-abcde', new Set(['abcdefghijklmnopqrstuvwxyz-abcde'])),
    ).toBe('abcdefghijklmnopqrstuvwxyz-abc-2')
  })
  it('normalizes image references', () => {
    expect(normalizeImageRef('nginx')).toBe('nginx:latest')
    expect(normalizeImageRef('localhost:5000/app')).toBe('localhost:5000/app:latest')
    expect(normalizeImageRef('ghcr.io/o/a:1.2')).toBe('ghcr.io/o/a:1.2')
    expect(normalizeImageRef('a@sha256:abc')).toBe('a@sha256:abc')
  })
})

describe('GitHub repository input', () => {
  it('accepts owner/name, URLs of any page and SSH remotes', () => {
    expect(parseGithubRepo('caddyserver/caddy')).toBe('caddyserver/caddy')
    expect(parseGithubRepo('  owner/my.repo-1  ')).toBe('owner/my.repo-1')
    expect(parseGithubRepo('owner/name.git')).toBe('owner/name')
    expect(parseGithubRepo('https://github.com/owner/name')).toBe('owner/name')
    expect(parseGithubRepo('https://github.com/owner/name.git')).toBe('owner/name')
    expect(parseGithubRepo('https://www.github.com/owner/name/tree/main/apps/web')).toBe('owner/name')
    expect(parseGithubRepo('github.com/owner/name?tab=readme#top')).toBe('owner/name')
    expect(parseGithubRepo('git@github.com:owner/name.git')).toBe('owner/name')
    expect(parseGithubRepo('ssh://git@github.com/owner/name')).toBe('owner/name')
  })

  it('needs a Dockerfile path inside the repository', () => {
    const base = { type: 'github', repo: 'owner/name', branch: 'main' }
    expect(githubSourceSchema.parse(base).dockerfile).toBe('Dockerfile')
    expect(githubSourceSchema.safeParse({ ...base, dockerfile: '' }).success).toBe(false)
    expect(githubSourceSchema.safeParse({ ...base, dockerfile: '../Dockerfile' }).success).toBe(false)
    expect(
      githubSourceSchema.safeParse({ ...base, rootDir: 'apps/web', dockerfile: 'docker/Dockerfile' }).success,
    ).toBe(true)
  })

  it('rejects other hosts and incomplete input', () => {
    expect(parseGithubRepo('')).toBeNull()
    expect(parseGithubRepo('owner')).toBeNull()
    expect(parseGithubRepo('github.com/owner')).toBeNull()
    expect(parseGithubRepo('https://gitlab.com/owner/name')).toBeNull()
    expect(parseGithubRepo('owner/name/extra')).toBeNull()
    expect(parseGithubRepo('own er/name')).toBeNull()
    expect(parseGithubRepo('owner_x/name')).toBeNull()
  })
})

describe('LAN host targets', () => {
  it("refuses what is the proxy's own container from inside it: loopback and unspecified addresses", () => {
    for (const own of [
      '127.0.0.1:8123',
      '127.1.2.3:80',
      '0.0.0.0:80',
      'localhost:80',
      'ha.localhost:80',
      '[::1]:80',
      '[::]:80',
      '[::ffff:127.0.0.1]:80',
      '[::ffff:7f00:1]:80',
    ])
      expect(externalTargetProblem(own), own).toMatch(/is the proxy's own container, not your LAN/)
    for (const lan of [
      '10.0.1.11:80',
      '192.168.1.5:443',
      'kuma.lan:80',
      '[fe80::1]:80',
      'host.docker.internal:8123',
    ])
      expect(externalTargetProblem(lan), lan).toBeNull()
    const parsed = externalRouteInputSchema.safeParse({
      domainId: 'dom_1234567890',
      subdomain: 'ha',
      target: 'localhost:8123',
    })
    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues[0]?.message).toMatch(/^localhost is the proxy's own container/)
  })

  it('takes host:port with an IPv4 address, a bracketed IPv6 address or a LAN hostname, lowercased', () => {
    expect(normalizeExternalTarget('10.0.1.11:80')).toBe('10.0.1.11:80')
    expect(normalizeExternalTarget(' [FE80::1]:443 ')).toBe('[fe80::1]:443')
    expect(normalizeExternalTarget('Kuma.LAN:8080')).toBe('kuma.lan:8080')
    for (const bad of [
      '10.0.1.11',
      '10.0.1.11:',
      '10.0.1.11:65536',
      '999.0.0.1:80',
      'fe80::1:80',
      'x_y:80',
      '-a:80',
    ])
      expect(normalizeExternalTarget(bad), bad).toBeNull()
  })

  it('reads a pasted URL: the scheme gives the port when there is none, and whether the device speaks HTTPS', () => {
    expect(parseExternalTarget('http://10.0.1.7')).toEqual({ target: '10.0.1.7:80', tls: false })
    expect(parseExternalTarget('https://10.0.1.20:8443/')).toEqual({ target: '10.0.1.20:8443', tls: true })
    expect(parseExternalTarget('https://[::1]')).toEqual({ target: '[::1]:443', tls: true })
    expect(parseExternalTarget('10.0.1.9:80')).toEqual({ target: '10.0.1.9:80', tls: null })
    expect(parseExternalTarget('http://10.0.1.7/admin')).toBeNull()
    expect(parseExternalTarget('ftp://10.0.1.7:21')).toBeNull()
  })
})
