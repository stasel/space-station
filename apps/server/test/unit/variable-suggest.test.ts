import { BUILTIN_VARIABLES, findReferences } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import {
  applyReference,
  dotenvKeyAt,
  MAX_SUGGESTIONS,
  nameOptions,
  nameUsage,
  type ReferenceSources,
  referenceAt,
  referenceOptions,
} from '../../../web/src/lib/variable-suggest.ts'

// What the environment editor suggests (apps/web/src/lib/variable-suggest.ts): the names for the name field, and the
// completion of a `${{…}}` reference as it is typed in a value, wherever the caret is in it.

const BUILTINS = Object.keys(BUILTIN_VARIABLES)

/** The project of the service `web`: two shared variables, a database, a shop and web itself. */
const SOURCES: ReferenceSources = {
  global: [],
  shared: ['API_URL', 'REGION'],
  services: [
    { slug: 'db', name: 'Postgres', variables: ['POSTGRES_PASSWORD', 'POSTGRES_USER'] },
    { slug: 'shop', name: 'shop', variables: ['SHOP_KEY'] },
    { slug: 'web', name: 'web', variables: ['PORT', 'DATABASE_URL'] },
  ],
  builtins: BUILTINS,
  own: ['PORT'],
  self: 'web',
}

const values = (query: string, src: ReferenceSources = SOURCES) =>
  referenceOptions(query, src).map((o) => o.value)

/** Types `typed` at the caret (`|` in `text`), picks the option `value`, and gives the text with the caret as `|`. */
function pick(text: string, value: string, src: ReferenceSources = SOURCES): string {
  const caret = text.indexOf('|')
  const plain = text.replace('|', '')
  const at = referenceAt(plain, caret)
  if (!at) throw new Error(`no reference at the caret of ${text}`)
  const option = referenceOptions(at.query, src).find((o) => o.value === value)
  if (!option) throw new Error(`${value} is not offered for ${at.query}`)
  const next = applyReference(plain, at, option)
  return `${next.text.slice(0, next.caret)}|${next.text.slice(next.caret)}`
}

describe('referenceAt', () => {
  const at = (text: string) => referenceAt(text.replace('|', ''), text.indexOf('|'))

  it('finds the reference being typed, from its `${{` up to the caret', () => {
    expect(at('${{|')).toEqual({ open: 0, start: 3, end: 3, query: '', closed: false })
    expect(at('postgres://${{sha|')).toEqual({ open: 11, start: 14, end: 17, query: 'sha', closed: false })
    expect(at('${{shop.|')).toMatchObject({ query: 'shop.', start: 3 })
    // spaces after the braces, as the resolver allows them
    expect(at('${{  shared.RE|')).toMatchObject({ query: 'shared.RE', start: 5 })
  })

  it('takes the whole name the caret is in, and sees a `}}` after it', () => {
    expect(at('${{db.PO|STGRES_USER}}/x')).toEqual({
      open: 0,
      start: 3,
      end: 19,
      query: 'db.PO',
      closed: true,
    })
    expect(at('${{db.|  }}')).toMatchObject({ end: 6, closed: true })
    expect(at('${{db.|} x')).toMatchObject({ closed: false })
  })

  it('has none once the reference is closed, or holds what no name can', () => {
    expect(at('${{shared.REGION}}|')).toBeNull()
    expect(at('${{shared.REGION}} and more|')).toBeNull()
    expect(at('${{shared.RE GION|')).toBeNull()
    expect(at('${{shared.\n|')).toBeNull()
    expect(at('$ {{|')).toBeNull()
    expect(at('{{|')).toBeNull()
    expect(at('no reference|')).toBeNull()
  })

  it('picks the reference the caret is in when a value has several', () => {
    const text = 'a=${{db.POSTGRES_USER}} b=${{shared.REGION}} c=${{sh'
    expect(referenceAt(text, text.length)).toMatchObject({ open: 47, query: 'sh', closed: false })
    expect(referenceAt(text, text.indexOf('USER') + 4)).toMatchObject({ open: 2, query: 'db.POSTGRES_USER' })
    expect(referenceAt(text, text.indexOf(' b='))).toBeNull()
    expect(referenceAt(text, text.indexOf('REGION'))).toMatchObject({
      open: 26,
      query: 'shared.',
      closed: true,
    })
  })

  it('keeps a caret past the end of the text at the end', () => {
    expect(referenceAt('${{', 99)).toMatchObject({ query: '', end: 3 })
    expect(referenceAt('${{', -1)).toBeNull()
  })
})

