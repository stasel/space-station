import type { FileEntry } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import {
  containerPaths,
  type FolderState,
  fileLanguage,
  folderFor,
  indentOf,
  leaveQuestion,
  mountNote,
  notEditableText,
  onServerCopy,
  pathInContainer,
  renamedPath,
  rowEdited,
  syntaxProblemText,
  treeRows,
  treeStep,
  versionLabel,
} from '../../../web/src/lib/files.ts'
import { filesBlocked, type VolumeRowLike } from '../../../web/src/lib/volumes.ts'

// What the Files page of a volume shows and decides apart from its components (apps/web/src/lib/files.ts), and when
// the Volumes page's Files action is blocked (lib/volumes.ts).

const entry = (name: string, kind: FileEntry['kind'] = 'file'): FileEntry => ({
  name,
  kind,
  size: 10,
  modifiedAt: 0,
  mode: kind === 'folder' ? '755' : '644',
  uid: 0,
  gid: 0,
})
const listed = (entries: FileEntry[], o: { truncated?: boolean; hidden?: number } = {}): FolderState => ({
  status: 'ready',
  entries,
  truncated: o.truncated ?? false,
  hidden: o.hidden ?? 0,
})
/** A row as the tests read it: its path, with `>` per level, `+` for an open folder, and a note in brackets. */
const lines = (rows: ReturnType<typeof treeRows>): string[] =>
  rows.map((r) =>
    r.kind === 'entry'
      ? `${'>'.repeat(r.depth)}${r.path}${r.expanded ? '+' : ''}`
      : `${'>'.repeat(r.depth)}[${r.text}]`,
  )

/** certs (open: README.txt, keys (closed)), logs (open, not listed yet), app.yml. */
const folders = new Map<string, FolderState>([
  ['', listed([entry('certs', 'folder'), entry('logs', 'folder'), entry('app.yml')])],
  ['certs', listed([entry('keys', 'folder'), entry('README.txt')])],
  ['certs/keys', listed([entry('a.pem')])],
  ['logs', { status: 'loading' }],
])
const open = new Set(['certs', 'logs'])
const rows = treeRows(folders, open)

