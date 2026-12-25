import { defaultSpec, type Mount, serviceSpecSchema } from '@space-station/shared'
import { describe, expect, it } from 'vitest'
import {
  type FolderListing,
  folderCaption,
  folderLookup,
  folderSuggestions,
  noSuggestions,
  parentSays,
  pickFolder,
  tidyFolder,
} from '../../../web/src/lib/host-folders.ts'
import { mountProblem } from '../../../web/src/lib/mount-drafts.ts'
import {
  isExisting,
  lowerVolumeName,
  otherUsers,
  type PickerUser,
  type PickerVolume,
  volumeCaption,
  volumeChoices,
} from '../../../web/src/lib/volume-picker.ts'

// The mounts editor (apps/web/src/lib/mount-drafts.ts, lib/host-folders.ts, lib/volume-picker.ts): a path in the
// container mounted twice, what the host folder field looks up and suggests, and what the volume field offers and says
// under the row.

const listing = (path: string, folders: string[], o: Partial<FolderListing> = {}): FolderListing => ({
  path,
  state: 'folder',
  folders,
  truncated: false,
  problem: null,
  ...o,
})

describe('mounts beside each other', () => {
  const at = (target: string, volume = 'data'): Mount => ({ type: 'volume', volume, target, readOnly: false })
  const problems = (list: Mount[]) => list.map((_, i) => mountProblem(list, i))
  const base = defaultSpec({ type: 'image', image: 'nginx:alpine' })
  /** What the server says of the container paths. */
  const refused = (mounts: Mount[]) =>
    serviceSpecSchema.safeParse({ ...base, mounts }).error?.issues.map((i) => i.message) ?? []

  it('say which path in the container is mounted twice, on the later row, in the words of the server', () => {
    const bind: Mount = { type: 'bind', source: '/srv/conf', target: '//config/./', readOnly: true }
    const list = [at('/config'), at('/data', 'files'), at('/config/', 'other'), bind]
    expect(problems(list)).toEqual([null, null, '/config is mounted twice', '/config is mounted twice'])
    expect(refused(list)).toEqual(['/config is mounted twice', '/config is mounted twice'])
    // the same text with references is the same path, whatever it resolves to
    const templated = [at('${{global.ROOT}}/a'), at('${{global.ROOT}}/a/')]
    expect(problems(templated)).toEqual([null, ...refused(templated)])
    expect(refused(templated)).toHaveLength(1)
  })

  it('say nothing of different paths, or of ones not filled in or not a path yet', () => {
    expect(problems([at('/config'), at('/config/sub'), at('/Config')])).toEqual([null, null, null])
    expect(problems([at(''), at(''), at('config'), at('config'), at('/a/..'), at('/a/..')])).toEqual(
      Array(6).fill(null),
    )
    // every path starts as this one, which the server refuses for itself
    expect(problems([at('/'), at('/')])).toEqual([null, null])
    expect(mountProblem([], 0)).toBeNull()
  })
})

