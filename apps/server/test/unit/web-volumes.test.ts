import { describe, expect, it } from 'vitest'
import { usageMark } from '../../../web/src/lib/usage.ts'
import {
  backupBlocked,
  deleteBlocked,
  dockerVolumeText,
  sizeText,
  type VolumeRowLike,
  type VolumeUser,
  volumesTotal,
} from '../../../web/src/lib/volumes.ts'

// What the Volumes page says about sizes, the total, its users and its actions (apps/web/src/lib/volumes.ts).

const user = (label: string, o: Partial<VolumeUser> = {}): VolumeUser => ({
  label,
  via: 'applied',
  leaving: false,
  ...o,
})
/** A row of volumes.list: a ready volume with its folder, unless `o` says otherwise. */
const row = (volume: string, o: Partial<VolumeRowLike> = {}): VolumeRowLike => ({
  volume,
  dockerName: `space-station_${volume}`,
  state: 'ready',
  hasFolder: true,
  users: [],
  ...o,
})
const exact = (bytes: number) => ({ bytes, complete: true, incomplete: null })

describe('sizes', () => {
  it('reads exact, "at least" for a folder measured in part, and "?" when unknown', () => {
    expect(sizeText(exact(2048))).toBe('2.0 KB')
    expect(sizeText({ bytes: 5 * 1024 * 1024, complete: false, incomplete: 'stopped' })).toBe(
      'at least 5.0 MB',
    )
    expect(sizeText({ bytes: null, complete: false, incomplete: 'cannot read' })).toBe('?')
    expect(sizeText(undefined)).toBe('?')
  })

  it('add up to a total only when every folder has an exact size, and otherwise say which do not', () => {
    const rows = [
      row('a'),
      row('b', { state: 'folder-only' }),
      // no folder: nothing to count
      row('c', { state: 'pending', hasFolder: false }),
      row('d', { state: 'missing-folder', hasFolder: false }),
      // a Docker volume bound elsewhere, or someone else's, with no folder here: nothing to count either
      row('e', { state: 'elsewhere', hasFolder: false }),
      row('f', { state: 'taken', hasFolder: false }),
    ]
    expect(volumesTotal(rows, { a: exact(1000), b: exact(24) })).toEqual({ bytes: 1024 })
    // the same states with a folder: it is measured, and counts
    expect(
      volumesTotal([row('e', { state: 'elsewhere' }), row('f', { state: 'taken' })], { e: exact(10) }),
    ).toEqual({ missing: 'The size of f is unknown.' })
    expect(volumesTotal([], {})).toEqual({ bytes: 0 })
    expect(
      volumesTotal(rows, { a: { bytes: 10, complete: false, incomplete: 'time' }, b: exact(1) }),
    ).toEqual({ missing: 'a is measured only in part.' })
    // a ready folder the sizes do not have yet is unknown, not zero
    expect(volumesTotal(rows, { a: exact(1) })).toEqual({ missing: 'The size of b is unknown.' })
    const many = ['p', 'q', 'r', 's', 't'].map((v) => row(v))
    const partial = Object.fromEntries(
      many.map((r) => [r.volume, { bytes: 1, complete: false, incomplete: 'x' }]),
    )
    expect(
      volumesTotal([...many, row('u')], { ...partial, u: { bytes: null, complete: false, incomplete: 'y' } }),
    ).toEqual({
      missing: 'p, q, r and 2 more are measured only in part, and the size of u is unknown.',
    })
  })
})

