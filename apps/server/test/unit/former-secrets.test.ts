import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSpec, type Variables } from '@space-station/shared'
import { afterEach, describe, expect, it } from 'vitest'
import type { App } from '#/app.ts'
import { Bus } from '#/bus.ts'
import { deploymentMask, resolveEnv } from '#/core/env.ts'
import { saveGlobalVars } from '#/core/global-vars.ts'
import { type DeploymentRow, getProject, listServices } from '#/core/records.ts'
import { storeSpec, storeVars } from '#/core/specs.ts'
import { migrate } from '#/db/migrate.ts'
import { Settings } from '#/db/settings.ts'
import { Db } from '#/db/sqlite.ts'
import { SecretBox } from '#/security/secretbox.ts'

// What a deployment's variables got from secrets that have another value since, or are gone (deploymentMask in
// core/env.ts): read back from the resolved values, and hidden in its log, on its page and in why its service is down,
// while the rest of a plain variable stays readable.

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

const secret = (value: string) => ({ value, secret: true, buildArg: false })
const plain = (value: string) => ({ value, secret: false, buildArg: false })

/** What the service can refer to: the shared variables, the server-wide ones and those of service db. */
interface Around {
  shared?: Variables
  global?: Variables
  db?: Variables
}

/**
 * Deploys service web with these variables, then saves `later` over what was `before` (and `web`, its own settings;
 * `gone` deletes service db; `staged`: edits not deployed yet): its env, and what hides that deployment's secrets by
 * then.
 */
function deployed(
  variables: Variables,
  before: Around,
  {
    gone,
    staged = {},
    ...later
  }: Around & { web?: Variables; gone?: 'db'; staged?: { web?: Variables; db?: Variables } } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'panel-former-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  migrate(join(dir, 'space-station.db'), join(dir, 'backups'), quiet as never)
  const db = new Db(join(dir, 'space-station.db'))
  cleanup.push(() => db.close())
  const box = new SecretBox(randomBytes(32))
  const app = {
    cfg: { dataDir: dir },
    log: quiet,
    db,
    box,
    bus: new Bus(),
    settings: new Settings(db),
  } as unknown as App
  const base = defaultSpec({ type: 'image', image: 'app:1' })
  db.run(`INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('p', 'shop', 'Shop', 1, 1)`)
  for (const slug of ['web', 'db'])
    db.run(
      `INSERT INTO services (id, project_id, slug, name, spec, next_seq, desired_state, created_at, updated_at)
       VALUES (:slug, 'p', :slug, :slug, :spec, 2, 'running', 1, 1)`,
      { slug, spec: storeSpec(box, base) },
    )
  const save = (o: Around & { web?: Variables }) => {
    if (o.global) saveGlobalVars(app, o.global)
    if (o.shared) db.run('UPDATE projects SET shared_vars = :v', { v: storeVars(box, o.shared) })
    for (const slug of ['web', 'db'] as const)
      if (o[slug])
        db.run('UPDATE services SET spec = :v WHERE slug = :slug', {
          slug,
          v: storeSpec(box, { ...base, variables: o[slug] }),
        })
  }
  const project = () => {
    const p = getProject(app, 'p')
    if (!p) throw new Error('no project')
    return p
  }
  save({ ...before, web: variables })
  const { env, errors } = resolveEnv(app, project(), listServices(app, 'p'), 'web', { staged: false })
  expect(errors).toEqual([])
  save(later)
  for (const [slug, variables] of Object.entries(staged))
    db.run('UPDATE services SET draft = :v WHERE slug = :slug', {
      slug,
      v: storeSpec(box, { ...base, variables }),
    })
  if (gone) db.run('DELETE FROM services WHERE slug = :gone', { gone })
  const deployment = {
    spec: storeSpec(box, { ...base, variables }),
    env: box.seal(JSON.stringify(env)),
    image_ref: 'docker.io/library/app:1',
    mounts: null,
  } as DeploymentRow
  return { env, redact: deploymentMask(app, 'web')(deployment) }
}

const URL_OF = (ref: string) => ({ URL: plain(`postgres://app:\${{${ref}}}@db:5432/shop`) })
const MASKED = 'no postgres://app:••••••@db:5432/shop'