describe('the tree', () => {
  it('lists the entries of each open folder under it, a level deeper', () => {
    expect(lines(rows)).toEqual([
      'certs+',
      '>certs/keys',
      '>certs/README.txt',
      'logs+',
      '>[Loading…]',
      'app.yml',
    ])
    // a folder listed earlier and closed since shows nothing of what it holds
    expect(lines(treeRows(folders, new Set(['certs/keys'])))).toEqual(['certs', 'logs', 'app.yml'])
  })

  it('says what there is to say of a folder in a note: empty, not listed, names left out, cut short', () => {
    expect(lines(treeRows(new Map([['', listed([])]]), new Set()))).toEqual(['[This volume is empty]'])
    expect(lines(treeRows(new Map(), new Set()))).toEqual(['[Loading…]'])
    const failed = treeRows(new Map([['', { status: 'error', message: 'Docker is not running' }]]), new Set())
    expect(failed).toEqual([
      { kind: 'note', path: '', depth: 0, text: 'Docker is not running', tone: 'danger', retry: true },
    ])
    const inside = new Map<string, FolderState>([
      ['', listed([entry('a', 'folder'), entry('b', 'folder'), entry('c', 'folder')])],
      ['a', listed([])],
      ['b', listed([], { hidden: 1 })],
      ['c', listed([entry('x'), entry('y')], { truncated: true, hidden: 2 })],
    ])
    expect(lines(treeRows(inside, new Set(['a', 'b', 'c'])))).toEqual([
      'a+',
      '>[Empty]',
      'b+',
      // not "Empty": something is there
      '>[1 entry has a name that cannot be shown]',
      'c+',
      '>c/x',
      '>c/y',
      '>[2 entries have names that cannot be shown]',
      '>[Only the first 2 entries are listed]',
    ])
  })

  it('moves over the entries with Up, Down, Home and End, past the notes', () => {
    expect(treeStep(rows, 'certs', 'ArrowDown')).toEqual({ focus: 'certs/keys' })
    // the note under logs is no row to stop at
    expect(treeStep(rows, 'logs', 'ArrowDown')).toEqual({ focus: 'app.yml' })
    expect(treeStep(rows, 'app.yml', 'ArrowUp')).toEqual({ focus: 'logs' })
    expect(treeStep(rows, 'app.yml', 'ArrowDown')).toBeNull()
    expect(treeStep(rows, 'certs', 'ArrowUp')).toBeNull()
    expect(treeStep(rows, 'certs/README.txt', 'Home')).toEqual({ focus: 'certs' })
    expect(treeStep(rows, 'certs', 'End')).toEqual({ focus: 'app.yml' })
    expect(treeStep(rows, 'app.yml', 'End')).toBeNull()
    // a row that is gone (its folder closed under it): the first one takes over
    expect(treeStep(rows, 'gone.txt', 'ArrowDown')).toEqual({ focus: 'certs' })
  })

  it('opens and closes folders with Right and Left, and steps in and out of them', () => {
    expect(treeStep(rows, 'certs/keys', 'ArrowRight')).toEqual({ toggle: 'certs/keys' })
    expect(treeStep(rows, 'certs', 'ArrowRight')).toEqual({ focus: 'certs/keys' })
    // open, with nothing listed under it yet: nowhere to step to
    expect(treeStep(rows, 'logs', 'ArrowRight')).toBeNull()
    expect(treeStep(rows, 'app.yml', 'ArrowRight')).toBeNull()
    expect(treeStep(rows, 'certs', 'ArrowLeft')).toEqual({ toggle: 'certs' })
    expect(treeStep(rows, 'certs/keys', 'ArrowLeft')).toEqual({ focus: 'certs' })
    expect(treeStep(rows, 'certs/README.txt', 'ArrowLeft')).toEqual({ focus: 'certs' })
    expect(treeStep(rows, 'app.yml', 'ArrowLeft')).toBeNull()
  })

  it('puts a new file into the folder in use: the row itself, or the folder it is in', () => {
    expect(folderFor(rows, null)).toBe('')
    expect(folderFor(rows, 'certs')).toBe('certs')
    expect(folderFor(rows, 'certs/README.txt')).toBe('certs')
    expect(folderFor(rows, 'app.yml')).toBe('')
    // not listed any more
    expect(folderFor(rows, 'gone/file.txt')).toBe('')
  })

  it('follows a rename to the paths in what was renamed, and to no other', () => {
    expect(renamedPath('conf/app.yml', 'conf/app.yml', 'conf/app.yaml')).toBe('conf/app.yaml')
    expect(renamedPath('conf/sub/app.yml', 'conf', 'config')).toBe('config/sub/app.yml')
    // a name that only starts the same is another folder
    expect(renamedPath('conf.d/app.yml', 'conf', 'config')).toBe('conf.d/app.yml')
    expect(renamedPath('other.yml', 'conf', 'config')).toBe('other.yml')
  })
})

describe('where a file is in a container', () => {
  const whole = { target: '/etc/nginx/conf.d', readOnly: false, from: '' }
  const certs = { target: '/certs/', readOnly: true, from: 'certs' }

  it('is the mount path and the path in the volume, or in the folder that is mounted', () => {
    expect(pathInContainer(whole, 'default.conf')).toBe('/etc/nginx/conf.d/default.conf')
    expect(pathInContainer(whole, 'sites/a.conf')).toBe('/etc/nginx/conf.d/sites/a.conf')
    expect(pathInContainer({ ...whole, target: '/' }, 'default.conf')).toBe('/default.conf')
    expect(pathInContainer(certs, 'certs/site/key.pem')).toBe('/certs/site/key.pem')
    // the mounted folder itself
    expect(pathInContainer(certs, 'certs')).toBe('/certs')
    expect(pathInContainer({ ...certs, target: '/' }, 'certs')).toBe('/')
    // not in the folder this mount has, also when its name starts the same
    expect(pathInContainer(certs, 'default.conf')).toBeNull()
    expect(pathInContainer(certs, 'certs-old/key.pem')).toBeNull()
  })

  it('lists each service once per path, with whether its mount is read-only', () => {
    const services = [
      { label: 'shop/web', mounts: [whole, { ...whole }, certs] },
      { label: 'shop/worker', mounts: [{ target: '/config', readOnly: true, from: '' }] },
      { label: 'shop/idle', mounts: [] },
    ]
    expect(containerPaths(services, 'certs/key.pem')).toEqual([
      { label: 'shop/web', path: '/etc/nginx/conf.d/certs/key.pem', readOnly: false },
      { label: 'shop/web', path: '/certs/key.pem', readOnly: true },
      { label: 'shop/worker', path: '/config/certs/key.pem', readOnly: true },
    ])
    expect(containerPaths([], 'a')).toEqual([])
  })

  it('notes what is particular about a mount', () => {
    expect(mountNote(whole)).toBe('')
    expect(mountNote({ ...whole, readOnly: true })).toBe(' (read-only)')
    expect(mountNote(certs)).toBe(' (the folder certs, read-only)')
  })
})

