import { describe, expect, it } from 'vitest'
import { defaultSpec, resourceIssues, serviceSpecObject, serviceSpecSchema } from '../src/index.ts'

const base = defaultSpec({ type: 'image', image: 'nginx:alpine' })
const withMemory = (memoryMb: number | null, memoryReservationMb: number | null) => ({
  ...base,
  resources: { ...base.resources, memoryMb, memoryReservationMb },
})
const issues = (spec: unknown) =>
  serviceSpecSchema.safeParse(spec).error?.issues.map((i) => [i.path.join('.'), i.message]) ?? []

describe('a memory reservation', () => {
  it('above the memory limit is refused, as Docker refuses it', () => {
    expect(issues(withMemory(512, 1024))).toEqual([
      ['resources.memoryReservationMb', 'The reservation cannot be above the memory limit'],
    ])
    expect(resourceIssues(withMemory(512, 1024).resources)).toEqual([
      { field: 'memoryReservationMb', message: 'The reservation cannot be above the memory limit' },
    ])
  })

  it('up to the limit, or without one of the two, is fine', () => {
    expect(issues(withMemory(512, 512))).toEqual([])
    expect(issues(withMemory(null, 1024))).toEqual([])
    expect(issues(withMemory(512, null))).toEqual([])
  })

  it('under 6 MB is refused, as a memory limit is: Docker refuses both', () => {
    expect(issues(withMemory(null, 5))).toEqual([
      ['resources.memoryReservationMb', 'Docker needs at least 6 MB'],
    ])
    expect(issues(withMemory(5, null))).toEqual([['resources.memoryMb', 'Docker needs at least 6 MB']])
    expect(issues(withMemory(6, 6))).toEqual([])
  })

  it('above the limit in a stored spec still loads (it was accepted before)', () => {
    expect(serviceSpecObject.safeParse(withMemory(512, 1024)).success).toBe(true)
  })
})
