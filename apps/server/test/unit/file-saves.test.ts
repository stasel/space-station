import { FILE_EDIT_MAX } from '@space-station/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { keepVersion, listVersions, versionContent } from '#/core/file-history.ts'
import { listAudit } from '#/db/audit.ts'
import { sha256Of, VolumeFileError } from '#/docker/volume-files.ts'
import { type FilesApp, filesApp, HOST_DATA_DIR, mounting } from './file-fakes.ts'

// Changes to a volume's files as the Files page makes them (engine/file-saves.ts), without Docker: the files are in
// memory (file-fakes.ts). A save's history and audit entry, what it refuses, that it restarts nothing, one change of
// a volume at a time, and the services a volume's page names. The Docker suite (test/docker/file-saves.test.ts) runs
// it against a real volume.

const open: FilesApp[] = []
afterEach(async () => {
  for (const s of open.splice(0)) await s.close()
})

const OLD = 'listen 80;\n'
const NEW = 'listen 8080;\n'

/** The volume `conf` with a default.conf, mounted by shop/web, which is online. */
function setup() {
  const s = filesApp()
  open.push(s)
  const web = s.service('web', { spec: mounting(['conf']) })
  s.files.put('conf', 'default.conf', OLD)
  /** Saves `text` over what the file holds now, unless `expect` says what the editor opened. */
  const save = (text: string, o: { path?: string; expect?: string } = {}) => {
    const path = o.path ?? 'default.conf'
    return s.saves.save({
      volume: 'conf',
      path,
      bytes: Buffer.from(text),
      expect: o.expect ?? sha256Of(s.files.files.get(`conf:${path}`) ?? Buffer.alloc(0)),
      ...s.by,
    })
  }
  const history = (path = 'default.conf') => listVersions(s.app, 'conf', path)
  const kinds = (path?: string) => history(path).map((v) => v.kind)
  const audited = () => listAudit(s.db, 20).map((a) => [a.actor, a.action, a.target, a.detail])
  return { ...s, web, save, history, kinds, audited }
}

