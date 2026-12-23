import { describe, expect, it } from 'vitest'
import {
  defaultSpec,
  imageRefSchema,
  imageTemplateSchema,
  pathTemplateProblem,
  type ResolveScope,
  resolveSpecTemplates,
  type ServiceSpec,
  serviceSpecObject,
  specTemplateTexts,
  volumeTemplateProblem,
} from '../src/index.ts'

const scope = (vars: Record<string, string>, slug: string): ResolveScope => ({
  vars,
  builtins: { SPACE_STATION_SERVICE: slug, SPACE_STATION_PROJECT: 'media' },
})

const input = (global: Record<string, string> = {}) => ({
  shared: { SUB: 'library' },
  global: { VERSION: '1.27', ROOT: '/storage', VOLUME: 'media-data', ...global },
  services: new Map([['web', scope({ CACHE: '/cache' }, 'web')]]),
})

const spec = (over: Partial<ServiceSpec>): ServiceSpec => ({
  ...defaultSpec({ type: 'image', image: 'nginx:${{global.VERSION}}' }),
  ...over,
})

describe('settings with references', () => {
  it('take references in the image name and mounts, and keep refusing what never fits', () => {
    expect(imageTemplateSchema.safeParse('nginx:${{global.VERSION}}').success).toBe(true)
    expect(imageTemplateSchema.safeParse('${{ global.REGISTRY }}/app:${{TAG}}').success).toBe(true)
    expect(imageTemplateSchema.safeParse('nginx :${{global.VERSION}}').success).toBe(false)
    // the strict rule is for what it resolves to
    expect(imageRefSchema.safeParse('nginx:${{global.VERSION}}').success).toBe(false)

    expect(pathTemplateProblem('${{global.ROOT}}/media')).toBeNull()
    expect(pathTemplateProblem('/data/${{shared.SUB}}')).toBeNull()
    expect(pathTemplateProblem('data/${{shared.SUB}}')).toBe('Use an absolute path starting with /')
    expect(pathTemplateProblem('${{global.ROOT}}/../etc')).toBe('Path may not contain ..')

    expect(volumeTemplateProblem('${{SPACE_STATION_PROJECT}}-data')).toBeNull()
    expect(volumeTemplateProblem('${{global.VOLUME}}')).toBeNull()
    expect(volumeTemplateProblem('Data_${{X}}')).toMatch(/lowercase/)

    const parsed = serviceSpecObject.safeParse({
      source: { type: 'image', image: 'nginx:${{global.VERSION}}' },
      mounts: [
        { type: 'volume', volume: '${{global.VOLUME}}', target: '/data' },
        { type: 'bind', source: '${{global.ROOT}}/media', target: '/media/${{shared.SUB}}' },
      ],
    })
    expect(parsed.success).toBe(true)
  })

  it('lists the texts that have references, labelled', () => {
    expect(
      specTemplateTexts(
        spec({
          mounts: [
            { type: 'volume', volume: '${{global.VOLUME}}', target: '/data', readOnly: false },
            { type: 'bind', source: '/srv', target: '/srv', readOnly: false },
          ],
        }),
      ),
    ).toEqual([
      { label: 'Image', text: 'nginx:${{global.VERSION}}' },
      { label: 'Volume at /data', text: '${{global.VOLUME}}' },
    ])
  })
})