describe('a secret that has another value since the deployment', () => {
  const cases: [string, Variables, Around, Around & { web?: Variables }][] = [
    [
      'shared',
      URL_OF('shared.PW'),
      { shared: { PW: secret('old-hunter2') } },
      { shared: { PW: secret('new-1') } },
    ],
    [
      'server-wide',
      URL_OF('global.PW'),
      { global: { PW: secret('old-hunter2') } },
      { global: { PW: secret('new-1') } },
    ],
    [
      "another service's",
      URL_OF('db.PW'),
      { db: { PW: secret('old-hunter2') } },
      { db: { PW: secret('new-1') } },
    ],
    [
      'its own',
      { PW: secret('old-hunter2'), ...URL_OF('PW') },
      {},
      { web: { PW: secret('new-1'), ...URL_OF('PW') } },
    ],
  ]
  for (const [whose, variables, before, later] of cases)
    it(`is hidden in a plain variable, with the value it had (${whose})`, () => {
      const { env, redact } = deployed(variables, before, later)
      expect(redact(`no ${env.URL}`)).toBe(MASKED)
      // on its own too, and the new value as before
      expect(redact('old-hunter2 was refused')).toBe('•••••• was refused')
      expect(redact('new-1')).toBe('••••••')
    })

  it('is hidden on its own when a secret variable is made of it', () => {
    const { env, redact } = deployed(
      { URL: secret('postgres://app:${{shared.PW}}@db') },
      { shared: { PW: secret('old-hunter2') } },
      { shared: { PW: secret('new-swordfish') } },
    )
    expect(redact(`no ${env.URL}`)).toBe('no ••••••')
    expect(redact('old-hunter2 was refused')).toBe('•••••• was refused')
  })

  it('leaves the values of the plain variables beside it readable, changed or not', () => {
    const { env, redact } = deployed(
      { URL: plain('postgres://${{shared.USER}}:${{shared.PW}}@${{shared.HOST}}:5432/${{shared.NAME}}') },
      {
        shared: {
          USER: plain('appuser'),
          PW: secret('old-hunter2'),
          HOST: plain('db.internal'),
          NAME: plain('shopdb'),
        },
      },
      {
        shared: {
          USER: plain('appuser'),
          PW: secret('new-swordfish'),
          HOST: plain('db2.internal'),
          NAME: plain('shopdb'),
        },
      },
    )
    expect(redact(`no ${env.URL}`)).toBe('no postgres://appuser:••••••@db.internal:5432/shopdb')
  })

  it('hides a plain shared value that is made of it whole', () => {
    const shared = (pw: string) => ({ URL: plain('postgres://app:${{shared.PW}}@db'), PW: secret(pw) })
    const variables = { URL: plain('${{shared.URL}}?ssl=1') }
    const { env, redact } = deployed(
      variables,
      { shared: shared('old-hunter2') },
      { shared: shared('new-swordfish') },
    )
    expect(redact(`no ${env.URL}`)).toBe('no ••••••?ssl=1')
  })
})

describe('a secret that is gone since the deployment', () => {
  it('is hidden: nothing says any more that it was one', () => {
    for (const [ref, before, later] of [
      ['shared.PW', { shared: { PW: secret('old-hunter2') } }, { shared: {} }],
      ['global.PW', { global: { PW: secret('old-hunter2') } }, { global: {} }],
      ['db.PW', { db: { PW: secret('old-hunter2') } }, { db: {} }],
    ] as [string, Around, Around][]) {
      const { env, redact } = deployed(URL_OF(ref), before, later)
      expect(redact(`no ${env.URL}`), ref).toBe(MASKED)
    }
  })

  it('is hidden when it was a variable of its own', () => {
    const { redact } = deployed({ PW: secret('old-hunter2') }, {}, { web: {} })
    expect(redact('old-hunter2 was refused')).toBe('•••••• was refused')
  })

  it('is not a plain variable of the deployment itself, which the service no longer has', () => {
    const { env, redact } = deployed(
      { HOST: plain('db.internal'), URL: plain('postgres://${{HOST}}/${{shared.NAME}}') },
      { shared: { NAME: plain('shopdb') } },
      { web: {} },
    )
    expect(redact(`no ${env.URL}`)).toBe('no postgres://db.internal/shopdb')
  })

  it('is not the address of a service that was deleted, which is the reason to be read', () => {
    const { env, redact } = deployed(
      { URL: plain('postgres://app:${{db.PW}}@${{db.SPACE_STATION_PRIVATE_DOMAIN}}/shop') },
      { db: { PW: secret('old-hunter2') } },
      { gone: 'db' },
    )
    expect(redact('getaddrinfo ENOTFOUND db.shop.internal')).toBe('getaddrinfo ENOTFOUND db.shop.internal')
    expect(redact(`no ${env.URL}`)).toBe('no postgres://app:••••••@db.shop.internal/shop')
  })
})