describe('the editor', () => {
  it('colours a file by its name', () => {
    expect(fileLanguage('config.yml')).toBe('yaml')
    expect(fileLanguage('conf.d/App.YAML')).toBe('yaml')
    expect(fileLanguage('settings.json')).toBe('json')
    expect(fileLanguage('Cargo.toml')).toBe('toml')
    expect(fileLanguage('php.ini')).toBe('properties')
    expect(fileLanguage('my.cnf')).toBe('properties')
    expect(fileLanguage('.env')).toBe('properties')
    expect(fileLanguage('.env.production')).toBe('properties')
    expect(fileLanguage('entrypoint.sh')).toBe('shell')
    expect(fileLanguage('server.xml')).toBe('xml')
    expect(fileLanguage('README')).toBeNull()
    expect(fileLanguage('notes.txt', 'server {')).toBeNull()
  })

  it('tells an nginx .conf from a key = value one by its text, and a script by its first line', () => {
    expect(fileLanguage('default.conf', 'server {\n    listen 80;\n}\n')).toBe('nginx')
    expect(fileLanguage('site.conf', '# static\nlocation /assets/ {\n  expires 1d;\n}\n')).toBe('nginx')
    expect(fileLanguage('nginx.conf', '')).toBe('nginx')
    expect(fileLanguage('redis.conf', 'maxmemory 2mb\nappendonly yes\n')).toBe('properties')
    // a value with a brace is no block
    expect(fileLanguage('app.conf', 'server = {a}\n')).toBe('properties')
    expect(fileLanguage('run', '#!/bin/sh\nexec app\n')).toBe('shell')
    expect(fileLanguage('run', '#!/usr/bin/env bash\n')).toBe('shell')
    expect(fileLanguage('run', '#!/usr/bin/python3\n')).toBeNull()
  })

  it('indents with what the file indents with', () => {
    expect(indentOf('a:\n  b:\n    c: 1\n')).toBe('  ')
    expect(indentOf('server {\n    listen 80;\n        deep;\n}\n')).toBe('    ')
    expect(indentOf('a {\n\tb;\n}\n')).toBe('\t')
    expect(indentOf('a = 1\nb = 2\n')).toBe('  ')
    expect(indentOf('')).toBe('  ')
    // a comment block's single space and a line of spaces say nothing
    expect(indentOf('/*\n * note\n */\n      \nx {\n   y;\n}\n')).toBe('   ')
    expect(indentOf(`a\n${' '.repeat(12)}b\n`)).toBe('  ')
  })

  it('says why a file does not open', () => {
    expect(notEditableText('too-large', 1_900_000)).toBe(
      'This file is 1.8 MB. The editor opens text files of up to 512 KB.',
    )
    expect(notEditableText('binary', 10)).toBe('This is not a text file.')
    expect(notEditableText('folder', 0)).toBe('This is a folder.')
    expect(notEditableText('other', 0)).toBe('This is not a regular file.')
  })
})

describe("the server's copy of the open file", () => {
  const at = (o: Partial<Parameters<typeof onServerCopy>[0]>) =>
    onServerCopy({ base: 'A', server: 'A', sameText: false, dirty: false, ...o })

  it('is left alone while it is what the editor counts as saved', () => {
    expect(at({})).toBe('none')
    expect(at({ dirty: true })).toBe('none')
  })

  it('is loaded when the editor has no edits, and announced when it has', () => {
    expect(at({ server: 'B' })).toBe('reload')
    expect(at({ server: 'B', dirty: true })).toBe('conflict')
  })

  it('only moves what counts as saved when it holds the text in the editor', () => {
    expect(at({ server: 'B', sameText: true, dirty: true })).toBe('rebase')
  })

  it('is loaded again, without edits, when it goes back to what a save replaced', () => {
    // the file as it was before the editor's own save, written by something else since: a change like any other
    expect(at({ base: 'B', server: 'A' })).toBe('reload')
    expect(at({ base: 'B', server: 'A', dirty: true })).toBe('conflict')
  })
})

