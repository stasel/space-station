import { describe, expect, it } from 'vitest'
import { applyAuditDetail, type StagedSummary } from '#/engine/apply.ts'

// The audit entry of an apply that changed only the project's shared variables read ", shared variables".

const item = (kind: string, slug: string) => ({ kind, slug }) as unknown as StagedSummary['items'][number]
const change = {} as StagedSummary['shared'][number]

describe('applyAuditDetail', () => {
  it('lists the staged items, then the shared variables', () => {
    expect(applyAuditDetail({ items: [item('create', 'web'), item('update', 'db')], shared: [change] })).toBe(
      'create web, update db, shared variables',
    )
  })

  it('has no leading separator when only the shared variables changed', () => {
    expect(applyAuditDetail({ items: [], shared: [change] })).toBe('shared variables')
  })

  it('leaves the shared variables out when they did not change', () => {
    expect(applyAuditDetail({ items: [item('delete', 'old')], shared: [] })).toBe('delete old')
  })
})