describe('where one value ends and the next begins is unclear', () => {
  it('hides all of it when nothing stands between them', () => {
    const { env, redact } = deployed(
      { T: plain('${{shared.A}}${{shared.B}}') },
      { shared: { A: secret('old-aaaa'), B: plain('plainb') } },
      { shared: { A: secret('new-aaaa'), B: plain('plainb') } },
    )
    expect(redact(`t=${env.T}.`)).toBe('t=••••••.')
  })

  it('hides all of it when what stands between them is in a value too', () => {
    for (const [a, b] of [
      ['old-x:y-1', 'other:z'],
      ['old1', 'ol:d2:x'],
    ] as const) {
      const { env, redact } = deployed(
        { T: plain('${{shared.A}}:${{shared.B}}') },
        { shared: { A: secret(a), B: secret(b) } },
        { shared: { A: secret('new-aaaa'), B: secret('new-bbbb') } },
      )
      expect(redact(`t=${env.T}.`), `${a} and ${b}`).toBe('t=••••••.')
    }
  })

  it('hides the secret on its own too', () => {
    const shared = (pw: string) => ({ USER: plain('app'), PW: secret(pw), HOST: plain('db.internal') })
    const { redact } = deployed(
      { URL: plain('postgres://${{shared.USER}}:${{shared.PW}}@${{shared.HOST}}:5432/shop') },
      { shared: shared('p@ss:word@1') },
      { shared: shared('new-swordfish') },
    )
    expect(redact('cannot sign in with p@ss:word@1')).toBe('cannot sign in with ••••••')
    // what stands before it can be in the value before that too
    const at = (pw: string) => ({ HOST: plain('db.internal:5432'), PW: secret(pw) })
    const second = deployed(
      { LOGIN: plain('${{shared.HOST}}:${{shared.PW}}') },
      { shared: at('old-hunter2') },
      { shared: at('new-swordfish') },
    )
    expect(second.redact('cannot sign in with old-hunter2')).toBe('cannot sign in with ••••••')
  })

  it('hides an old secret that begins as the one of today, with the rest of it', () => {
    // the plain one beside it is the same, so nothing but the secret changed: it lost its end, with the @ in it
    const login = (pw: string) => ({ PW: secret(pw), HOST: plain('db.lan') })
    const { env, redact } = deployed(
      { URL: plain('postgres://app:${{shared.PW}}@${{shared.HOST}}') },
      { shared: login('hunter2@2024') },
      { shared: login('hunter2') },
    )
    expect(redact(`no ${env.URL}`)).toBe('no ••••••')
    expect(redact('hunter2@2024 was refused')).toBe('•••••• was refused')

    // or with another secret beside it, which is the same
    const pair = (a: string) => ({ A: secret(a), B: secret('bbbb-1') })
    const second = deployed(
      { T: plain('${{shared.A}}:${{shared.B}}') },
      { shared: pair('aaaa:2024') },
      { shared: pair('aaaa') },
    )
    expect(second.redact('aaaa:2024 was refused')).toBe('•••••• was refused')

    // also when that one changed: only a plain one tells that no secret has to have
    const both = deployed(
      { T: plain('${{shared.A}}:${{shared.B}}') },
      { shared: { A: secret('aaaa-1'), B: secret('2024:bbbb') } },
      { shared: { A: secret('cccc-1'), B: secret('bbbb') } },
    )
    expect(both.redact('2024:bbbb was refused')).toBe('•••••• was refused')
  })

  it('hides a secret that is gone, whatever changed beside it', () => {
    const { env, redact } = deployed(
      { T: plain('${{shared.PW}}${{shared.HOST}}') },
      { shared: { PW: secret('old-hunter2'), HOST: plain('.db.lna') } },
      { shared: { HOST: plain('.db.lan') } },
    )
    expect(redact(`t=${env.T}.`)).toBe('t=••••••.')
  })

  it('cuts no character in half', () => {
    const { env, redact } = deployed(
      { T: plain('${{shared.A}}${{shared.B}}') },
      { shared: { A: secret('🔑🔑🔑'), B: plain('🚀🚀') } },
      { shared: { A: secret('new-aaaa'), B: plain('🚀🚀') } },
    )
    expect(redact(`t=${env.T}.`)).toBe('t=••••••.')
  })

  it('takes no time for long values full of it', () => {
    // the last part stands far before the end: a search that tries every place of the first two never ends
    const long = 'ab'.repeat(8000)
    const { env, redact } = deployed(
      { T: plain('${{shared.A}}a${{shared.B}}b${{shared.C}}c${{shared.D}}') },
      { shared: { A: secret('old-aaaa'), B: plain(long), C: plain(long), D: plain(long) } },
      { shared: { A: secret('new-aaaa'), B: plain(long), C: plain(long), D: plain(long) } },
    )
    expect(redact(`t=${env.T}.`)).toBe('t=••••••.')
  }, 5000)
})