describe('referenceOptions', () => {
  it('offers the scopes first, then the names of the same service with its built-ins', () => {
    expect(values('')).toEqual(['shared.', 'db.', 'shop.', 'PORT', ...BUILTINS])
    // the service itself is no scope: ${{PORT}} says the same as ${{web.PORT}}
    expect(values('')).not.toContain('web.')
    const shared = referenceOptions('', SOURCES)[0]
    expect(shared).toMatchObject({ label: 'shared.', detail: '2 shared variables', kind: 'scope' })
    expect(referenceOptions('', SOURCES)[1]).toMatchObject({ detail: 'Postgres · 2 variables' })
  })

  it('narrows them to what is typed, ignoring case, those starting with it first', () => {
    expect(values('sha')).toEqual(['shared.', 'SPACE_STATION_GIT_SHA'])
    expect(values('sh')).toEqual(['shared.', 'shop.', 'SPACE_STATION_GIT_SHA'])
    expect(values('SPACE_STATION_P')).toEqual([
      'SPACE_STATION_PROJECT',
      'SPACE_STATION_PRIVATE_DOMAIN',
      'SPACE_STATION_PUBLIC_DOMAIN',
    ])
    // held elsewhere in the name: after those starting with it
    expect(values('or')).toEqual(['PORT'])
    expect(values('o')).toEqual(['shop.', 'PORT', ...BUILTINS])
  })

  it("goes on with a scope's names after its dot", () => {
    expect(values('shared.')).toEqual(['shared.API_URL', 'shared.REGION'])
    expect(values('shared.re')).toEqual(['shared.REGION'])
    expect(referenceOptions('shared.re', SOURCES)[0]).toMatchObject({ label: 'REGION', kind: 'variable' })
    expect(values('db.')).toEqual([
      'db.POSTGRES_PASSWORD',
      'db.POSTGRES_USER',
      ...BUILTINS.map((b) => `db.${b}`),
    ])
    expect(values('db.user')).toEqual(['db.POSTGRES_USER'])
    const builtin = referenceOptions('db.SPACE_STATION_PRIVATE', SOURCES)
    expect(builtin).toEqual([
      {
        value: 'db.SPACE_STATION_PRIVATE_DOMAIN',
        label: 'SPACE_STATION_PRIVATE_DOMAIN',
        detail: BUILTIN_VARIABLES.SPACE_STATION_PRIVATE_DOMAIN,
        kind: 'builtin',
      },
    ])
    // the service's own slug still works as a scope
    expect(values('web.P')).toEqual(['web.PORT', ...BUILTINS.map((b) => `web.${b}`)])
  })

  it('takes a dot that names no scope as part of a plain name', () => {
    expect(values('nope.')).toEqual([])
    expect(values('a.', { ...SOURCES, own: ['a.b', 'PORT'] })).toEqual(['a.b'])
  })

  it('in a shared value, offers every service and no built-ins of its own', () => {
    const shared: ReferenceSources = { ...SOURCES, own: ['API_URL', 'REGION'], self: undefined }
    expect(values('', shared)).toEqual(['shared.', 'db.', 'shop.', 'web.', 'API_URL', 'REGION'])
  })

  it('never offers the variable being edited where it would name itself', () => {
    const editing: ReferenceSources = { ...SOURCES, own: ['PORT', 'DATABASE_URL'], editing: ['DATABASE_URL'] }
    expect(values('', editing)).toEqual(['shared.', 'db.', 'shop.', 'PORT', ...BUILTINS])
    expect(values('DATA', editing)).toEqual([])
    // web's own slug names it too; another service's variable of that name is another variable
    expect(values('web.', editing)).toEqual(['web.PORT', ...BUILTINS.map((b) => `web.${b}`)])
    expect(values('db.POSTGRES_USER', { ...SOURCES, editing: ['POSTGRES_USER'] })).toEqual([
      'db.POSTGRES_USER',
    ])
    // in a service's value, `${{shared.REGION}}` names the shared one: REGION=${{shared.REGION}} is the usual way
    expect(values('shared.', { ...SOURCES, editing: ['REGION'] })).toEqual([
      'shared.API_URL',
      'shared.REGION',
    ])
    // renamed: neither its new name nor its old one
    expect(values('', { ...editing, editing: ['DB_URL', 'DATABASE_URL'] })).not.toContain('DATABASE_URL')
  })

  it('in a shared value, leaves the edited variable out of `shared.` as well', () => {
    const shared: ReferenceSources = {
      ...SOURCES,
      own: ['API_URL', 'REGION'],
      self: undefined,
      editing: ['REGION'],
    }
    expect(values('', shared)).toEqual(['shared.', 'db.', 'shop.', 'web.', 'API_URL'])
    expect(referenceOptions('', shared)[0]).toMatchObject({ detail: '1 shared variable' })
    expect(values('shared.', shared)).toEqual(['shared.API_URL'])
    expect(values('shared.RE', shared)).toEqual([])
    // the only shared variable: no `shared.` to go on to
    const only: ReferenceSources = { ...shared, shared: ['REGION'], own: ['REGION'] }
    expect(values('', only)).toEqual(['db.', 'shop.', 'web.'])
  })

  it('offers no `shared.` without shared variables, and no more than MAX_SUGGESTIONS', () => {
    expect(values('', { ...SOURCES, shared: [] })[0]).toBe('db.')
    const many = Array.from({ length: MAX_SUGGESTIONS + 10 }, (_, i) => `NAME_${i}`)
    expect(values('', { ...SOURCES, own: many })).toHaveLength(MAX_SUGGESTIONS)
    expect(values('shared.', { ...SOURCES, shared: many })).toHaveLength(MAX_SUGGESTIONS)
  })

  it('offers `global.` first once there are server-wide variables, and goes on with their names', () => {
    const src = { ...SOURCES, global: ['PGID', 'PUID', 'TZ'] }
    expect(values('', src).slice(0, 2)).toEqual(['global.', 'shared.'])
    expect(referenceOptions('', src)[0]).toMatchObject({ detail: '3 server-wide variables', kind: 'scope' })
    expect(values('global.', src)).toEqual(['global.PGID', 'global.PUID', 'global.TZ'])
    expect(values('global.t', src)).toEqual(['global.TZ'])
    expect(pick('TZ=${{glo|', 'global.', src)).toBe('TZ=${{global.|')
    expect(pick('${{global.T|', 'global.TZ', src)).toBe('${{global.TZ}}|')
  })

  it('in a server-wide value, offers only the other server-wide names', () => {
    const src: ReferenceSources = {
      global: ['DATA', 'TZ', 'UID'],
      shared: [],
      services: [],
      builtins: [],
      own: ['DATA', 'TZ', 'UID'],
      inGlobal: true,
      editing: ['DATA'],
    }
    expect(values('', src)).toEqual(['TZ', 'UID'])
    expect(values('global.', src)).toEqual(['global.TZ', 'global.UID'])
  })
})