describe('users and actions', () => {
  // lib/usage.ts: the Networks page marks a network's members with the same words
  it('marks staged, leaving and current-deployment users', () => {
    expect(usageMark(user('shop/db'))).toBeNull()
    expect(usageMark(user('shop/db', { via: 'staged' }))).toEqual({ label: 'staged', tone: 'staged' })
    expect(usageMark(user('shop/db', { leaving: true }))).toEqual({ label: 'removal staged', tone: 'danger' })
    expect(usageMark(user('shop/db', { via: 'staged', leaving: true }))).toEqual({
      label: 'staged, leaving',
      tone: 'danger',
    })
    expect(usageMark(user('shop/db', { via: 'deployment', leaving: true }))).toEqual({
      label: 'until the next deploy',
      tone: 'warning',
    })
  })

  it('names the Docker volume, and the one a deploy has yet to create', () => {
    expect(dockerVolumeText(row('a'))).toBe('Its Docker volume is `space-station_a`.')
    expect(dockerVolumeText(row('a', { state: 'pending', hasFolder: false }))).toBe(
      'Its Docker volume will be `space-station_a`.',
    )
    expect(dockerVolumeText(row('a', { state: 'folder-only' }))).toBe(
      'Its Docker volume will be `space-station_a`.',
    )
    expect(dockerVolumeText(row('a', { state: 'missing-folder', hasFolder: false }))).toBe(
      'Its Docker volume is `space-station_a`.',
    )
    // someone else's volume: its name, not "its" volume
    expect(dockerVolumeText(row('a', { state: 'taken' }))).toBe('The name is `space-station_a`.')
  })

  it('offers a backup of a folder only, while the storage check passes, saying why not in words', () => {
    expect(backupBlocked(row('a'))).toBeNull()
    expect(backupBlocked(row('a', { state: 'folder-only' }))).toBeNull()
    expect(backupBlocked(row('a', { state: 'pending', hasFolder: false }))).toBe(
      'Nothing to back up yet: its folder is created on deploy',
    )
    expect(backupBlocked(row('a', { state: 'missing-folder', hasFolder: false }))).toBe(
      'Its folder is missing: there is nothing to back up',
    )
    // bound elsewhere or someone else's: its folder here, when there is one, is what a backup reads
    for (const state of ['elsewhere', 'taken'] as const) {
      expect(backupBlocked(row('a', { state }))).toBeNull()
      expect(backupBlocked(row('a', { state, hasFolder: false }))).toBe(
        'It has no folder: there is nothing to back up',
      )
    }
    // the helper that reads the folder needs Docker to see it where Space station does
    expect(backupBlocked(row('a'), 'Volumes cannot be created: Docker finds no check file')).toBe(
      'Backups need the storage check to pass: see the message above',
    )
    expect(backupBlocked(row('a', { state: 'pending', hasFolder: false }), 'x')).toBe(
      'Nothing to back up yet: its folder is created on deploy',
    )
  })

  it('offers a delete of what nothing uses, saying why not in words', () => {
    expect(deleteBlocked(row('a'))).toBeNull()
    expect(deleteBlocked(row('a', { state: 'folder-only' }))).toBeNull()
    expect(deleteBlocked(row('a', { state: 'missing-folder', hasFolder: false }))).toBeNull()
    expect(deleteBlocked(row('a', { state: 'elsewhere', hasFolder: false }))).toBeNull()
    expect(deleteBlocked(row('a', { users: [user('shop/db')] }))).toBe(
      'Used by shop/db: remove the mount on its Volumes tab and deploy first',
    )
    expect(deleteBlocked(row('a', { users: [user('shop/db'), user('blog/db', { via: 'staged' })] }))).toBe(
      'Used by shop/db, blog/db: remove the mount on their Volumes tab and deploy first',
    )
    expect(deleteBlocked(row('a', { state: 'taken' }))).toMatch(/not created by this Space station/)
    expect(deleteBlocked(row('a', { state: 'pending', hasFolder: false }))).toBe(
      'Nothing to delete: it does not exist yet',
    )
  })

  it('tells a user that only keeps it until its next deploy apart from one that mounts it', () => {
    // the removal is staged, or the settings dropped it and the deploy without it has not gone live: deploying is
    // all that is left, there is no mount to remove
    expect(deleteBlocked(row('a', { users: [user('shop/db', { leaving: true })] }))).toBe(
      'Used by shop/db until its next deploy: deploy first',
    )
    expect(
      deleteBlocked(
        row('a', {
          users: [
            user('shop/db', { via: 'deployment', leaving: true }),
            user('blog/db', { via: 'staged', leaving: true }),
          ],
        }),
      ),
    ).toBe('Used by shop/db, blog/db until their next deploy: deploy first')
    expect(
      deleteBlocked(
        row('a', { users: [user('shop/db'), user('shop/api', { via: 'deployment', leaving: true })] }),
      ),
    ).toBe(
      'Used by shop/db: remove the mount on its Volumes tab and deploy first. Also used by shop/api until its next deploy: deploy first',
    )
  })
})
