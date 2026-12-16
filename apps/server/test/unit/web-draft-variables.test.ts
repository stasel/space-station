import { describe, expect, it } from 'vitest'
import {
  closeRaw,
  type DraftVariable,
  draftText,
  draftVariablesToCreate,
  editRaw,
  emptyVariablesDraft,
  openRaw,
  rawProblem,
  removeDraft,
  upsertDraft,
  type VariablesDraft,
  variableKeyProblem,
} from '../../../web/src/lib/draft-variables.ts'

const v = (key: string, value: string, flags: Partial<DraftVariable> = {}): DraftVariable => ({
  key,
  value,
  secret: false,
  buildArg: false,
  ...flags,
})

describe('the New service dialog’s variables', () => {
  it('shows every value in the raw view, secrets included', () => {
    const draft: VariablesDraft = {
      variables: [v('TZ', 'Europe/Amsterdam'), v('DB_PASSWORD', 'p@ss word', { secret: true })],
      raw: null,
    }
    const opened = openRaw(draft)
    expect(opened.raw?.text).toBe("TZ=Europe/Amsterdam\nDB_PASSWORD='p@ss word'\n")
    expect(opened.variables).toBe(draft.variables)
    // opening it again keeps the text typed so far
    expect(openRaw(editRaw(opened, 'A=1')).raw?.text).toBe('A=1')
  })

  it('applies every text that parses as it is typed', () => {
    let d = openRaw(emptyVariablesDraft)
    d = editRaw(d, 'GREETING=hello\nAPI_TOKEN=s3cret')
    expect(d.variables).toEqual([v('GREETING', 'hello'), v('API_TOKEN', 's3cret', { secret: true })])
    expect(rawProblem(d)).toBeNull()

    // a line without = does not parse: the last variables that did stay, and the text is kept as typed
    d = editRaw(d, 'GREETING=hello\nAPI_TOKEN=s3cret\nBROKEN')
    expect(d.variables.map((x) => x.key)).toEqual(['GREETING', 'API_TOKEN'])
    expect(d.raw?.text).toBe('GREETING=hello\nAPI_TOKEN=s3cret\nBROKEN')
    expect(rawProblem(d)).toMatch(/^Variables, line 3: /)
    // so the table cannot take its place until it is fixed
    expect(closeRaw(d)).toBe(d)

    d = editRaw(d, 'GREETING=hello\nAPI_TOKEN=s3cret\nFIXED=1')
    expect(d.variables.map((x) => x.key)).toEqual(['GREETING', 'API_TOKEN', 'FIXED'])
    const table = closeRaw(d)
    expect(table.raw).toBeNull()
    expect(table.variables).toBe(d.variables)
    expect(rawProblem(table)).toBeNull()
  })

  it('makes a name new since the raw view opened a secret when it looks like one; the others keep their flags', () => {
    const draft: VariablesDraft = {
      variables: [
        // made plain in its dialog on purpose: the pattern does not turn it back
        v('PUBLIC_KEY', 'ssh-ed25519 AAAA'),
        v('NODE_ENV', 'production', { buildArg: true }),
        v('LABEL', 'x', { secret: true }),
      ],
      raw: null,
    }
    let d = openRaw(draft)
    d = editRaw(d, `${d.raw?.text}NPM_TOKEN=abc\nPORT=8080\n`)
    expect(d.variables).toEqual([
      v('PUBLIC_KEY', 'ssh-ed25519 AAAA'),
      v('NODE_ENV', 'production', { buildArg: true }),
      v('LABEL', 'x', { secret: true }),
      v('NPM_TOKEN', 'abc', { secret: true }),
      v('PORT', '8080'),
    ])
    // typed one key at a time, each name is judged on its own, not on the one it was a moment before
    d = editRaw(d, 'PUBLIC_KEY=ssh-ed25519 AAAA\nPORT_TOKEN=1')
    expect(d.variables).toEqual([v('PUBLIC_KEY', 'ssh-ed25519 AAAA'), v('PORT_TOKEN', '1', { secret: true })])
  })

  it('adds, renames and removes rows of the table', () => {
    let d = upsertDraft(emptyVariablesDraft, v('A', '1'))
    d = upsertDraft(d, v('B', '2', { secret: true }))
    d = upsertDraft(d, { ...v('C', '3'), previousKey: 'A' })
    expect(d.variables.map((x) => x.key)).toEqual(['C', 'B'])
    expect(() => upsertDraft(d, { ...v('B', '9'), previousKey: 'C' })).toThrow('B already exists')
    d = upsertDraft(d, v('B', 'two', { secret: true }))
    expect(d.variables).toEqual([v('C', '3'), v('B', 'two', { secret: true })])
    expect(removeDraft(d, 'C').variables).toEqual([v('B', 'two', { secret: true })])
  })

  it('checks names as the server does', () => {
    expect(variableKeyProblem('discovery.type')).toBeNull()
    expect(variableKeyProblem('1ABC')).toMatch(/^Start with a letter/)
    expect(variableKeyProblem('__proto__')).toBe('__proto__ is a reserved name')
    expect(variableKeyProblem(`A${'B'.repeat(255)}`)).toBe('Use at most 255 characters')
  })

  it('sends a build arg only for a source that is built', () => {
    const d: VariablesDraft = { variables: [v('NODE_ENV', 'production', { buildArg: true })], raw: null }
    expect(draftVariablesToCreate(d, true)).toEqual([
      { key: 'NODE_ENV', value: 'production', secret: false, buildArg: true },
    ])
    expect(draftVariablesToCreate(d, false)).toEqual([
      { key: 'NODE_ENV', value: 'production', secret: false },
    ])
    expect(draftText([])).toBe('')
  })
})