describe('resolveSpecTemplates', () => {
  it('resolves the image name and mounts as values of the service', () => {
    const r = resolveSpecTemplates(
      spec({
        mounts: [
          {
            type: 'volume',
            volume: '${{SPACE_STATION_PROJECT}}-${{SPACE_STATION_SERVICE}}',
            target: '/data',
            readOnly: false,
          },
          { type: 'bind', source: '${{global.ROOT}}/${{shared.SUB}}', target: '${{CACHE}}', readOnly: true },
        ],
      }),
      'web',
      input(),
    )
    expect(r.errors).toEqual([])
    expect(r.image).toBe('nginx:1.27')
    expect(r.mounts).toEqual([
      { type: 'volume', volume: 'media-web', target: '/data', readOnly: false },
      { type: 'bind', source: '/storage/library', target: '/cache', readOnly: true },
    ])
    expect([...r.dependsOn.global].sort()).toEqual(['ROOT', 'VERSION'])
    expect([...r.dependsOn.shared]).toEqual(['SUB'])
  })

  it('says what does not resolve, and what resolves to a name or path that cannot be used', () => {
    const r = resolveSpecTemplates(
      spec({
        source: { type: 'image', image: 'nginx:${{global.NOPE}}' },
        mounts: [
          { type: 'volume', volume: '${{global.VOLUME}}', target: '${{global.REL}}', readOnly: false },
          { type: 'volume', volume: '${{global.BAD}}', target: '/a', readOnly: false },
          { type: 'bind', source: '/srv', target: '${{global.A}}', readOnly: false },
        ],
      }),
      'web',
      input({ REL: 'relative', BAD: 'Not A Slug', A: '/a' }),
    )
    expect(r.errors).toEqual([
      { key: 'Image', message: '${{global.NOPE}} is not defined in server-wide variables' },
      {
        key: 'Volume at ${{global.REL}}',
        message: '${{global.REL}} resolves to "relative": Use an absolute path starting with /',
      },
      {
        key: 'Volume at /a',
        message: expect.stringMatching(
          /^\$\{\{global\.BAD\}\} resolves to "Not A Slug", which is not a volume name/,
        ),
      },
      { key: 'Host folder at ${{global.A}}', message: '/a is mounted twice' },
    ])
    // the written text stands where nothing resolved
    expect(r.image).toBe('nginx:${{global.NOPE}}')
  })

  it('says that a path is mounted twice, whichever of the two mounts has the references', () => {
    const at = (...targets: string[]) =>
      resolveSpecTemplates(
        spec({
          mounts: targets.map((target) => ({ type: 'bind', source: '/srv', target, readOnly: false })),
        }),
        'web',
        input({ A: '/a', AGAIN: '/a/' }),
      ).errors
    expect(at('/a', '${{global.A}}')).toEqual([
      { key: 'Host folder at ${{global.A}}', message: '/a is mounted twice' },
    ])
    expect(at('${{global.A}}', '/a')).toEqual([{ key: 'Host folder at /a', message: '/a is mounted twice' }])
    expect(at('${{global.A}}', '${{global.AGAIN}}')).toEqual([
      { key: 'Host folder at ${{global.AGAIN}}', message: '/a is mounted twice' },
    ])
    expect(at('${{global.A}}', '/b')).toEqual([])
    // two written paths: the settings' own check says it
    expect(at('/b', '/b', '${{global.A}}')).toEqual([])
  })

  it('never names what a secret resolves to', () => {
    const resolve = (isSecret?: (r: { key: string }) => boolean) =>
      resolveSpecTemplates(
        spec({
          source: { type: 'image', image: '${{global.PASS}}' },
          mounts: [
            { type: 'bind', source: '${{global.VIA}}', target: '/data', readOnly: false },
            { type: 'volume', volume: '${{global.PASS}}', target: '/a', readOnly: false },
            { type: 'volume', volume: '${{global.BAD}}', target: '/b', readOnly: false },
            { type: 'bind', source: '/srv', target: '${{global.DIR}}', readOnly: false },
          ],
        }),
        'web',
        // VIA is plain, but its value has the secret's in it
        {
          ...input({ PASS: 'Hunter2 !', VIA: 'x-${{PASS}}', BAD: 'Not A Slug', DIR: '/data' }),
          isSecret,
        },
      ).errors
    const errors = resolve((r) => r.key === 'PASS' || r.key === 'DIR')
    expect(JSON.stringify(errors)).not.toContain('Hunter2')
    expect(errors).toEqual([
      {
        key: 'Image',
        message: '${{global.PASS}} resolves to a secret value, which is not an image Docker can pull',
      },
      {
        key: 'Host folder at /data',
        message: '${{global.VIA}} resolves to a secret value: Use an absolute path starting with /',
      },
      {
        key: 'Volume at /a',
        message: expect.stringMatching(
          /^\$\{\{global\.PASS\}\} resolves to a secret value, which is not a volume/,
        ),
      },
      // a plain value is named, as before
      { key: 'Volume at /b', message: expect.stringContaining('resolves to "Not A Slug", which is not') },
      {
        key: 'Host folder at ${{global.DIR}}',
        message: '${{global.DIR}} resolves to a path that is mounted already',
      },
    ])
    expect(resolve()[0]?.message).toContain('resolves to "Hunter2 !"')
  })

  it('refuses a container path that resolves to /, but not a host folder', () => {
    const r = resolveSpecTemplates(
      spec({
        mounts: [{ type: 'bind', source: '${{global.TOP}}', target: '${{global.TOP}}', readOnly: true }],
      }),
      'web',
      input({ TOP: '/' }),
    )
    expect(r.errors).toEqual([
      {
        key: 'Host folder at ${{global.TOP}}',
        message: '${{global.TOP}} resolves to "/": Docker cannot mount on /: use a path below it',
      },
    ])
  })

  it('leaves a spec without references as it is', () => {
    const plain = spec({ source: { type: 'image', image: 'nginx:1' } })
    expect(resolveSpecTemplates(plain, 'web', input())).toMatchObject({
      image: 'nginx:1',
      mounts: [],
      errors: [],
    })
    expect(
      resolveSpecTemplates(
        defaultSpec({ type: 'github', repo: 'a/b', branch: 'main' } as never),
        'web',
        input(),
      ).image,
    ).toBeNull()
  })
})
