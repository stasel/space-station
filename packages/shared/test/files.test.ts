import { describe, expect, it } from 'vitest'
import {
  decodeFileText,
  encodeFileText,
  FILE_EDIT_MAX,
  FILE_NAME_MAX,
  FILE_PATH_MAX,
  fileAncestors,
  fileBaseName,
  fileInVolumeSchema,
  fileNameProblem,
  fileParent,
  filePathProblem,
  filePathSchema,
  isInFilePath,
  joinFilePath,
  joinLineEndings,
  listNames,
  sortFileEntries,
  splitLineEndings,
} from '../src/index.ts'

// The rules of a path inside a volume (files.ts), which the Files page and files.* share: what a name may be, how a
// path is taken apart, what the editor opens as text and how a save writes it back as it was found.

describe('fileNameProblem', () => {
  it('takes any name a folder can hold, dot files included', () => {
    for (const name of ['default.conf', '.env', '..data', 'My notes (2).txt', 'ünïcode.yml', 'a'.repeat(255)])
      expect(fileNameProblem(name), name).toBeNull()
  })

  it('says what is wrong with the others', () => {
    expect(fileNameProblem('')).toBe('Enter a name')
    expect(fileNameProblem('.')).toBe('. is not a name')
    expect(fileNameProblem('..')).toBe('.. is not a name')
    expect(fileNameProblem('a/b')).toBe('A name cannot contain /')
    expect(fileNameProblem('a\nb')).toBe('A name cannot contain control characters')
    expect(fileNameProblem('a\0b')).toBe('A name cannot contain control characters')
    expect(fileNameProblem('a\u007fb')).toBe('A name cannot contain control characters')
    expect(FILE_NAME_MAX).toBe(255)
    expect(fileNameProblem('a'.repeat(256))).toBe('Use at most 255 bytes')
    // counted in bytes, as the file system does: 128 two-byte letters are 256 bytes
    expect(fileNameProblem('é'.repeat(127))).toBeNull()
    expect(fileNameProblem('é'.repeat(128))).toBe('Use at most 255 bytes')
  })
})

describe('filePathProblem', () => {
  it('takes relative paths of names; the empty path is the folder itself', () => {
    for (const path of ['', 'a', 'conf.d/default.conf', '.git/config', 'a/..b/c'])
      expect(filePathProblem(path), path).toBeNull()
  })

  it('refuses a path that could leave the folder by how it is written', () => {
    expect(filePathProblem('..')).toBe('.. is not a name')
    expect(filePathProblem('a/../b')).toBe('.. is not a name')
    expect(filePathProblem('a/./b')).toBe('. is not a name')
    for (const path of ['/etc/passwd', 'a/', 'a//b', '/'])
      expect(filePathProblem(path), path).toBe('A path cannot start or end with /, or contain //')
    expect(filePathProblem('a\0/b')).toBe('A name cannot contain control characters')
    expect(FILE_PATH_MAX).toBe(1024)
    expect(filePathProblem(`${'a/'.repeat(512)}b`)).toBe('Use at most 1024 characters')
  })

  it('is what the schemas check, and a named path is never the folder', () => {
    expect(filePathSchema.safeParse('').success).toBe(true)
    expect(filePathSchema.safeParse('a/b').success).toBe(true)
    expect(filePathSchema.safeParse('a/../b').success).toBe(false)
    expect(fileInVolumeSchema.safeParse('').success).toBe(false)
    expect(fileInVolumeSchema.safeParse('a').success).toBe(true)
    const bad = filePathSchema.safeParse('../x')
    expect(bad.success ? '' : bad.error.issues[0]?.message).toBe('.. is not a name')
  })
})

describe('taking a path apart', () => {
  it('joins, and finds the folder and the last name', () => {
    expect(joinFilePath('', 'a.yml')).toBe('a.yml')
    expect(joinFilePath('conf.d', 'a.yml')).toBe('conf.d/a.yml')
    expect(fileParent('a.yml')).toBe('')
    expect(fileParent('conf.d/sub/a.yml')).toBe('conf.d/sub')
    expect(fileBaseName('a.yml')).toBe('a.yml')
    expect(fileBaseName('conf.d/sub/a.yml')).toBe('a.yml')
    expect(fileAncestors('a.yml')).toEqual([])
    expect(fileAncestors('a/b/c.yml')).toEqual(['a', 'a/b'])
  })

  it('tells what is inside a folder, by names and not by letters', () => {
    expect(isInFilePath('a/b', 'a')).toBe(true)
    expect(isInFilePath('a', 'a')).toBe(true)
    expect(isInFilePath('ab', 'a')).toBe(false)
    expect(isInFilePath('a', 'a/b')).toBe(false)
    expect(isInFilePath('anything/at/all', '')).toBe(true)
  })
})

