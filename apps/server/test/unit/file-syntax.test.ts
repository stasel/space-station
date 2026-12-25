import { describe, expect, it } from 'vitest'
import { fileSyntaxProblem, syntaxKindOf } from '#/core/file-syntax.ts'

// The syntax check of the Files page's review (core/file-syntax.ts): which files it reads, and that what it finds
// names a line the editor can show.

describe('the syntax a file’s name promises', () => {
  it('is YAML or JSON by the ending of its name, whatever folder it is in', () => {
    expect(syntaxKindOf('config.yml')).toBe('yaml')
    expect(syntaxKindOf('conf.d/App.YAML')).toBe('yaml')
    expect(syntaxKindOf('settings.json')).toBe('json')
    expect(syntaxKindOf('a.json/default.conf')).toBeNull()
    expect(syntaxKindOf('.env')).toBeNull()
    expect(syntaxKindOf('yml')).toBeNull()
    // not JSON as JSON.parse reads it: comments, one value a line
    expect(syntaxKindOf('tsconfig.jsonc')).toBeNull()
    expect(syntaxKindOf('events.jsonl')).toBeNull()
  })
})

describe('the check of a YAML file', () => {
  const problem = (text: string) => fileSyntaxProblem('config.yml', text)

  it('finds nothing in YAML that reads: several documents, an empty file, comments only', () => {
    expect(problem('server:\n  port: 8080\n  hosts: [a, b]\n')).toBeNull()
    expect(problem('a: 1\n---\nb: 2\n')).toBeNull()
    expect(problem('')).toBeNull()
    expect(problem('# nothing set\n')).toBeNull()
  })

  it('says what is wrong and on which line, without repeating the place', () => {
    expect(problem('a:\n  b: [1, 2\nc: 3\n')).toEqual({
      kind: 'yaml',
      line: 3,
      column: 1,
      message: 'Flow sequence in block collection must be sufficiently indented and end with a ]',
    })
    expect(problem('a: 1\na: 2\n')).toMatchObject({ line: 2, message: 'Map keys must be unique' })
    expect(problem('a:\n\tb: 1\n')).toMatchObject({
      line: 2,
      message: 'Tabs are not allowed as indentation',
    })
    expect(problem('key: "unclosed\n')).toMatchObject({ kind: 'yaml', message: 'Missing closing "quote' })
  })

  it('counts lines over every document of the file', () => {
    expect(problem('a: 1\n---\nb: : :\n')).toMatchObject({ kind: 'yaml', line: 3, column: 4 })
  })
})

describe('the check of a JSON file', () => {
  const problem = (text: string) => fileSyntaxProblem('settings.json', text)

  it('finds nothing in JSON that reads', () => {
    expect(problem('{\n  "a": [1, 2, {"b": null}]\n}\n')).toBeNull()
    expect(problem('  42\n')).toBeNull()
  })

  it('says what is wrong and where, without the excerpt the parser quotes', () => {
    expect(problem('{\n  "a": 1,\n}\n')).toEqual({
      kind: 'json',
      line: 3,
      column: 1,
      message: 'Expected double-quoted property name',
    })
    expect(problem('{"a": 1')).toMatchObject({
      line: 1,
      column: 8,
      message: "Expected ',' or '}' after property value",
    })
    expect(problem('[1, 2,\n 3')).toMatchObject({ line: 2, column: 3 })
  })

  it('names the token when the parser gives no place, and an empty file as what it is', () => {
    expect(problem('{"a": tru}')).toEqual({
      kind: 'json',
      line: null,
      column: null,
      message: "Unexpected token '}'",
    })
    expect(problem('// comment\n{"a": 1}')).toMatchObject({ line: null, message: "Unexpected token '/'" })
    expect(problem('')).toEqual({
      kind: 'json',
      line: null,
      column: null,
      message: 'The file is empty, which is not JSON',
    })
    expect(problem(' \n')).toMatchObject({ message: 'The file is empty, which is not JSON' })
  })
})

describe('other files', () => {
  it('are not checked', () => {
    expect(fileSyntaxProblem('default.conf', 'server {')).toBeNull()
    expect(fileSyntaxProblem('.env', '= = =')).toBeNull()
    expect(fileSyntaxProblem('app.toml', '[[[')).toBeNull()
  })
})