describe('the editor says', () => {
  it('where the text does not read as its kind, in the parser’s words', () => {
    expect(
      syntaxProblemText({ kind: 'yaml', line: 8, column: 16, message: 'Nested mappings are not allowed' }),
    ).toBe('Does not read as YAML at line 8, column 16: Nested mappings are not allowed')
    expect(syntaxProblemText({ kind: 'json', line: 3, column: null, message: 'Unexpected token }' })).toBe(
      'Does not read as JSON at line 3: Unexpected token }',
    )
    expect(syntaxProblemText({ kind: 'json', line: null, column: null, message: 'The file is empty' })).toBe(
      'Does not read as JSON: The file is empty',
    )
  })

  it('names a version by who wrote it', () => {
    expect(versionLabel({ kind: 'saved', actor: 'admin' })).toBe('Saved by admin')
    expect(versionLabel({ kind: 'found', actor: '' })).toBe('Written outside Space station')
  })
})

describe('unsaved edits', () => {
  const edited = new Set(['app.yml', 'conf.d/sites/a.conf'])
  const file = (path: string) => rowEdited(edited, { path, folder: false, expanded: false })
  const folder = (path: string, expanded = false) => rowEdited(edited, { path, folder: true, expanded })

  it('mark the file that has them', () => {
    expect(file('app.yml')).toBe(true)
    expect(file('conf.d/sites/a.conf')).toBe(true)
    expect(file('app.yml.bak')).toBe(false)
    expect(file('conf.d/sites/b.conf')).toBe(false)
  })

  it('mark a closed folder with such a file anywhere in it, and no open one: its files show their own', () => {
    expect(folder('conf.d')).toBe(true)
    expect(folder('conf.d/sites')).toBe(true)
    expect(folder('conf.d', true)).toBe(false)
    // a name that only starts alike holds none of them
    expect(folder('conf')).toBe(false)
    expect(folder('conf.d/site')).toBe(false)
    expect(folder('certs')).toBe(false)
    expect(rowEdited(new Set(), { path: 'conf.d', folder: true, expanded: false })).toBe(false)
  })

  it('are asked about once when the page is left, by the names of their files', () => {
    expect(leaveQuestion(['conf.d/default.conf'])).toEqual({
      title: 'Discard your edits to default.conf?',
      text: 'They are not saved. Leaving the page throws them away.',
    })
    expect(leaveQuestion(['app.yml', 'conf.d/a.conf'])).toEqual({
      title: 'Discard your edits to 2 files?',
      text: 'app.yml and a.conf have edits that are not saved. Leaving the page throws them away.',
    })
    expect(leaveQuestion(['a', 'b', 'c'])).toMatchObject({
      text: 'a, b and c have edits that are not saved. Leaving the page throws them away.',
    })
    // the first few by name, the rest counted
    expect(leaveQuestion(['a', 'b', 'c', 'd', 'e'])).toEqual({
      title: 'Discard your edits to 5 files?',
      text: 'a, b, c and 2 more have edits that are not saved. Leaving the page throws them away.',
    })
  })
})

describe("the Volumes page's Files action", () => {
  const row = (o: Partial<VolumeRowLike> = {}): VolumeRowLike => ({
    volume: 'conf',
    dockerName: 'space-station_conf',
    state: 'ready',
    hasFolder: true,
    users: [],
    ...o,
  })

  it('opens a volume with a folder Docker can mount', () => {
    expect(filesBlocked(row())).toBeNull()
    // the folder is there and its Docker volume is not (yet, or any more): the files are the folder's
    expect(filesBlocked(row({ state: 'folder-only' }))).toBeNull()
  })

  it('says why there is nothing to open', () => {
    expect(filesBlocked(row({ state: 'pending', hasFolder: false }))).toBe(
      'No files yet: its folder is created on deploy',
    )
    expect(filesBlocked(row({ state: 'missing-folder', hasFolder: false }))).toBe(
      'Its folder is missing: there are no files to open',
    )
    expect(filesBlocked(row({ state: 'elsewhere', hasFolder: false }))).toBe(
      'It has no folder: there are no files to open',
    )
  })

  it('waits for the storage check: the helper reads the folder by the path Docker sees', () => {
    expect(filesBlocked(row(), 'Docker cannot see the volumes folder')).toBe(
      'Files need the storage check to pass: see the message above',
    )
    // what is wrong with the volume itself comes first
    expect(filesBlocked(row({ state: 'pending', hasFolder: false }), 'Docker cannot see it')).toBe(
      'No files yet: its folder is created on deploy',
    )
  })
})
