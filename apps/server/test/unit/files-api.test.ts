import { FILE_EDIT_MAX } from '@space-station/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { listAudit } from '#/db/audit.ts'
import { sha256Of } from '#/docker/volume-files.ts'
import { appRouter } from '#/trpc/router.ts'
import { type FilesApp, filesApp, mounting } from './file-fakes.ts'

// The Files page's API (trpc/routers/files.ts) without Docker, over files kept in memory (file-fakes.ts): what a
// file opens as, how a refusal reaches the page (NOT_FOUND, CONFLICT, BAD_REQUEST), which paths are taken at all,
// and that every change is audited by its path and never by its content.

const open: FilesApp[] = []
afterEach(async () => {
  for (const s of open.splice(0)) await s.close()
})

const YAML = 'server:\n  port: 8080\n'

function setup() {
  const s = filesApp()
  open.push(s)
  const web = s.service('web', { spec: mounting(['conf']) })
  const sha = s.files.put('conf', 'config.yml', YAML)
  s.files.put('conf', 'certs/site.pem', 'pem\n')
  return { ...s, web, sha, files: s.files, api: s.api.files }
}

describe('files.list and files.read', () => {
  it('list a folder, the volume’s own by the empty path', async () => {
    const s = setup()
    const root = await s.api.list({ volume: 'conf', path: '' })
    expect(root).toMatchObject({ path: '', truncated: false, hidden: 0 })
    expect(root.entries.map((e) => [e.name, e.kind])).toEqual([
      ['certs', 'folder'],
      ['config.yml', 'file'],
    ])
    expect((await s.api.list({ volume: 'conf', path: 'certs' })).entries.map((e) => e.name)).toEqual([
      'site.pem',
    ])
    await expect(s.api.list({ volume: 'conf', path: 'gone' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('open a text file with what a save needs: its text, its SHA-256, its syntax, its versions', async () => {
    const s = setup()
    expect(await s.api.read({ volume: 'conf', path: 'config.yml' })).toEqual({
      path: 'config.yml',
      stat: { kind: 'file', size: YAML.length, modifiedAt: 1_700_000_000_000, mode: '644', uid: 0, gid: 0 },
      text: { text: YAML, bom: false },
      sha256: s.sha,
      why: null,
      syntax: 'yaml',
      versions: 0,
    })
    expect(await s.api.read({ volume: 'conf', path: 'certs/site.pem' })).toMatchObject({
      text: { text: 'pem\n', bom: false },
      syntax: null,
    })
    await s.api.save({ volume: 'conf', path: 'config.yml', text: 'a: 1\n', expect: s.sha })
    expect(await s.api.read({ volume: 'conf', path: 'config.yml' })).toMatchObject({
      text: { text: 'a: 1\n' },
      versions: 2,
    })
  })

  it('say why the editor does not open the rest', async () => {
    const s = setup()
    s.files.put('conf', 'blob.bin', Buffer.from([0x89, 0x50, 0x00, 0xff]))
    s.files.put('conf', 'latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9]))
    s.files.put('conf', 'big.log', Buffer.alloc(FILE_EDIT_MAX + 1, 0x61))
    const why = async (path: string) => {
      const r = await s.api.read({ volume: 'conf', path })
      expect(r.text).toBeNull()
      expect(r.sha256).toBeNull()
      expect(r.versions).toBe(0)
      return r.why
    }
    expect(await why('blob.bin')).toBe('binary')
    // bytes that are no UTF-8 would not be written back as they are
    expect(await why('latin1.txt')).toBe('binary')
    expect(await why('big.log')).toBe('too-large')
    expect(await why('certs')).toBe('folder')
    await expect(s.api.read({ volume: 'conf', path: 'gone.yml' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'gone.yml is not there any more',
    })
  })

  it('take a byte order mark off the text and a save puts it back', async () => {
    const s = setup()
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a = 1\r\n')])
    s.files.put('conf', 'win.ini', bytes)
    const opened = await s.api.read({ volume: 'conf', path: 'win.ini' })
    expect(opened.text).toEqual({ text: 'a = 1\r\n', bom: true })
    await s.api.save({
      volume: 'conf',
      path: 'win.ini',
      text: 'a = 2\r\n',
      bom: true,
      expect: opened.sha256 ?? '',
    })
    expect(s.files.files.get('conf:win.ini')).toEqual(
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a = 2\r\n')]),
    )
  })

  it('take only a path that stays inside the volume, and a volume by its name', async () => {
    const s = setup()
    for (const path of [
      '../master.key',
      '/etc/passwd',
      'certs/../../x',
      'a//b',
      'certs/',
      './config.yml',
      'a\nb',
    ])
      await expect(s.api.read({ volume: 'conf', path })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(s.api.list({ volume: 'conf', path: '..' })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(s.api.read({ volume: 'conf', path: '' })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(s.api.list({ volume: '../conf', path: '' })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(s.api.list({ volume: 'Conf', path: '' })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('are for a signed-in user only', async () => {
    const s = setup()
    const anonymous = appRouter.createCaller({
      app: s.app,
      user: null,
      token: null,
      ip: '10.0.0.9',
      userAgent: 'test',
      secure: false,
      reply: {} as never,
    } as never).files
    await expect(anonymous.list({ volume: 'conf', path: '' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(anonymous.read({ volume: 'conf', path: 'config.yml' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })
    await expect(
      anonymous.save({ volume: 'conf', path: 'config.yml', text: 'x', expect: s.sha }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(s.files.text('conf', 'config.yml')).toBe(YAML)
  })
})

describe('files.save', () => {
  it('writes the text and audits the path and the sizes, with who asked and from where', async () => {
    const s = setup()
    const saved = await s.api.save({
      volume: 'conf',
      path: 'config.yml',
      text: 'secret: hunter2\n',
      expect: s.sha,
    })
    expect(saved).toEqual({
      path: 'config.yml',
      sha256: sha256Of(Buffer.from('secret: hunter2\n')),
      stat: expect.objectContaining({ kind: 'file', size: 16 }),
    })
    expect(s.files.text('conf', 'config.yml')).toBe('secret: hunter2\n')
    const log = listAudit(s.db, 10)
    expect(log).toMatchObject([
      {
        actor: 'admin',
        action: 'file.save',
        target: 'conf:config.yml',
        detail: `${YAML.length} to 16 bytes`,
        ip: '10.0.0.9',
      },
    ])
    expect(JSON.stringify(log)).not.toContain('hunter2')
  })

  it('answers CONFLICT when the file is not what the editor opened, and BAD_REQUEST for a save of nothing', async () => {
    const s = setup()
    s.files.put('conf', 'config.yml', 'changed: in a shell\n')
    await expect(
      s.api.save({ volume: 'conf', path: 'config.yml', text: 'mine: 1\n', expect: s.sha }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'config.yml changed on the server since it was opened',
    })
    expect(s.files.text('conf', 'config.yml')).toBe('changed: in a shell\n')
    const now = sha256Of(Buffer.from('changed: in a shell\n'))
    await expect(
      s.api.save({ volume: 'conf', path: 'config.yml', text: 'changed: in a shell\n', expect: now }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'config.yml holds this text already' })
    await expect(
      s.api.save({ volume: 'conf', path: 'gone.yml', text: 'a: 1\n', expect: now }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      s.api.save({ volume: 'conf', path: 'config.yml', text: 'a: 1\n', expect: 'not-a-sha' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(
      s.api.save({ volume: 'conf', path: 'config.yml', text: 'x'.repeat(FILE_EDIT_MAX + 1), expect: now }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('takes nothing but the file: a save restarts no service, whatever it is sent', async () => {
    const s = setup()
    // what an older page would still send is not an input any more: left out, never acted on
    const saved = await s.api.save({
      volume: 'conf',
      path: 'config.yml',
      text: 'a: 1\n',
      expect: s.sha,
      ...({ restart: [s.web] } as object),
    })
    expect(Object.keys(saved).sort()).toEqual(['path', 'sha256', 'stat'])
    expect(s.changes).toEqual([{ kind: 'files', volume: 'conf' }])
    expect(Object.keys(s.api).sort()).not.toContain('watch')
  })
})

describe('files.check', () => {
  it('says where YAML and JSON do not read, and nothing of other files', async () => {
    const s = setup()
    expect(await s.api.check({ path: 'config.yml', text: YAML })).toBeNull()
    expect(await s.api.check({ path: 'config.yml', text: 'a:\n  b: [1, 2\nc: 3\n' })).toMatchObject({
      kind: 'yaml',
      line: 3,
    })
    expect(await s.api.check({ path: 'settings.json', text: '{\n  "a": 1,\n}\n' })).toMatchObject({
      kind: 'json',
      line: 3,
    })
    expect(await s.api.check({ path: 'default.conf', text: 'server {' })).toBeNull()
  })
})

describe('new, rename, delete', () => {
  it('make, move and remove files and folders, each audited', async () => {
    const s = setup()
    await s.api.createFolder({ volume: 'conf', path: 'sites' })
    await s.api.createFile({ volume: 'conf', path: 'sites/a.conf' })
    await s.api.rename({ volume: 'conf', from: 'sites/a.conf', to: 'sites/b.conf' })
    expect(await s.api.count({ volume: 'conf', path: 'sites' })).toEqual({ entries: 1, more: false })
    expect(await s.api.count({ volume: 'conf', path: 'config.yml' })).toEqual({ entries: 0, more: false })
    await s.api.remove({ volume: 'conf', path: 'sites' })
    expect((await s.api.list({ volume: 'conf', path: '' })).entries.map((e) => e.name)).toEqual([
      'certs',
      'config.yml',
    ])
    expect(listAudit(s.db, 10).map((a) => [a.action, a.target, a.detail])).toEqual([
      ['file.delete', 'conf:sites', 'with 1 files and folders in it'],
      ['file.rename', 'conf:sites/a.conf', 'to sites/b.conf'],
      ['file.create', 'conf:sites/a.conf', ''],
      ['file.create', 'conf:sites', 'a folder'],
    ])
  })

  it('refuse what cannot be: a name in use, a folder into itself, something that is gone', async () => {
    const s = setup()
    await expect(s.api.createFile({ volume: 'conf', path: 'config.yml' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'config.yml exists already',
    })
    await expect(s.api.createFolder({ volume: 'conf', path: 'certs' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })
    await expect(
      s.api.rename({ volume: 'conf', from: 'config.yml', to: 'config.yml' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'That is its name already' })
    await expect(s.api.rename({ volume: 'conf', from: 'certs', to: 'certs/old' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'A folder cannot be moved into itself',
    })
    await expect(
      s.api.rename({ volume: 'conf', from: 'config.yml', to: 'certs/site.pem' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'certs/site.pem exists already' })
    await expect(s.api.rename({ volume: 'conf', from: 'gone', to: 'here' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await expect(s.api.remove({ volume: 'conf', path: 'gone' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(s.api.remove({ volume: 'conf', path: '' })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(listAudit(s.db, 10)).toEqual([])
  })
})

describe('files.history and files.version', () => {
  it('list a file’s versions, newest first, and give the text of one', async () => {
    const s = setup()
    await s.api.save({ volume: 'conf', path: 'config.yml', text: 'a: 1\n', expect: s.sha })
    const history = await s.api.history({ volume: 'conf', path: 'config.yml' })
    expect(history.map((v) => [v.kind, v.actor, v.size])).toEqual([
      ['saved', 'admin', 5],
      ['found', '', YAML.length],
    ])
    const found = history[1]?.id ?? 0
    expect(await s.api.version({ volume: 'conf', path: 'config.yml', id: found })).toMatchObject({
      version: { id: found, kind: 'found', sha256: s.sha },
      text: { text: YAML, bom: false },
    })
    expect(await s.api.history({ volume: 'conf', path: 'certs/site.pem' })).toEqual([])
  })

  it('give a version only to the file it is of', async () => {
    const s = setup()
    await s.api.save({ volume: 'conf', path: 'config.yml', text: 'a: 1\n', expect: s.sha })
    const [newest] = await s.api.history({ volume: 'conf', path: 'config.yml' })
    const id = newest?.id ?? 0
    const gone = { code: 'NOT_FOUND', message: 'This version is not in the history any more' }
    await expect(s.api.version({ volume: 'conf', path: 'certs/site.pem', id })).rejects.toMatchObject(gone)
    await expect(s.api.version({ volume: 'other', path: 'config.yml', id })).rejects.toMatchObject(gone)
    await expect(s.api.version({ volume: 'conf', path: 'config.yml', id: id + 100 })).rejects.toMatchObject(
      gone,
    )
  })
})

describe('files.services', () => {
  it('names the services that use the volume, for the page’s header', async () => {
    const s = setup()
    expect(await s.api.services({ volume: 'conf' })).toEqual([
      {
        serviceId: s.web,
        projectId: 'prj_shop',
        projectSlug: 'shop',
        serviceSlug: 'web',
        label: 'shop/web',
        status: 'online',
        mounts: [{ target: '/conf', readOnly: false, from: '' }],
      },
    ])
    expect(await s.api.services({ volume: 'unused' })).toEqual([])
  })
})