describe('host folder field', () => {
  it('looks up nothing for an empty, relative or .. path', () => {
    expect(folderLookup('')).toBeNull()
    expect(folderLookup('srv')).toBeNull()
    expect(folderLookup('~/media')).toBeNull()
    expect(folderLookup('/srv/../etc')).toBeNull()
    expect(folderLookup('/srv/..')).toBeNull()
    expect(folderLookup('/srv/\0')).toBeNull()
    expect(folderLookup(`/${'a'.repeat(1024)}`)).toBeNull()
    expect(folderLookup('/srv/..data')).toEqual({ parent: '/srv', partial: '..data' })
  })

  it('lists the folder before the last / for names starting with what follows it', () => {
    expect(folderLookup('/')).toEqual({ parent: '/', partial: '' })
    expect(folderLookup('/s')).toEqual({ parent: '/', partial: 's' })
    expect(folderLookup('/srv/')).toEqual({ parent: '/srv', partial: '' })
    expect(folderLookup('/srv/me')).toEqual({ parent: '/srv', partial: 'me' })
    expect(folderLookup('//srv/./media/Fi')).toEqual({ parent: '/srv/media', partial: 'Fi' })
    // the parent as the server names it in its answer (packages/shared cleanAbsPath on both sides)
    expect(folderLookup('//srv//./media/')).toEqual({ parent: '/srv/media', partial: '' })
  })

  it('suggests the names starting with the text, the same case first, hidden ones only after a dot', () => {
    const folders = ['.cache', 'Media', 'backups', 'media', 'mediaserver', 'www']
    expect(folderSuggestions(folders, '')).toEqual(['Media', 'backups', 'media', 'mediaserver', 'www'])
    expect(folderSuggestions(folders, 'me')).toEqual(['media', 'mediaserver', 'Media'])
    expect(folderSuggestions(folders, 'Me')).toEqual(['Media', 'media', 'mediaserver'])
    expect(folderSuggestions(folders, '.')).toEqual(['.cache'])
    expect(folderSuggestions(folders, 'x')).toEqual([])
    expect(folderSuggestions(['a', 'ab', 'abc'], 'a', 2)).toEqual(['a', 'ab'])
  })

  it('completes a folder with a / so its own sub-folders follow, and drops the / once the field is left', () => {
    expect(pickFolder('/', 'srv')).toBe('/srv/')
    expect(pickFolder('/srv', 'media')).toBe('/srv/media/')
    expect(tidyFolder('/srv/media/')).toBe('/srv/media')
    expect(tidyFolder('/srv/media//')).toBe('/srv/media')
    expect(tidyFolder('/')).toBe('/')
    expect(tidyFolder('//')).toBe('/')
    expect(tidyFolder('/srv/media')).toBe('/srv/media')
  })

  it('knows a folder is there, or missing, from its parent listing, and looks up what it cannot tell', () => {
    const srv = listing('/srv', ['media', 'movies', 'www'])
    expect(parentSays('/srv/media', srv, false)).toBe('folder')
    expect(parentSays('/srv/media/', srv, true)).toBe('folder')
    // a missing parent: the folder is missing too
    expect(parentSays('/nope/data', listing('/nope', [], { state: 'missing' }), false)).toBe('missing')
    // a link, a file, a missing folder: the parent cannot say which
    expect(parentSays('/srv/data', srv, false)).toBe('look-up')
    expect(parentSays('/srv/data', srv, true)).toBe('look-up')
    expect(parentSays('/srv/media', listing('/srv', [], { state: 'denied' }), false)).toBe('look-up')
    // while typing, the start of a suggestion is not looked up, nor anything before the parent's listing is in
    expect(parentSays('/srv/m', srv, true)).toBe('wait')
    expect(parentSays('/srv/M', srv, true)).toBe('wait')
    expect(parentSays('/srv/m', srv, false)).toBe('look-up')
    expect(parentSays('/srv/media', undefined, true)).toBe('wait')
    expect(parentSays('/srv/media', listing('/other', ['media']), false)).toBe('look-up')
  })

  it('says why there are no suggestions', () => {
    expect(noSuggestions(listing('/srv', ['a']), '', 1)).toBeNull()
    expect(noSuggestions(undefined, '', 0)).toBeNull()
    expect(noSuggestions(listing('/srv', []), '', 0)).toBe('No folders in /srv')
    expect(noSuggestions(listing('/srv', ['a']), 'x', 0)).toBe('No folders starting with x in /srv')
    expect(noSuggestions(listing('/big', ['a'], { truncated: true }), 'x', 0)).toBe(
      'No folder starting with x among the first 1 in /big',
    )
    expect(noSuggestions(listing('/nope', [], { state: 'missing' }), '', 0)).toBe('/nope does not exist')
    expect(noSuggestions(listing('/root', [], { state: 'denied', problem: 'Access denied: …' }), '', 0)).toBe(
      'Access denied: …',
    )
  })

  it('says under the row only what matters for the mount', () => {
    const caption = (l: FolderListing | null) => folderCaption(l).map((c) => `${c.tone}: ${c.text}`)
    // nothing known yet, a folder that is there, one Space station may not read (Docker mounts it all the same)
    expect(caption(null)).toEqual([])
    expect(caption(listing('/srv/media', []))).toEqual([])
    expect(caption(listing('/root', [], { state: 'denied', problem: 'Access denied: …' }))).toEqual([])
    expect(caption(listing('/srv/new', [], { state: 'missing' }))).toEqual([
      'warning: Missing: Docker creates it when the service starts, owned by root',
    ])
    expect(caption(listing('/etc/hosts', [], { state: 'not-a-folder', problem: 'x' }))).toEqual([
      'muted: A file: mounted as that one file',
    ])
    expect(
      caption(
        listing('/Volumes/x', [], { state: 'unavailable', problem: 'Docker cannot mount /Volumes/x: …' }),
      ),
    ).toEqual(['warning: Docker cannot mount /Volumes/x: …'])
    // unavailable without words: nothing to say
    expect(caption(listing('/x', [], { state: 'unavailable' }))).toEqual([])
  })
})

