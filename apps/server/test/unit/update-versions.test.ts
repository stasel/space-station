import { describe, expect, it } from 'vitest'
import {
  compareNums,
  newerBeyond,
  newerByDate,
  OLDER_RELEASE_MS,
  parseTag,
  specificTags,
} from '#/engine/versions.ts'

// The version rules of the update checks (engine/versions.ts): which tags name a newer version beyond a service's
// tag, and which more specific tags could name what a floating tag points to. Tag sets are cut from real registries.

// biome-ignore format: a tag list, a few per line
const POSTGRES = [
  '16', '16.10', '16.11', '16-alpine', '16.11-alpine', '17', '17.6', '17.7', '17-alpine', '17.7-alpine',
  '17.7-alpine3.22', '18', '18.0', '18.1', '18-alpine', '18.1-alpine', '18.1-alpine3.22', '18rc1', '18beta3',
  '18-bookworm', 'latest', 'alpine', 'bookworm',
]

// biome-ignore format: a tag list, a few per line
const NGINX = [
  '1', '1-alpine', '1.27', '1.27.5', '1.27-alpine', '1.27.5-alpine', '1.27-alpine3.21', '1.28', '1.28.0',
  '1.28.1', '1.28-alpine', '1.28.1-alpine', '1.29', '1.29.3', '1.29-alpine', '1.29.3-alpine', '1.29-alpine3.22',
  '1.29.3-otel', 'mainline', 'stable', 'latest', 'alpine',
]

describe('parseTag', () => {
  it('reads numbers, a v prefix and a suffix', () => {
    expect(parseTag('1.27.3-alpine3.20')).toEqual({
      tag: '1.27.3-alpine3.20',
      prefix: '',
      nums: [1, 27, 3],
      suffix: '-alpine3.20',
    })
    expect(parseTag('v2.10')).toMatchObject({ prefix: 'v', nums: [2, 10], suffix: '' })
    expect(parseTag('2023.4.0b2')).toMatchObject({ nums: [2023, 4, 0], suffix: 'b2' })
    expect(parseTag('2021.5.0.dev20210427')).toMatchObject({ nums: [2021, 5, 0], suffix: '.dev20210427' })
    expect(parseTag('17')).toMatchObject({ nums: [17], suffix: '' })
  })

  it('finds no version in names, commit SHAs and digests', () => {
    for (const tag of ['latest', 'stable', 'alpine', 'mainline', '86a3f3b', 'deadbeefcafe', 'sha-1a2b3c4'])
      expect(parseTag(tag), tag).toBeNull()
  })

  it('orders numbers part by part, a longer list after its prefix', () => {
    expect(compareNums([1, 10], [1, 9])).toBe(1)
    expect(compareNums([1, 2, 1], [1, 2])).toBe(1)
    expect(compareNums([2], [10])).toBe(-1)
    expect(compareNums([1, 2], [1, 2])).toBe(0)
  })
})

describe('newerBeyond', () => {
  it('reports the newest of each newer major version, newest first', () => {
    expect(newerBeyond('16', POSTGRES)).toEqual(['18', '17'])
    expect(newerBeyond('1.27', NGINX)).toEqual(['1.29'])
    expect(newerBeyond('1.2', ['1.2', '1.3', '1.4', '2.0', '2.1', '3.0', '0.9'])).toEqual([
      '3.0',
      '2.1',
      '1.4',
    ])
  })

  it('compares a tag only with tags of its kind', () => {
    // as many numbers: 17.7 is within 17, not beyond it
    expect(newerBeyond('17', POSTGRES)).toEqual(['18'])
    // the same variant; release candidates and betas are never newer than a plain tag
    expect(newerBeyond('17-alpine', POSTGRES)).toEqual(['18-alpine'])
    expect(newerBeyond('17.7-alpine3.22', POSTGRES)).toEqual(['18.1-alpine3.22'])
    expect(newerBeyond('1.27-alpine3.21', NGINX)).toEqual(['1.29-alpine3.22'])
    expect(newerBeyond('2024.1.0', ['2024.2.0', '2024.3.0b1', '2024.3.0.dev20240201'])).toEqual(['2024.2.0'])
    // the v prefix too
    expect(newerBeyond('v1.2', ['v1.3', '1.4'])).toEqual(['v1.3'])
  })

  it('reports nothing for a tag that names no version, or for the newest', () => {
    expect(newerBeyond('latest', POSTGRES)).toEqual([])
    expect(newerBeyond('18', POSTGRES)).toEqual([])
    expect(newerBeyond('1.29.3', NGINX)).toEqual([])
  })

  it('reports at most four, newest first, or as many as asked', () => {
    const years = ['2020.1', '2021.1', '2022.1', '2023.1', '2024.1', '2025.1', '2025.6']
    expect(newerBeyond('2020.1', years)).toEqual(['2025.6', '2024.1', '2023.1', '2022.1'])
    expect(newerBeyond('2020.1', years, 8)).toEqual(['2025.6', '2024.1', '2023.1', '2022.1', '2021.1'])
  })

  it('goes by the number alone: the leftovers of an old numbering are left out by their date', () => {
    // linuxserver/qbittorrent: 20.04.1 and 14.3.9 were last pushed in 2021 and 2022, 5.3.1 in 2026
    const qbittorrent = ['4.6.7', '5.0.0', '5.3.0', '5.3.1', '14.3.9', '20.04.1', '5.3.1-r0-ls494', 'latest']
    expect(newerBeyond('5.3.1', qbittorrent)).toEqual(['20.04.1', '14.3.9'])
  })
})

describe('newerByDate', () => {
  const day = 24 * 3_600_000
  const now = Date.UTC(2026, 11, 13)

  it('leaves out a tag last pushed long before the current one', () => {
    expect(newerByDate(Date.UTC(2021, 10, 29), now)).toBe(false)
    expect(newerByDate(now - OLDER_RELEASE_MS - day, now)).toBe(false)
  })

  it('keeps one pushed after it, or weeks before it, as publishers rebuild tags on their own schedule', () => {
    expect(newerByDate(now + day, now)).toBe(true)
    expect(newerByDate(now - 30 * day, now)).toBe(true)
    expect(newerByDate(now - OLDER_RELEASE_MS, now)).toBe(true)
  })

  it('keeps a tag when either date is unknown', () => {
    expect(newerByDate(null, now)).toBe(true)
    expect(newerByDate(Date.UTC(2021, 0, 1), null)).toBe(true)
  })
})

describe('specificTags', () => {
  it('lists the longer versions a version tag starts, highest first', () => {
    expect(specificTags('17', POSTGRES)).toEqual(['17.7', '17.6'])
    expect(specificTags('1.28', NGINX)).toEqual(['1.28.1', '1.28.0'])
    expect(specificTags('1.29-alpine', NGINX)).toEqual(['1.29.3-alpine'])
    expect(specificTags('1.29.3', NGINX)).toEqual([])
  })

  it("lists a name's variant, else the plain versions, for a tag that names no version", () => {
    expect(specificTags('latest', POSTGRES)).toEqual(['18.1', '18.0', '18'])
    expect(specificTags('alpine', NGINX)).toEqual(['1.29.3-alpine', '1.29-alpine', '1.28.1-alpine'])
    expect(specificTags('bookworm', POSTGRES)).toEqual(['18-bookworm'])
  })
})
