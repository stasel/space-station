import { describe, expect, it } from 'vitest'
import { hasReferences, type ResolveScope, resolveServiceEnv, resolveText } from '../src/index.ts'

const scope = (vars: Record<string, string>, slug: string): ResolveScope => ({
  vars,
  builtins: { SPACE_STATION_SERVICE: slug, SPACE_STATION_PROJECT: 'p' },
})

const input = () => ({
  shared: { ZONE: '${{global.TZ}}', DB: '${{db.URL}}', LOCAL: '${{ZONE}}' },
  global: { TZ: 'Europe/Amsterdam', ROOT: '/storage', VERSION: '1.27', TAG: '${{VERSION}}-alpine' },
  services: new Map([
    ['db', scope({ URL: 'postgres://db', PASS: 'pw' }, 'db')],
    ['api', scope({ PORT: '8080', URL: '${{db.URL}}/app', SELF: '${{SELF}}' }, 'api')],
  ]),
})

describe('resolveText', () => {
  it('resolves a text in a service scope as a value of that service', () => {
    const r = resolveText(
      'nginx:${{global.TAG}} ${{PORT}} ${{SPACE_STATION_SERVICE}} ${{shared.ZONE}} ${{db.PASS}}',
      { kind: 'service', slug: 'api' },
      input(),
    )
    expect(r.errors).toEqual([])
    expect(r.value).toBe('nginx:1.27-alpine 8080 api Europe/Amsterdam pw')
    expect([...r.dependsOn.global].sort()).toEqual(['TAG', 'TZ', 'VERSION'])
    expect([...r.dependsOn.shared]).toEqual(['ZONE'])
    expect([...r.dependsOn.services]).toEqual(['db'])
    // every variable read, through the references of the values too
    expect(r.reached).toEqual(
      expect.arrayContaining([
        { scope: 'global', key: 'TAG' },
        { scope: 'global', key: 'VERSION' },
        { scope: 'service', slug: 'api', key: 'PORT' },
        { scope: 'service', slug: 'api', key: 'SPACE_STATION_SERVICE' },
        { scope: 'shared', key: 'ZONE' },
        { scope: 'global', key: 'TZ' },
        { scope: 'service', slug: 'db', key: 'PASS' },
      ]),
    )
    expect(r.reached).toHaveLength(7)
  })

  it('reads a plain name as a shared one in the shared scope, and a server-wide one in the global scope', () => {
    expect(resolveText('${{LOCAL}}', { kind: 'shared' }, input()).value).toBe('Europe/Amsterdam')
    expect(resolveText('${{DB}}', { kind: 'shared' }, input()).reached).toEqual([
      { scope: 'shared', key: 'DB' },
      { scope: 'service', slug: 'db', key: 'URL' },
    ])
    expect(resolveText('${{TAG}}', { kind: 'global' }, input()).value).toBe('1.27-alpine')
    const r = resolveText('${{shared.ZONE}}', { kind: 'global' }, input())
    expect(r.value).toBe('')
    expect(r.errors.map((e) => e.message)).toEqual([
      '${{shared.ZONE}}: a server-wide variable can only reference other server-wide variables',
    ])
  })

  it('reports missing and circular references with the key it is given', () => {
    const r = resolveText(
      '${{global.NOPE}}/${{SELF}}/${{ghost.X}}',
      { kind: 'service', slug: 'api' },
      input(),
      'Image',
    )
    expect(r.value).toBe('//')
    expect(r.errors).toEqual([
      { key: 'Image', message: '${{global.NOPE}} is not defined in server-wide variables' },
      { key: 'Image', message: 'Circular reference: api.SELF → api.SELF' },
      {
        key: 'Image',
        message: '${{ghost.X}}: there is no service named ghost (it may be deleted or staged for deletion)',
      },
    ])
  })

  it('leaves a text without references as it is, and refuses an unknown service scope', () => {
    expect(resolveText('/data', { kind: 'service', slug: 'api' }, input())).toMatchObject({
      value: '/data',
      errors: [],
      reached: [],
    })
    expect(() => resolveText('x', { kind: 'service', slug: 'nope' }, input())).toThrow('Unknown service nope')
    expect(hasReferences('/data/${{ global.X }}')).toBe(true)
    expect(hasReferences('/data/${X}')).toBe(false)
  })

  it('gives resolveServiceEnv the same results as before', () => {
    const r = resolveServiceEnv('api', input())
    expect(r.env).toMatchObject({ PORT: '8080', URL: 'postgres://db/app', SPACE_STATION_SERVICE: 'api' })
    expect(r.errors).toEqual([{ key: 'SELF', message: 'Circular reference: api.SELF → api.SELF' }])
  })
})