describe('sortFileEntries', () => {
  it('lists folders first, then names as people read them', () => {
    const names = (list: { name: string; kind: 'file' | 'folder' | 'link' | 'other' }[]) =>
      sortFileEntries(list).map((e) => e.name)
    expect(
      names([
        { name: 'data10.yml', kind: 'file' },
        { name: 'zz', kind: 'folder' },
        { name: 'Readme', kind: 'file' },
        { name: 'data2.yml', kind: 'file' },
        { name: 'conf.d', kind: 'folder' },
        { name: 'alias', kind: 'link' },
      ]),
    ).toEqual(['conf.d', 'zz', 'alias', 'data2.yml', 'data10.yml', 'Readme'])
    // two names that differ only in case keep one order
    expect(
      names([
        { name: 'b', kind: 'file' },
        { name: 'B', kind: 'file' },
      ]),
    ).toEqual(['B', 'b'])
  })
})

// the host's, not the language's: this package is type-checked without a host's types (see src/files.ts)
declare const TextEncoder: new () => { encode(text: string): Uint8Array }

describe('decodeFileText and encodeFileText', () => {
  const bytes = (...b: number[]) => Uint8Array.from(b)
  const utf8 = (s: string) => new TextEncoder().encode(s)

  it('opens UTF-8 text, an empty file too', () => {
    expect(decodeFileText(utf8('a: 1\n'))).toEqual({ text: 'a: 1\n', bom: false })
    expect(decodeFileText(utf8('héllo ☃'))).toEqual({ text: 'héllo ☃', bom: false })
    expect(decodeFileText(bytes())).toEqual({ text: '', bom: false })
  })

  it('opens nothing that is not text: a NUL byte, or bytes that are no UTF-8', () => {
    expect(decodeFileText(bytes(0x61, 0x00, 0x62))).toBeNull()
    expect(decodeFileText(bytes(0xff, 0xfe, 0x61))).toBeNull()
    // Latin-1 "é": one byte that UTF-8 never ends a text with
    expect(decodeFileText(bytes(0x63, 0x61, 0x66, 0xe9))).toBeNull()
  })

  it('takes a byte order mark off the text and writes it back', () => {
    const file = bytes(0xef, 0xbb, 0xbf, 0x61, 0x0a)
    const text = decodeFileText(file)
    expect(text).toEqual({ text: 'a\n', bom: true })
    expect(encodeFileText({ text: 'a\n', bom: true })).toEqual(file)
    expect(encodeFileText({ text: 'a\n', bom: false })).toEqual(bytes(0x61, 0x0a))
    // a file that is only the mark
    expect(decodeFileText(bytes(0xef, 0xbb, 0xbf))).toEqual({ text: '', bom: true })
  })

  it('writes back the bytes it read', () => {
    for (const s of ['', 'a', 'a\nb\n', 'tab\there', 'ünïcode ☃ 🚀']) {
      const read = decodeFileText(utf8(s))
      expect(read && encodeFileText(read)).toEqual(utf8(s))
    }
    expect(FILE_EDIT_MAX).toBe(512 * 1024)
  })
})

describe('line endings', () => {
  it('gives the editor line feeds and remembers CRLF', () => {
    expect(splitLineEndings('a\nb\n')).toEqual({ text: 'a\nb\n', eol: 'lf' })
    expect(splitLineEndings('a\r\nb\r\n')).toEqual({ text: 'a\nb\n', eol: 'crlf' })
    expect(splitLineEndings('no break')).toEqual({ text: 'no break', eol: 'lf' })
    expect(splitLineEndings('')).toEqual({ text: '', eol: 'lf' })
  })

  it('reads a file that mixes both as line feeds', () => {
    expect(splitLineEndings('a\r\nb\nc\r\n')).toEqual({ text: 'a\nb\nc\n', eol: 'lf' })
  })

  it('writes the text back as the file ended its lines', () => {
    for (const s of ['a\r\nb\r\n', 'a\nb\n', 'one line', '\r\n']) {
      const { text, eol } = splitLineEndings(s)
      expect(joinLineEndings(text, eol)).toBe(s)
    }
    // a lone carriage return is a character of its line, not a line ending
    expect(splitLineEndings('a\rb\n')).toEqual({ text: 'a\rb\n', eol: 'lf' })
  })
})

describe('listNames', () => {
  it('lists names as a sentence does', () => {
    expect(listNames([])).toBe('')
    expect(listNames(['shop/web'])).toBe('shop/web')
    expect(listNames(['shop/web', 'shop/worker'])).toBe('shop/web and shop/worker')
    expect(listNames(['a', 'b', 'c', 'd'])).toBe('a, b, c and d')
  })
})