describe('applyReference', () => {
  it('puts in a scope and leaves the caret after its dot', () => {
    expect(pick('${{sh|', 'shared.')).toBe('${{shared.|')
    expect(pick('url=${{d| tail', 'db.')).toBe('url=${{db.| tail')
  })

  it('changes only the scope of a name, keeping the rest of it', () => {
    expect(pick('${{d|b.POSTGRES_USER}}', 'db.')).toBe('${{db.|POSTGRES_USER}}')
    // pointing a reference at another service: its variable's name stays, and the reference can then be completed
    const db2: ReferenceSources = {
      ...SOURCES,
      services: [...SOURCES.services, { slug: 'db2', name: 'db2', variables: ['POSTGRES_USER'] }],
    }
    const moved = pick('postgres://${{db2|.POSTGRES_USER}}@host', 'db2.', db2)
    expect(moved).toBe('postgres://${{db2.|POSTGRES_USER}}@host')
    expect(pick(moved, 'db2.POSTGRES_USER', db2)).toBe('postgres://${{db2.POSTGRES_USER}}|@host')
    // a name without a scope gets one: what is typed before the caret is replaced, the rest stays
    expect(pick('${{|DATABASE_URL}}', 'shared.')).toBe('${{shared.|DATABASE_URL}}')
    expect(pick('${{sh|REGION}} x', 'shared.')).toBe('${{shared.|REGION}} x')
  })

  it('closes the reference with `}}` once a variable is picked', () => {
    expect(pick('${{shared.RE|', 'shared.REGION')).toBe('${{shared.REGION}}|')
    expect(pick('postgres://${{db.|@host', 'db.POSTGRES_USER')).toBe('postgres://${{db.POSTGRES_USER}}|@host')
    expect(pick('${{P|', 'PORT')).toBe('${{PORT}}|')
  })

  it('replaces the whole name the caret is in, and adds no second `}}`', () => {
    expect(pick('${{db.PO|STGRES_PASSWORD}}/x', 'db.POSTGRES_USER')).toBe('${{db.POSTGRES_USER}}|/x')
    expect(pick('${{ shared.R| }} x', 'shared.REGION')).toBe('${{ shared.REGION }}| x')
  })

  it('completes one reference among several, leaving the others as they are', () => {
    const done = pick('a=${{db.POSTGRES_USER}} b=${{shared.|} c=${{PORT}}', 'shared.REGION')
    expect(done).toBe('a=${{db.POSTGRES_USER}} b=${{shared.REGION}}|} c=${{PORT}}')
    expect(findReferences(done.replace('|', ''))).toEqual(['db.POSTGRES_USER', 'shared.REGION', 'PORT'])
  })
})

