import { describe, expect, it } from 'vitest'
import {
  type CleanupPreviewLike,
  cleanupTotal,
  confirmBlocked,
  confirmLabel,
  extraAmount,
  extraUnavailable,
  imageGroups,
  imageLabel,
  lastRunText,
  openBlocked,
  outcomeText,
  reclaimableText,
} from '../../../web/src/lib/cleanup.ts'

// What the System page's Clean up row and dialog say (apps/web/src/lib/cleanup.ts): the headline, the last automatic
// run, the groups, the confirm button's total and why it cannot act, and the line a run ends with.

const MB = 1024 ** 2

const preview = (o: Partial<CleanupPreviewLike> = {}): CleanupPreviewLike => ({
  images: [],
  containers: [],
  networks: [],
  size: 0,
  buildCache: { size: 0, unavailable: null },
  untagged: { images: [], size: 0, unavailable: null },
  lastRun: null,
  running: false,
  ...o,
})

const pulled = {
  id: 'sha256:aaaaaaaaaaaaaaaa',
  tags: ['postgres:17'],
  size: 400 * MB,
  source: 'pulled' as const,
}
const built = {
  id: 'sha256:bbbbbbbbbbbbbbbb',
  tags: [],
  size: 100 * MB,
  source: 'built' as const,
  service: 'shop/web',
}

describe('the row', () => {
  it('says what can be freed, or how many objects go when they take no space, or that there is nothing', () => {
    // the button may still offer the whole host's options: the headline says what it counts
    expect(reclaimableText(preview())).toBe("Nothing of Space station's own to clean up")
    expect(reclaimableText(preview({ images: [{ ...pulled, service: null }], size: 400 * MB }))).toBe(
      'Up to 400.0 MB reclaimable',
    )
    expect(reclaimableText(preview({ networks: [{}, {}] }))).toBe('2 items to remove')
  })

  it('gives the last automatic run with what it freed, and nothing before the first', () => {
    expect(lastRunText(null, () => 'x')).toBeNull()
    expect(lastRunText({ at: 1, removed: 3, freed: 2 * MB }, () => '3 hours ago')).toBe(
      'Last automatic run 3 hours ago · freed up to 2.0 MB',
    )
  })

  it('opens the dialog only with a list to show and something to remove, the two options included', () => {
    expect(openBlocked(undefined, { docker: false, failed: false })).toBe('Docker is not reachable')
    expect(openBlocked(undefined, { docker: true, failed: false })).toBe('Looking for what can be cleaned up')
    expect(openBlocked(undefined, { docker: true, failed: true })).toBe(
      'What can be cleaned up could not be listed',
    )
    expect(openBlocked(preview(), { docker: true, failed: false })).toBe('Nothing to clean up')
    expect(openBlocked(preview({ running: true, networks: [{}] }), { docker: true, failed: false })).toBe(
      'A cleanup is running',
    )
    // only the build cache is left: the dialog still offers it
    expect(
      openBlocked(preview({ buildCache: { size: 5 * MB, unavailable: null } }), {
        docker: true,
        failed: false,
      }),
    ).toBeNull()
  })
})

describe('the dialog', () => {
  it('names an image by its first tag, or by its short id when untagged', () => {
    expect(imageLabel(pulled)).toBe('postgres:17')
    expect(imageLabel({ id: 'x', tags: ['a:1', 'b:2', 'c:3'] })).toBe('a:1 (+2 more)')
    expect(imageLabel(built)).toBe('untagged image bbbbbbbbbbbb')
  })

  it('groups the images by how Space station came by them', () => {
    const backfill = { ...pulled, id: 'sha256:c', source: 'backfill' as const, service: null }
    const g = imageGroups(preview({ images: [{ ...pulled, service: null }, built, backfill] }))
    expect(g.pulled.map((i) => i.id)).toEqual([pulled.id])
    expect(g.built.map((i) => i.id)).toEqual([built.id])
    expect(g.backfill.map((i) => i.id)).toEqual(['sha256:c'])
  })

  it('adds a ticked option to the total only while it is available', () => {
    const p = preview({
      images: [built],
      size: 100 * MB,
      buildCache: { size: 50 * MB, unavailable: null },
      untagged: { images: [{ id: 'u1' }, { id: 'u2' }], size: 20 * MB, unavailable: null },
    })
    expect(cleanupTotal(p, { buildCache: false, untagged: false })).toEqual({ bytes: 100 * MB, items: 1 })
    expect(cleanupTotal(p, { buildCache: true, untagged: true })).toEqual({ bytes: 170 * MB, items: 4 })
    const busy = { ...p, buildCache: { size: 50 * MB, unavailable: 'A build is running' } }
    expect(cleanupTotal(busy, { buildCache: true, untagged: false })).toEqual({ bytes: 100 * MB, items: 1 })
    expect(extraUnavailable(busy, 'buildCache')).toBe('A build is running')
    // nothing in it that no build uses or shares
    expect(extraUnavailable(preview(), 'buildCache')).toBe('Empty')
  })

  it('offers the untagged images only when there are some, and says why not otherwise', () => {
    expect(extraUnavailable(preview(), 'untagged')).toBe('None found')
    const off = preview({
      untagged: { images: [], size: 0, unavailable: 'Not available on this Space station' },
    })
    expect(extraUnavailable(off, 'untagged')).toBe('Not available on this Space station')
    expect(
      extraUnavailable(
        preview({ untagged: { images: [{ id: 'u' }], size: 1, unavailable: null } }),
        'untagged',
      ),
    ).toBeNull()
  })

  it('names the total on the confirm button, and blocks it with nothing to do or while a run goes', () => {
    // at most: shared layers count with each image, and the build cache's figure is an upper bound
    expect(confirmLabel({ bytes: 170 * MB, items: 4 })).toBe('Clean up (up to 170.0 MB)')
    expect(confirmLabel({ bytes: 0, items: 2 })).toBe('Clean up 2 items')
    expect(confirmBlocked(preview(), { buildCache: false, untagged: false })).toBe('Nothing to clean up')
    const cacheOnly = preview({ buildCache: { size: 5, unavailable: null } })
    expect(confirmBlocked(cacheOnly, { buildCache: false, untagged: false })).toBe('Nothing to clean up')
    expect(confirmBlocked(cacheOnly, { buildCache: true, untagged: false })).toBeNull()
    expect(confirmBlocked({ ...cacheOnly, running: true }, { buildCache: true, untagged: false })).toBe(
      'A cleanup is running',
    )
  })

  it('ends with what the run removed and the bytes freed, or that nothing went', () => {
    const none = { removed: [], kept: [], images: 0, containers: 0, networks: 0, freed: 0, buildCache: null }
    expect(outcomeText(none)).toBe('Nothing was removed: what was listed is in use again or gone.')
    expect(outcomeText({ ...none, images: 3, networks: 1, freed: 300 * MB })).toBe(
      'Removed 3 images and 1 network. Up to 300.0 MB freed.',
    )
    expect(outcomeText({ ...none, images: 1, containers: 2, buildCache: 10 * MB, freed: 11 * MB })).toBe(
      'Removed 1 image, 2 containers and the build cache. Up to 11.0 MB freed.',
    )
  })

  it("gives an option's size at most, and how many images it removes when it names them", () => {
    expect(extraAmount(2048 * MB)).toBe('up to 2.0 GB')
    expect(extraAmount(30 * MB, 1)).toBe('1 image, up to 30.0 MB')
    expect(extraAmount(60 * MB, 2)).toBe('2 images, up to 60.0 MB')
  })
})
