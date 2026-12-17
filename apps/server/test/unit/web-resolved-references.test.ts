import { describe, expect, it } from 'vitest'
import {
  draftResolveTarget,
  type ReferenceResolution,
  referenceNameOf,
  referenceNames,
  referenceText,
  resolvedTextView,
} from '../../../web/src/lib/resolved-references.ts'

const known = (entries: Record<string, ReferenceResolution>) => new Map(Object.entries(entries))

describe('references the browser resolves', () => {
  it('asks for each name once, in order, as variables.resolve takes it', () => {
    expect(referenceNames(['${{global.TZ}}/${{ X }}', null, '${{global.TZ}}', undefined, 'plain'])).toEqual([
      'global.TZ',
      'X',
    ])
    expect(referenceText('global.TZ')).toBe('${{global.TZ}}')
    expect(referenceNameOf('${{ shared.REGION }}')).toBe('shared.REGION')
    expect(referenceNameOf('${{a}} ${{b}}')).toBeNull()
  })

  it('sends the draft values a text reaches, through other values too, and secrets by name only', () => {
    const t = draftResolveTarget(
      'p1',
      'api',
      [
        { key: 'URL', value: 'http://${{HOST}}:${{PORT}}', secret: false },
        { key: 'HOST', value: 'db', secret: false },
        { key: 'PORT', value: '${{TOKEN}}', secret: false },
        { key: 'TOKEN', value: 'hunter2', secret: true },
        { key: 'UNUSED', value: 'not sent', secret: false },
      ],
      ['${{URL}}'],
    )
    expect(t).toEqual({
      kind: 'draft',
      projectId: 'p1',
      slug: 'api',
      values: { URL: 'http://${{HOST}}:${{PORT}}', HOST: 'db', PORT: '${{TOKEN}}' },
      secrets: ['TOKEN'],
    })
    expect(JSON.stringify(t)).not.toContain('hunter2')
  })

  it('puts each reference value in place, and the text is whole only when every one has a plain value', () => {
    const text = '${{global.REGISTRY}}/app:${{ TAG }}'
    const all = resolvedTextView(
      text,
      known({
        'global.REGISTRY': { value: 'ghcr.io/me', secret: false, errors: [] },
        TAG: { value: '1.2', secret: false, errors: [] },
      }),
    )
    expect(all.value).toBe('ghcr.io/me/app:1.2')
    expect(all.parts.map((p) => p.kind)).toEqual(['value', 'text', 'value'])
    expect(all.errors).toEqual([])

    // not known yet: the reference as written
    const loading = resolvedTextView(text, undefined)
    expect(loading.value).toBeNull()
    expect(loading.parts).toEqual([
      { kind: 'unknown', text: '${{global.REGISTRY}}' },
      { kind: 'text', text: '/app:' },
      { kind: 'unknown', text: '${{ TAG }}' },
    ])

    const secretAndError = resolvedTextView(
      text,
      known({
        'global.REGISTRY': { value: null, secret: true, errors: [] },
        TAG: { value: null, secret: false, errors: ['${{TAG}}: TAG is not defined'] },
      }),
    )
    expect(secretAndError.value).toBeNull()
    expect(secretAndError.parts[0]).toEqual({ kind: 'secret', text: '${{global.REGISTRY}}' })
    expect(secretAndError.errors).toEqual(['${{TAG}}: TAG is not defined'])
  })

  it('keeps a text without references as it is', () => {
    expect(resolvedTextView('nginx:1.27', undefined)).toEqual({
      value: 'nginx:1.27',
      parts: [{ kind: 'text', text: 'nginx:1.27' }],
      errors: [],
    })
  })
})
