import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PROBE_IMAGE } from '#/core/naming.ts'
import { instanceFilter } from '#/docker/labels.ts'
import { ensureImage } from '#/engine/images.ts'
import { bootPanel, type Harness } from './harness.ts'

// The host folder field's suggestions (hostFolders.list) against the local Docker, on a temp folder that Docker sees
// at the same path (Docker Desktop shares the temp dir by default): sub-folders through a read-only helper, a missing
// path that the lookup leaves missing, a file that is not listed, and a long list that is cut.

let h: Harness
let root = ''

beforeAll(async () => {
  h = await bootPanel()
  await ensureImage(h.panel.app.docker.get().docker, PROBE_IMAGE)
  // links resolved: on macOS the temp dir is a link (/var → /private/var), which Docker does not follow there
  root = realpathSync(mkdtempSync(join(tmpdir(), 'panel-hostfolders-')))
  for (const name of ['media', 'My Files', 'line\nbreak', 'data10', 'data2']) mkdirSync(join(root, name))
  writeFileSync(join(root, 'notes.txt'), 'a file, not a folder')
  mkdirSync(join(root, 'many'))
  for (let i = 0; i < 520; i++) mkdirSync(join(root, 'many', `d${String(i).padStart(3, '0')}`))
})

afterAll(async () => {
  if (root) rmSync(root, { recursive: true, force: true })
  await h?.close()
})

describe('hostFolders.list', () => {
  it('lists the sub-folders of a folder, sorted, and leaves out files', async () => {
    const r = await h.api.hostFolders.list.query({ path: `${root}/` })
    expect(r).toEqual({
      path: root,
      state: 'folder',
      exists: true,
      folders: ['data2', 'data10', 'line\nbreak', 'many', 'media', 'My Files'],
      truncated: false,
      problem: null,
    })
  })

  it('answers exists: false for a missing path, which is still missing afterwards', async () => {
    const missing = join(root, 'nope', 'deeper')
    const r = await h.api.hostFolders.list.query({ path: missing })
    expect(r).toMatchObject({ path: missing, state: 'missing', exists: false, folders: [] })
    // a lookup never creates the folder (a `Binds` entry would, as root)
    expect(existsSync(join(root, 'nope'))).toBe(false)
  })

  it('says a file is not a folder', async () => {
    const r = await h.api.hostFolders.list.query({ path: join(root, 'notes.txt') })
    expect(r).toMatchObject({ state: 'not-a-folder', exists: true, folders: [] })
    expect(r.problem).toContain('is a file, not a folder')
  })

  it('lists at most 500 sub-folders and says there are more', async () => {
    const r = await h.api.hostFolders.list.query({ path: join(root, 'many') })
    expect(r.state).toBe('folder')
    expect(r.folders).toHaveLength(500)
    expect(r.folders[0]).toBe('d000')
    expect(r.folders.at(-1)).toBe('d499')
    expect(r.truncated).toBe(true)
  })

  it('refuses a relative path or one with ..', async () => {
    await expect(h.api.hostFolders.list.query({ path: 'srv' })).rejects.toThrow('absolute path')
    await expect(h.api.hostFolders.list.query({ path: `${root}/../x` })).rejects.toThrow('may not contain ..')
  })

  it('leaves no helper container behind', async () => {
    const { docker } = h.panel.app.docker.get()
    // the helpers remove themselves; give Docker a moment to finish removing the last one
    let left = Number.POSITIVE_INFINITY
    for (let i = 0; i < 20 && left > 0; i++) {
      left = (await docker.listContainers({ all: true, filters: instanceFilter(h.panel.app.instanceId) }))
        .length
      if (left > 0) await new Promise((r) => setTimeout(r, 250))
    }
    expect(left).toBe(0)
  })
})
