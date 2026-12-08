import { describe, expect, it } from 'vitest'
import {
  ENV_KEY_MAX,
  envKeySchema,
  parseDotenv,
  type ResolveScope,
  resolveServiceEnv,
  VARIABLE_VALUE_MAX,
  variablesSchema,
} from '../src/index.ts'

describe('variable limits in the .env parser', () => {
  it('accepts names and values up to the limits', () => {
    const name = `K${'x'.repeat(ENV_KEY_MAX - 1)}`
    const { entries, errors } = parseDotenv(`${name}=1\nBIG=${'a'.repeat(VARIABLE_VALUE_MAX)}\n`)
    expect(errors).toEqual([])
    expect(entries.map((e) => e.key)).toEqual([name, 'BIG'])
  })

  it('reports an over-long name on its line', () => {
    const { entries, errors } = parseDotenv(`OK=1\n${'K'.repeat(ENV_KEY_MAX + 1)}=x\nAFTER=2\n`)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.line).toBe(2)
    expect(errors[0]?.message).toMatch(/longer than 255 characters/)
    expect(entries.map((e) => e.key)).toEqual(['OK', 'AFTER'])
  })

  it('reports an over-long value on the line where it starts, and keeps counting lines after it', () => {
    const big = `${'a'.repeat(VARIABLE_VALUE_MAX)}\nb`
    const { entries, errors } = parseDotenv(`OK=1\nBIG="${big}"\nAFTER=2\nBAD\n`)
    expect(errors.map((e) => [e.line, e.message])).toEqual([
      [2, 'Value of BIG is longer than 65,536 characters'],
      [5, 'Expected KEY=value'],
    ])
    expect(entries.map((e) => e.key)).toEqual(['OK', 'AFTER'])
  })

  it('reports a 70,000-character unquoted value', () => {
    const { errors } = parseDotenv(`BIG=${'a'.repeat(70_000)}`)
    expect(errors).toEqual([{ line: 1, message: 'Value of BIG is longer than 65,536 characters' }])
  })

  it('rejects __proto__ as a name', () => {
    const { entries, errors } = parseDotenv('__proto__=x\nA=1')
    expect(errors).toEqual([{ line: 1, message: '__proto__ is a reserved name' }])
    expect(entries).toEqual([{ key: 'A', value: '1' }])
  })

  it('accepts long CJK values below the limit', () => {
    const cjk = '漢'.repeat(20_000)
    const { entries, errors } = parseDotenv(`CJK=${cjk}`)
    expect(errors).toEqual([])
    expect(entries[0]?.value).toBe(cjk)
  })
})

describe('variable name schema', () => {
  it('rejects __proto__ and names over 255 characters', () => {
    expect(envKeySchema.safeParse('__proto__').success).toBe(false)
    expect(envKeySchema.safeParse(`K${'x'.repeat(ENV_KEY_MAX)}`).success).toBe(false)
    expect(envKeySchema.safeParse(`K${'x'.repeat(ENV_KEY_MAX - 1)}`).success).toBe(true)
    expect(envKeySchema.safeParse('constructor').success).toBe(true)
  })

  it('limits values by their plain-text length', () => {
    const ok = variablesSchema.safeParse({ A: { value: 'a'.repeat(VARIABLE_VALUE_MAX) } })
    const tooLong = variablesSchema.safeParse({ A: { value: 'a'.repeat(VARIABLE_VALUE_MAX + 1) } })
    expect(ok.success).toBe(true)
    expect(tooLong.success).toBe(false)
  })
})

describe('references named after Object.prototype members', () => {
  const scope = (vars: Record<string, string>): ResolveScope => ({
    vars,
    builtins: { SPACE_STATION_SERVICE: 'x' },
  })

  it('report a missing reference instead of throwing', () => {
    const services = new Map([
      [
        'api',
        scope({
          A: 'Hello ${{ constructor }}',
          B: '${{shared.toString}}',
          C: '${{db.hasOwnProperty}}',
          D: '${{__proto__}}',
          E: '${{shared.S}}',
        }),
      ],
      ['db', scope({ USER: 'app' })],
    ])
    const shared = { S: '${{ valueOf }}' }
    const r = resolveServiceEnv('api', { shared, services })
    expect(r.errors).toEqual([
      { key: 'A', message: '${{constructor}} is not defined in this service' },
      { key: 'B', message: '${{shared.toString}} is not defined in shared variables' },
      { key: 'C', message: '${{db.hasOwnProperty}} is not defined in service db' },
      { key: 'D', message: '${{__proto__}} is not defined in this service' },
      { key: 'E', message: '${{shared.valueOf}} is not defined in shared variables' },
    ])
    expect(r.env).toMatchObject({ A: 'Hello ', B: '', C: '', D: '', E: '' })
  })

  it('still resolve variables that really have such a name', () => {
    const services = new Map([
      ['api', scope({ constructor: 'c', A: '${{constructor}}-${{shared.toString}}' })],
    ])
    const r = resolveServiceEnv('api', { shared: { toString: 's' }, services })
    expect(r.errors).toEqual([])
    expect(r.env.A).toBe('c-s')
  })
})