describe('a save', () => {
  it('writes the file, keeps what it replaced and what it wrote, and audits sizes, never content', async () => {
    const s = setup()
    const saved = await s.save(NEW)
    expect(saved).toEqual({
      path: 'default.conf',
      sha256: sha256Of(Buffer.from(NEW)),
      stat: expect.objectContaining({ kind: 'file', size: 13 }),
    })
    expect(s.files.text('conf', 'default.conf')).toBe(NEW)

    const [written, before] = s.history()
    expect(written).toMatchObject({ kind: 'saved', actor: 'admin', size: 13 })
    expect(before).toMatchObject({ kind: 'found', actor: '', size: 11 })
    expect(versionContent(s.app, 'conf', 'default.conf', before?.id ?? 0)?.bytes.toString()).toBe(OLD)
    expect(versionContent(s.app, 'conf', 'default.conf', written?.id ?? 0)?.bytes.toString()).toBe(NEW)

    expect(listAudit(s.db, 20)).toMatchObject([
      {
        actor: 'admin',
        action: 'file.save',
        target: 'conf:default.conf',
        detail: '11 to 13 bytes',
        ip: '10.0.0.9',
      },
    ])
    expect(JSON.stringify(listAudit(s.db, 20))).not.toContain('8080')
    // the pages are told of the file, once: nothing else follows a save
    expect(s.changes).toEqual([{ kind: 'files', volume: 'conf' }])
  })

  it('keeps what the file held again only when something else wrote it since', async () => {
    const s = setup()
    await s.save(NEW)
    await s.save('listen 9090;\n')
    // the second save replaced a version the history has
    expect(s.kinds()).toEqual(['saved', 'saved', 'found'])
    s.files.put('conf', 'default.conf', 'written in a shell\n')
    await s.save('listen 1;\n')
    expect(s.kinds()).toEqual(['saved', 'found', 'saved', 'saved', 'found'])
    expect(s.history()[1]).toMatchObject({ kind: 'found', size: 19 })
  })

  it('keeps nothing of an empty file: a file just made has its first save as its first version', async () => {
    const s = setup()
    await s.saves.createFile({ volume: 'conf', path: 'new.conf', ...s.by })
    await s.save('gzip on;\n', { path: 'new.conf' })
    expect(s.kinds('new.conf')).toEqual(['saved'])
    // and one emptied outside Space station since: the save before it is the newest there is to go back to
    s.files.put('conf', 'new.conf', '')
    await s.save('gzip off;\n', { path: 'new.conf' })
    expect(s.kinds('new.conf')).toEqual(['saved', 'saved'])
  })

  it('is refused when the file is not what the editor opened, and nothing is written or kept', async () => {
    const s = setup()
    await expect(s.save(NEW, { expect: 'f'.repeat(64) })).rejects.toMatchObject({
      code: 'changed',
      message: 'default.conf changed on the server since it was opened',
    })
    expect(s.files.text('conf', 'default.conf')).toBe(OLD)
    expect(s.history()).toEqual([])
    expect(s.audited()).toEqual([])
  })

  it('is refused for what the editor does not save', async () => {
    const s = setup()
    await expect(s.save(OLD)).rejects.toMatchObject({
      code: 'refused',
      message: 'default.conf holds this text already',
    })
    await expect(s.save('x'.repeat(FILE_EDIT_MAX + 1))).rejects.toMatchObject({
      code: 'refused',
      message: 'A file the editor saves is at most 512 KB',
    })
    s.files.put('conf', 'blob.bin', Buffer.from([0xff, 0xfe, 0x00, 0x01]))
    await expect(s.save('text', { path: 'blob.bin' })).rejects.toMatchObject({
      code: 'refused',
      message: 'blob.bin is not a text file the editor can save',
    })
    s.files.put('conf', 'certs/site.pem', 'pem')
    await expect(s.save('text', { path: 'certs' })).rejects.toMatchObject({ code: 'wrong-kind' })
    await expect(s.save('text', { path: 'nope.conf' })).rejects.toMatchObject({ code: 'not-found' })
    expect(s.files.writes).toEqual([])
    expect(s.audited()).toEqual([])
  })

  it('that fails keeps the content it was about to replace in the history, and says so when the file is damaged', async () => {
    const s = setup()
    s.files.failWrite = new VolumeFileError('failed', 'No space left on device')
    await expect(s.save(NEW)).rejects.toMatchObject({ code: 'failed', message: 'No space left on device' })
    expect(s.kinds()).toEqual(['found'])
    expect(s.audited()).toEqual([])

    s.files.failWrite = new VolumeFileError('damaged', 'default.conf could not be written')
    await expect(s.save(NEW)).rejects.toMatchObject({
      code: 'damaged',
      message:
        'default.conf could not be written. What it held before the save is the newest version in its history',
    })
    // the copy from the first try is still the newest: no second one
    expect(s.kinds()).toEqual(['found'])
  })

  it('waits for the change of the volume before it, and not for one of another volume', async () => {
    const s = setup()
    s.files.put('conf', 'gzip.conf', 'gzip on;\n')
    s.files.put('data', 'notes.txt', 'a\n')
    // the first save's write is held until the test lets it go
    let letGo = () => {}
    const holding = new Promise<void>((done) => {
      letGo = done
    })
    const write = s.files.write.bind(s.files)
    let first = true
    s.files.write = async (...args) => {
      if (first) {
        first = false
        await holding
      }
      return write(...args)
    }
    const done: string[] = []
    const one = s.save(NEW).then(() => done.push('default.conf'))
    const two = s.save('gzip off;\n', { path: 'gzip.conf' }).then(() => done.push('gzip.conf'))
    await s.saves.save({
      volume: 'data',
      path: 'notes.txt',
      bytes: Buffer.from('b\n'),
      expect: sha256Of(Buffer.from('a\n')),
      ...s.by,
    })
    expect(s.files.text('data', 'notes.txt')).toBe('b\n')
    expect(done).toEqual([])
    expect(s.files.text('conf', 'gzip.conf')).toBe('gzip on;\n')

    letGo()
    await Promise.all([one, two])
    expect(done).toEqual(['default.conf', 'gzip.conf'])
    expect(s.files.text('conf', 'gzip.conf')).toBe('gzip off;\n')
  })
})

