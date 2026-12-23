/**
 * Code that comes in a file of its own (a chunk), apart from the script the page starts with: the pages (router.tsx)
 * and the heavy tabs of a service's sheet. Such a file can be missing: its name changes with every build, so a tab
 * left open across an upgrade asks the new version for a file only the old one had. So the pages and the charts are
 * loaded ahead, once the browser is idle. What still fails needs the page reloaded: a browser remembers an import that
 * failed and does not ask for the file again. No JSX and no import from the web app: unit tests import this file.
 */
import { type ComponentType, createElement, type ReactNode, use } from 'react'

/** A component whose code is loaded on its first use, or ahead of it with `preload`, which never fails. */
export interface LazyPart<P> {
  (props: P): ReactNode
  preload: () => Promise<void>
}

/**
 * A component in a chunk of its own. It suspends while its code loads and throws when that failed, so it needs a
 * Suspense and an error boundary around it. Unlike React's lazy(), one whose code was loaded ahead renders at once,
 * with no fallback first (React keeps a fallback on screen for 300 ms), and a load ahead that failed says nothing
 * until the component is shown.
 */
export function lazyPart<P extends object>(load: () => Promise<ComponentType<P>>): LazyPart<P> {
  let loaded: ComponentType<P> | undefined
  // use() needs the same promise on every render, or a load that failed would start over and over
  let shown: Promise<ComponentType<P>> | undefined
  const run = async () => {
    loaded = await load()
    return loaded
  }
  // biome-ignore lint/correctness/noComponentHookFactories: called once per part, at the top of a module, like lazy()
  function Part(props: P): ReactNode {
    if (!loaded) shown ??= run()
    return createElement(loaded ?? use(shown as Promise<ComponentType<P>>), props)
  }
  Part.preload = () =>
    run().then(
      () => {},
      () => {},
    )
  return Part
}

/** Whether an error says that a chunk could not be loaded: the browsers' words for it, and Vite's for its styles. */
export function isMissingChunk(error: unknown): boolean {
  return (
    error instanceof Error &&
    /^(Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS)/.test(
      error.message,
    )
  )
}

/** Runs `fn` once the browser is idle, so that loading code ahead never holds up what the page shows first. */
export function whenIdle(fn: () => void): void {
  const { requestIdleCallback } = globalThis as { requestIdleCallback?: (fn: () => void) => unknown }
  if (requestIdleCallback) requestIdleCallback(fn)
  // Safari has none
  else setTimeout(fn, 500)
}
