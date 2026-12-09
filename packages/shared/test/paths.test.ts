import { describe, expect, it } from 'vitest'
import { ABS_PATH_MAX, absPathProblem, bindMountSchema, cleanAbsPath, isInFolder } from '../src/index.ts'

// The rules of an absolute path on the server (paths.ts): what the host folder field looks up and the server lists
// (hostFolders.list), and how both clean a path, so the browser's question and the server's answer name the same one.

describe('absPathProblem', () => {
  it('takes an absolute path without NUL or .., at most 1024 characters', () => {
    expect(ABS_PATH_MAX).toBe(1024)
    expect(absPathProblem('/')).toBeNull()
    expect(absPathProblem('/srv/media files')).toBeNull()
    expect(absPathProblem('srv')).toBe('Use an absolute path starting with /')
    expect(absPathProblem('~/media')).toBe('Use an absolute path starting with /')
    expect(absPathProblem('')).toBe('Use an absolute path starting with /')
    expect(absPathProblem('/srv/\0x')).toBe('A path cannot contain a NUL character')
    expect(absPathProblem('/srv/../etc')).toBe('Path may not contain ..')
    expect(absPathProblem('/srv/..')).toBe('Path may not contain ..')
    expect(absPathProblem(`/${'a'.repeat(1023)}`)).toBeNull()
    expect(absPathProblem(`/${'a'.repeat(1024)}`)).toBe('Use at most 1024 characters')
    // a name that only starts with two dots is a name
    expect(absPathProblem('/srv/..data')).toBeNull()
  })

  it("agrees with the spec's rule for a mount's source", () => {
    const sourceOk = (source: string) =>
      bindMountSchema.safeParse({ type: 'bind', source, target: '/data' }).success
    for (const path of [
      '/',
      '/srv/media',
      '/srv/..data',
      'srv',
      '/srv/../etc',
      '/a\0b',
      `/${'a'.repeat(1024)}`,
    ])
      expect(absPathProblem(path) === null, path).toBe(sourceOk(path))
  })
})

describe('cleanAbsPath', () => {
  it('drops empty and . segments and a trailing slash, as Docker does, and keeps /', () => {
    expect(cleanAbsPath('/')).toBe('/')
    expect(cleanAbsPath('//')).toBe('/')
    expect(cleanAbsPath('/.')).toBe('/')
    expect(cleanAbsPath('/srv/')).toBe('/srv')
    expect(cleanAbsPath('/srv/media/.')).toBe('/srv/media')
    expect(cleanAbsPath('//srv//./media/')).toBe('/srv/media')
    expect(cleanAbsPath('/srv/media files/')).toBe('/srv/media files')
    expect(cleanAbsPath('/srv/..data/')).toBe('/srv/..data')
  })
})

describe('isInFolder', () => {
  it('is the folder itself or a path inside it, both cleaned, never a sibling whose name only starts the same', () => {
    expect(isInFolder('/srv/data/volumes/pg', '/srv/data/volumes/pg')).toBe(true)
    expect(isInFolder('/srv/data/volumes/pg/', '/srv/data/volumes/pg')).toBe(true)
    expect(isInFolder('//srv/data/volumes/pg/./base', '/srv/data/volumes/pg/')).toBe(true)
    expect(isInFolder('/srv/data/volumes/pg-old', '/srv/data/volumes/pg')).toBe(false)
    expect(isInFolder('/srv/data/volumes', '/srv/data/volumes/pg')).toBe(false)
    expect(isInFolder('/srv', '/')).toBe(true)
  })
})