describe('new, rename and delete', () => {
  it('make an empty file and a folder, and audit them', async () => {
    const s = setup()
    await s.saves.createFile({ volume: 'conf', path: 'new.conf', ...s.by })
    await s.saves.createFolder({ volume: 'conf', path: 'sites', ...s.by })
    await s.saves.createFile({ volume: 'conf', path: 'sites/a.conf', ...s.by })
    expect(s.files.text('conf', 'new.conf')).toBe('')
    expect(s.files.text('conf', 'sites/a.conf')).toBe('')
    expect(s.audited()).toEqual([
      ['admin', 'file.create', 'conf:sites/a.conf', ''],
      ['admin', 'file.create', 'conf:sites', 'a folder'],
      ['admin', 'file.create', 'conf:new.conf', ''],
    ])
    await expect(s.saves.createFile({ volume: 'conf', path: 'new.conf', ...s.by })).rejects.toMatchObject({
      code: 'exists',
    })
    await expect(
      s.saves.createFile({ volume: 'conf', path: 'nowhere/a.conf', ...s.by }),
    ).rejects.toMatchObject({ code: 'not-found' })
  })

  it('give a new file no history of an earlier one of its name', async () => {
    const s = setup()
    // a file deleted in a shell: its history is still there when its name is used again
    keepVersion(s.app, {
      volume: 'conf',
      path: 'new.conf',
      kind: 'saved',
      actor: 'admin',
      bytes: Buffer.from('old'),
      sha256: sha256Of(Buffer.from('old')),
    })
    await s.saves.createFile({ volume: 'conf', path: 'new.conf', ...s.by })
    expect(s.history('new.conf')).toEqual([])
  })

  it('move a history with its file, and with the folder the file is in', async () => {
    const s = setup()
    await s.save(NEW)
    await s.saves.rename({ volume: 'conf', from: 'default.conf', to: 'site.conf', ...s.by })
    expect(s.files.text('conf', 'site.conf')).toBe(NEW)
    expect(s.kinds('default.conf')).toEqual([])
    expect(s.kinds('site.conf')).toEqual(['saved', 'found'])

    await s.saves.createFolder({ volume: 'conf', path: 'sites', ...s.by })
    await s.saves.rename({ volume: 'conf', from: 'site.conf', to: 'sites/site.conf', ...s.by })
    await s.saves.rename({ volume: 'conf', from: 'sites', to: 'conf.d', ...s.by })
    expect(s.files.text('conf', 'conf.d/site.conf')).toBe(NEW)
    expect(s.kinds('conf.d/site.conf')).toEqual(['saved', 'found'])
    expect(s.audited()[0]).toEqual(['admin', 'file.rename', 'conf:sites', 'to conf.d'])
  })

  it('delete a folder with what it holds and the histories of its files, and say how much went', async () => {
    const s = setup()
    s.files.put('conf', 'sites/a.conf', 'a\n')
    s.files.put('conf', 'sites/old/b.conf', 'b\n')
    await s.save('a2\n', { path: 'sites/a.conf' })
    await s.saves.remove({ volume: 'conf', path: 'sites', ...s.by })
    expect(s.files.text('conf', 'sites/a.conf')).toBeNull()
    expect(s.kinds('sites/a.conf')).toEqual([])
    expect(s.audited()[0]).toEqual(['admin', 'file.delete', 'conf:sites', 'with 3 files and folders in it'])

    await s.save(NEW)
    await s.saves.remove({ volume: 'conf', path: 'default.conf', ...s.by })
    expect(s.kinds()).toEqual([])
    expect(s.audited()[0]).toEqual(['admin', 'file.delete', 'conf:default.conf', ''])
  })
})

describe('the services of a volume', () => {
  it('are named once each, with where their container has it', async () => {
    const s = setup()
    const certs = `${HOST_DATA_DIR}/volumes/conf/certs`
    s.service('proxy', { spec: mounting([], [certs, '/srv/elsewhere']) })
    s.service('both', { spec: mounting(['conf', 'data'], [`${HOST_DATA_DIR}/volumes/conf`]) })
    s.service('other', { spec: mounting(['data']) })
    const services = await s.saves.services('conf')
    expect(services.map((x) => [x.label, x.mounts])).toEqual([
      ['shop/web', [{ target: '/conf', readOnly: false, from: '' }]],
      [
        'shop/both',
        [
          { target: '/conf', readOnly: false, from: '' },
          { target: '/host0', readOnly: true, from: '' },
        ],
      ],
      // a host folder mount of a folder in the volume: its files are the volume's
      ['shop/proxy', [{ target: '/host0', readOnly: true, from: 'certs' }]],
    ])
    expect(services[0]).toMatchObject({
      serviceId: s.web,
      projectId: 'prj_shop',
      projectSlug: 'shop',
      serviceSlug: 'web',
      status: 'online',
    })
    expect(await s.saves.services('nothing')).toEqual([])
  })

  it('tell a service by its status, and where it will have the volume while its container has not got it', async () => {
    const s = setup()
    const of = async (slug: string) => (await s.saves.services('conf')).find((x) => x.serviceSlug === slug)
    const here = [{ target: '/conf', readOnly: false, from: '' }]
    s.engine.statuses.set(s.web, 'crashed')
    expect(await of('web')).toMatchObject({ status: 'crashed', mounts: here })

    // never deployed, staged only, or applied and not live yet: by its settings
    s.service('fresh', { spec: mounting(['conf']), live: null })
    s.service('staged', { spec: mounting([]), draft: mounting(['conf']) })
    s.service('applied', { spec: mounting(['conf']), live: mounting([]) })
    for (const slug of ['fresh', 'staged', 'applied']) expect((await of(slug))?.mounts).toEqual(here)

    // a deployment that cannot be read does not take the service off the page
    s.db.run(`UPDATE deployments SET spec = '{broken' WHERE service_id = :id`, { id: s.web })
    expect((await of('web'))?.mounts).toEqual(here)
  })
})