describe('a staged edit', () => {
  const typed = 'exec: "server --password=old-hunter2": no such file'
  const hidden = 'exec: "server --password=••••••": no such file'

  it('that makes a value secret hides it, of another service too, and when it changes it as well', () => {
    const db = { PW: plain('old-hunter2') }
    expect(deployed({}, { db }).redact(typed)).toBe(typed)
    for (const value of ['old-hunter2', 'new-1'])
      expect(deployed({}, { db }, { staged: { db: { PW: secret(value) } } }).redact(typed)).toBe(hidden)
  })

  it('that puts a typed password in a new secret hides it', () => {
    expect(deployed({}, {}, { staged: { web: { PW: secret('old-hunter2') } } }).redact(typed)).toBe(hidden)
  })

  it('that moves a password typed beside a reference to a secret hides the old one', () => {
    const at = (login: string) => plain(`postgres://${login}@\${{db.SPACE_STATION_PRIVATE_DOMAIN}}/x`)
    const web = { URL: at('app:old-hunter2') }
    expect(deployed(web, {}).redact(typed)).toBe(typed)
    const next = { shared: { PW: secret('new-1') }, staged: { web: { URL: at('app:${{shared.PW}}') } } }
    expect(deployed(web, {}, next).redact(typed)).toBe(hidden)
  })

  it('that makes a secret plain still hides it', () => {
    const db = { PW: secret('old-hunter2') }
    expect(deployed({}, { db }, { staged: { db: { PW: plain('old-hunter2') } } }).redact(typed)).toBe(hidden)
  })
})

describe('while nothing changed', () => {
  it('hides the secrets alone, through a shared value too', () => {
    const { env, redact } = deployed(
      { URL: plain('${{shared.URL}}?ssl=1'), T: plain('${{shared.PW}}${{shared.NAME}}') },
      {
        shared: {
          URL: plain('postgres://app:${{shared.PW}}@db:5432/shop'),
          PW: secret('old-hunter2'),
          NAME: plain('shopdb'),
        },
      },
    )
    expect(redact(`no ${env.URL}, ${env.T}`)).toBe(
      'no postgres://app:••••••@db:5432/shop?ssl=1, ••••••shopdb',
    )
  })

  it('hides the secret alone in a shared value that is the same, whatever changed beside it', () => {
    const shared = (mode: string) => ({
      URL: plain('postgres://app:${{shared.PW}}@db'),
      PW: secret('old-hunter2'),
      MODE: plain(mode),
    })
    const { env, redact } = deployed(
      { URL: plain('${{shared.URL}}?sslmode=${{shared.MODE}}') },
      { shared: shared('disable') },
      { shared: shared('require') },
    )
    expect(redact(`no ${env.URL}`)).toBe('no postgres://app:••••••@db?sslmode=disable')

    // a secret too
    const keyed = (key: string) => ({ ...shared('disable'), KEY: secret(key) })
    const second = deployed(
      { URL: plain('${{shared.URL}}?key=${{shared.KEY}}') },
      { shared: keyed('old-swordfish') },
      { shared: keyed('new-swordfish') },
    )
    expect(second.redact(`no ${second.env.URL}`)).toBe('no postgres://app:••••••@db?key=••••••')
  })

  it('hides the secret alone where one value ends unclearly, when only a plain one beside it changed', () => {
    const shared = (name: string) => ({
      URL: plain('postgres://app:${{shared.PW}}@db.lan:5432'),
      PW: secret('old-hunter2'),
      NAME: plain(name),
    })
    const { env, redact } = deployed(
      { URL: plain('${{shared.URL}}/${{shared.NAME}}') },
      { shared: shared('shpo') },
      { shared: shared('shop') },
    )
    // the / between them is in the address too: neither all of it is hidden, nor the "postgres:" before it anywhere
    expect(redact(`postgres: no ${env.URL}`)).toBe('postgres: no postgres://app:••••••@db.lan:5432/shpo')

    // nor is the secret cut in two at the @ in it
    const login = (host: string) => ({
      LOGIN: plain('app:${{shared.PW}}'),
      PW: secret('p@ssw0rd-1234'),
      HOST: plain(host),
    })
    const second = deployed(
      { URL: plain('mqtt://${{shared.LOGIN}}@${{shared.HOST}}') },
      { shared: login('mqtt.lna') },
      { shared: login('mqtt.lan') },
    )
    expect(second.redact('not authorised: app:p@ssw0rd-1234')).toBe('not authorised: app:••••••')
  })

  it('hides nothing of a deployment without secrets, whatever changed around it', () => {
    const { env, redact } = deployed(
      { URL: plain('http://${{shared.HOST}}:${{shared.PORT}}') },
      { shared: { HOST: plain('api.internal'), PORT: plain('8080') } },
      { shared: { HOST: plain('api2.internal'), PORT: plain('8080') } },
    )
    expect(redact(`no ${env.URL}`)).toBe('no http://api.internal:8080')
  })
})
