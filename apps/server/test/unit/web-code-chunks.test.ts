import { createElement, Suspense } from 'react'
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { isMissingChunk, type LazyPart, lazyPart } from '../../../web/src/lib/code-chunks.ts'

// Parts of the web app whose code is a file of its own (apps/web/src/lib/code-chunks.ts): shown without a fallback
// once loaded ahead, quiet about a load ahead that failed, and the errors that mean the file is gone.

const Hello = ({ name }: { name: string }) => createElement('b', null, `hello ${name}`)
type Part = LazyPart<{ name: string }>
const page = (part: Part) =>
  createElement(Suspense, { fallback: 'loading' }, createElement(part, { name: 'web' }))

/** What a browser shows in the end: rendered until nothing is loading any more. */
async function settled(part: Part) {
  const stream = await renderToReadableStream(page(part))
  await stream.allReady
  return await new Response(stream).text()
}

describe('lazyPart', () => {
  it('loads its code when it is first shown, once', async () => {
    const load = vi.fn(async () => Hello)
    const Part = lazyPart(load)
    expect(load).not.toHaveBeenCalled()
    expect(await settled(Part)).toContain('<b>hello web</b>')
    expect(await settled(Part)).toContain('<b>hello web</b>')
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('renders at once, with no fallback, when its code was loaded ahead', async () => {
    expect(renderToStaticMarkup(page(lazyPart(async () => Hello)))).toContain('loading')
    const Part = lazyPart(async () => Hello)
    await Part.preload()
    expect(renderToStaticMarkup(page(Part))).toBe('<b>hello web</b>')
  })

  it('says nothing when the load ahead fails, and asks for its code again when it is shown', async () => {
    const load = vi
      .fn(async () => Hello)
      .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module: /assets/x.js'))
    const Part = lazyPart(load)
    await expect(Part.preload()).resolves.toBeUndefined()
    expect(await settled(Part)).toContain('<b>hello web</b>')
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('throws the error of a load that fails while it is shown, without loading over and over', async () => {
    const gone = new TypeError('Importing a module script failed.')
    const load = vi.fn(async (): Promise<typeof Hello> => {
      throw gone
    })
    const Part = lazyPart(load)
    const errors: unknown[] = []
    const stream = await renderToReadableStream(page(Part), { onError: (e) => void errors.push(e) })
    await stream.allReady
    expect(errors).toEqual([gone])
    expect(load).toHaveBeenCalledTimes(1)
  })
})

describe('isMissingChunk', () => {
  it("knows each browser's words for a script that could not be imported, and Vite's for its styles", () => {
    for (const message of [
      'Failed to fetch dynamically imported module: http://192.168.1.10:3000/assets/project-BKm3tX8x.js',
      'error loading dynamically imported module: http://192.168.1.10:3000/assets/project-BKm3tX8x.js',
      'Importing a module script failed.',
      'Unable to preload CSS for /assets/service-terminal-BrP-ENHg.css',
    ])
      expect(isMissingChunk(new TypeError(message)), message).toBe(true)
  })

  it('leaves other errors alone', () => {
    for (const error of [new TypeError("Cannot read properties of undefined (reading 'id')"), 'gone', null])
      expect(isMissingChunk(error)).toBe(false)
  })
})