describe('nameOptions', () => {
  const names = [
    { name: 'DATABASE_URL', services: 4, shared: 0 },
    { name: 'PORT', services: 3, shared: 0 },
    { name: 'REGION', services: 0, shared: 2 },
    { name: 'API_KEY', services: 1, shared: 1 },
    { name: 'NODE_ENV', services: 1, shared: 0 },
  ]
  const offered = (text: string, existing: string[] = []) =>
    nameOptions(text, names, existing).map((n) => n.name)

  it('offers the most used names for an empty field, and narrows them as a name is typed', () => {
    expect(offered('')).toEqual(['DATABASE_URL', 'PORT', 'REGION', 'API_KEY', 'NODE_ENV'])
    expect(offered('a')).toEqual(['API_KEY', 'DATABASE_URL'])
    expect(offered('_')).toEqual(['DATABASE_URL', 'API_KEY', 'NODE_ENV'])
    expect(offered('re')).toEqual(['REGION'])
  })

  it('leaves out the names the variables have already, and the name once typed out', () => {
    expect(offered('', ['PORT', 'REGION'])).toEqual(['DATABASE_URL', 'API_KEY', 'NODE_ENV'])
    expect(offered('PORT')).toEqual([])
    expect(nameOptions('a', undefined, [])).toEqual([])
  })

  it('says where a name is used', () => {
    expect(names.map(nameUsage)).toEqual([
      '4 services',
      '3 services',
      'shared in 2 projects',
      '1 service · shared in 1 project',
      '1 service',
    ])
  })
})

describe('dotenvKeyAt', () => {
  /** The key of the entry whose value holds the last `${{` of `text`. */
  const keyAt = (text: string) => dotenvKeyAt(text, text.lastIndexOf('${{'))

  it('finds the variable whose value a reference is typed in', () => {
    expect(keyAt('A=1\nDATABASE_URL=${{')).toBe('DATABASE_URL')
    expect(keyAt('A=1\nURL=postgres://${{db.X}}@${{')).toBe('URL')
    expect(keyAt('export  B = x ${{')).toBe('B')
    // the text after it is not looked at
    expect(dotenvKeyAt('A=${{db.X}}\nB=2', 2)).toBe('A')
  })

  it('finds it in a quoted value that spans lines, closed or not yet', () => {
    expect(keyAt('C="one\ntwo ${{')).toBe('C')
    expect(keyAt("D='one\ntwo ${{")).toBe('D')
    expect(dotenvKeyAt('E="one\n${{x}}"\nF=1', 'E="one\n'.length)).toBe('E')
  })

  it('has none in a comment, a line without `=`, or after a closing quote', () => {
    expect(keyAt('A=1\n# ${{')).toBeUndefined()
    expect(keyAt('A=1 # ${{')).toBeUndefined()
    expect(keyAt('A=1\n${{')).toBeUndefined()
    expect(keyAt('G="x" ${{')).toBeUndefined()
    expect(dotenvKeyAt('', 0)).toBeUndefined()
  })

  it('keeps the raw editor from offering the line its reference is in', () => {
    const text = 'PORT=80\nDATABASE_URL=${{'
    const src: ReferenceSources = {
      ...SOURCES,
      own: ['PORT', 'DATABASE_URL'],
      editing: [dotenvKeyAt(text, text.lastIndexOf('${{'))],
    }
    expect(values('', src)).toEqual(['shared.', 'db.', 'shop.', 'PORT', ...BUILTINS])
  })
})