const user = (label: string, serviceId = label): PickerUser => ({
  serviceId,
  projectSlug: label.split('/')[0] ?? '',
  label,
})
const vol = (volume: string, o: Partial<PickerVolume> = {}): PickerVolume => ({
  volume,
  state: 'ready',
  users: [],
  ...o,
})
const exact = (bytes: number) => ({ bytes, complete: true, incomplete: null })

describe('volume field', () => {
  const volumes = [
    vol('shop-db', { users: [user('shop/db')] }),
    vol('media', { users: [user('home/jellyfin'), user('home/sync')] }),
    vol('loose', { state: 'folder-only' }),
    // only this service's staged settings mount it: still a new volume
    vol('mine', { state: 'pending', users: [user('home/app', 'app-id')] }),
    // another service's staged settings mount it: one to share
    vol('theirs', { state: 'pending', users: [user('shop/web')] }),
  ]
  const ctx = { serviceId: 'app-id', projectSlug: 'home' }

  it('names the other services that mount a volume, this project’s by their slug', () => {
    expect(otherUsers(volumes[1], ctx)).toEqual(['jellyfin', 'sync'])
    expect(otherUsers(volumes[0], ctx)).toEqual(['shop/db'])
    expect(otherUsers(volumes[3], ctx)).toEqual([])
    expect(otherUsers(undefined, ctx)).toEqual([])
    // in the New service dialog, every user is another service
    expect(otherUsers(volumes[3], { projectSlug: 'home' })).toEqual(['app'])
    expect(isExisting(volumes[3], ctx)).toBe(false)
    expect(isExisting(volumes[4], ctx)).toBe(true)
  })

  it('offers every existing volume on focus, sorted, with its users and size, whatever the field holds', () => {
    const choices = volumeChoices({
      text: 'app-data',
      volumes,
      sizes: { media: exact(2048), loose: { bytes: null, complete: false, incomplete: 'x' } },
      ctx,
      filter: false,
    })
    expect(choices).toEqual([
      { kind: 'create', volume: 'app-data' },
      { kind: 'existing', volume: 'loose', state: 'folder-only', users: [], size: null },
      { kind: 'existing', volume: 'media', state: 'ready', users: ['jellyfin', 'sync'], size: '2.0 KB' },
      { kind: 'existing', volume: 'shop-db', state: 'ready', users: ['shop/db'], size: null },
      { kind: 'existing', volume: 'theirs', state: 'pending', users: ['shop/web'], size: null },
    ])
  })

  it('narrows to the names containing the typed text, those starting with it first', () => {
    const names = (text: string) =>
      volumeChoices({ text, volumes, ctx, filter: true }).map((c) => `${c.kind}:${c.volume}`)
    // shop-db starts with "s"; loose and theirs only contain it
    expect(names('s')).toEqual(['create:s', 'existing:shop-db', 'existing:loose', 'existing:theirs'])
    // an existing name typed in full: no create, the volume first
    expect(names('media')).toEqual(['existing:media'])
    // this service's own new volume is offered as a new one
    expect(names('mine')).toEqual(['create:mine'])
    expect(names('')).toEqual(['existing:loose', 'existing:media', 'existing:shop-db', 'existing:theirs'])
  })

  it('offers nothing while the server’s volumes load or failed to load: a name may be one of them', () => {
    expect(volumeChoices({ text: 'shop-db', volumes: undefined, ctx, filter: true })).toEqual([])
    expect(volumeChoices({ text: '', volumes: undefined, ctx, filter: false })).toEqual([])
  })

  it('offers no create for an invalid name', () => {
    for (const text of ['-db', 'my_db', 'a'.repeat(33), 'db-'])
      expect(volumeChoices({ text, volumes, ctx, filter: true }).some((c) => c.kind === 'create')).toBe(false)
    // the field lowercases what is typed; the choices do too
    expect(volumeChoices({ text: 'NewDB', volumes, ctx, filter: true })[0]).toEqual({
      kind: 'create',
      volume: 'newdb',
    })
  })

  it('says under the row that a volume is new, an existing one’s size and state, and who else mounts it', () => {
    const caption = (volume: string, sizes = {}) =>
      volumeCaption({ volume, volumes, sizes, ctx }).map((l) => `${l.tone}: ${l.text}`)
    // an empty field: its list says what to do
    expect(caption('')).toEqual([])
    expect(caption('my_db')).toEqual([
      'danger: A volume name is 1–32 lowercase letters, digits or dashes; no dash at the start or end',
    ])
    expect(caption('fresh')).toEqual(['muted: New volume, created on deploy'])
    expect(caption('mine')).toEqual(['muted: New volume, created on deploy'])
    // a volume that exists is not called so: its size, once it is measured
    expect(caption('media', { media: exact(1536) })).toEqual([
      'muted: 1.5 KB',
      'warning: Already used by jellyfin, sync: both read and write the same files',
    ])
    expect(caption('media')).toEqual([
      'warning: Already used by jellyfin, sync: both read and write the same files',
    ])
    expect(caption('loose')).toEqual([
      'muted: folder only: A folder without a Docker volume. The next deploy that mounts it uses the folder with the files in it.',
    ])
    expect(
      volumeCaption({ volume: 'gone', volumes: [vol('gone', { state: 'missing-folder' })], ctx }).map(
        (l) => `${l.tone}: ${l.text}`,
      ),
    ).toEqual(['danger: folder missing: Its Docker volume is there, its folder is not.'])
    // another service's settings mount it, and no deploy has created it yet: shared, not existing
    expect(caption('theirs')).toEqual([
      'muted: Shared volume, created by the first deploy that mounts it',
      'warning: Already used by shop/web: both read and write the same files',
    ])
    // the volumes not loaded (yet): neither new nor existing is known, so nothing is said
    expect(volumeCaption({ volume: 'media', volumes: undefined, ctx })).toEqual([])
  })
})

describe('volume name with references', () => {
  it('is lower-cased outside its references only, as a variable keeps the case of its name', () => {
    expect(lowerVolumeName('Media')).toBe('media')
    expect(lowerVolumeName('${{global.MEDIA_VOLUME}}')).toBe('${{global.MEDIA_VOLUME}}')
    expect(lowerVolumeName('App-${{ SPACE_STATION_PROJECT }}-Data')).toBe(
      'app-${{ SPACE_STATION_PROJECT }}-data',
    )
    // an unfinished reference is no reference yet: lower-cased like the rest until its }} is typed
    expect(lowerVolumeName('${{global.MEDIA')).toBe('${{global.media')
  })
})
