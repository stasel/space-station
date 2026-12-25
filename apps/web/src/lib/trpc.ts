import type { AppRouter } from '@server/trpc/router.ts'
import { SESSION_KEY_PARAM } from '@space-station/shared'
import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'
import {
  createTRPCClient,
  createWSClient,
  httpBatchLink,
  httpLink,
  splitLink,
  TRPCClientError,
  wsLink,
} from '@trpc/client'
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server'
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query'
import { readSessionKey, sessionKeyHeaders } from './session-key'

export type RouterOutputs = inferRouterOutputs<AppRouter>
export type RouterInputs = inferRouterInputs<AppRouter>

export function errorCode(err: unknown): string | undefined {
  return err instanceof TRPCClientError ? (err.data as { code?: string } | undefined)?.code : undefined
}

export function errorMessage(err: unknown): string {
  if (err instanceof TRPCClientError) {
    const issues = (err.data as { issues?: { path: string; message: string }[] | null } | undefined)?.issues
    if (issues?.length) return issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('\n')
    return err.message
  }
  return err instanceof Error ? err.message : String(err)
}

let onSignedOut: (() => void) | null = null

/** Sets what happens when the server says the session is gone; main.tsx sends the user to sign in. */
export function handleSignedOut(fn: () => void): void {
  onSignedOut = fn
}

/**
 * Whether `err` says the session is gone (signed out in another tab, revoked, expired); if so, it is handed on.
 * Every query and mutation reports here, and so do the live updates.
 */
export function signedOut(err: unknown): boolean {
  if (errorCode(err) !== 'UNAUTHORIZED') return false
  onSignedOut?.()
  return true
}

/** The session is gone, as a socket of its own says (the Terminal tab's, closed with 4401): hands it on. */
export function sessionEnded(): void {
  onSignedOut?.()
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (err) => {
      signedOut(err)
    },
  }),
  mutationCache: new MutationCache({
    onError: (err) => {
      signedOut(err)
    },
  }),
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: true,
      retry: (count, err) => {
        const code = errorCode(err)
        if (code === 'UNAUTHORIZED' || code === 'NOT_FOUND' || code === 'FORBIDDEN' || code === 'BAD_REQUEST')
          return false
        return count < 2
      },
    },
  },
})

const wsUrl = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/api/trpc`

/** Logs, live status and deploy progress share this one WebSocket (no per-stream connections). */
export const wsClient = createWSClient({
  url: wsUrl,
  // the session key of a plain-HTTP session (lib/session-key.ts): the socket's first message, never its URL
  connectionParams: () => {
    const key = readSessionKey()
    return key ? { [SESSION_KEY_PARAM]: key } : null
  },
  lazy: { enabled: true, closeMs: 5_000 },
  retryDelayMs: (attempt) => Math.min(500 * 2 ** attempt, 10_000),
  keepAlive: { enabled: true, intervalMs: 20_000, pongTimeoutMs: 10_000 },
})

/**
 * Batched queries answer together, when the slowest is done. A slow query (`docker system df`) opts out with
 * {@link UNBATCHED}, so the queries next to it don't wait for it. So do the procedures that wait on an outside
 * service ({@link callsOutside}).
 */
export const UNBATCHED = { trpc: { context: { skipBatch: true } } }

/**
 * Procedures that call GitHub, Docker Hub, a DNS provider or a notification channel's server, which can take seconds
 * to answer, or time out.
 */
function callsOutside(path: string): boolean {
  return (
    (path.startsWith('github.') && path !== 'github.status') ||
    path === 'images.search' ||
    path === 'images.tags' ||
    path === 'domains.providerZones' ||
    path === 'notifications.test'
  )
}

/**
 * Queries that read a volume's files, in the volume's helper container (the server's docker/volume-files.ts): a second
 * or more when the helper has to start first. They are batched with each other only (the folders of a tree are listed
 * together), so the rest of a page does not wait for them.
 */
const readsFiles = (path: string): boolean =>
  path === 'files.list' || path === 'files.read' || path === 'files.count'

/**
 * A query whose input can be long: every reference of a table, with the values of a draft's variables they reach.
 * A query's input is in its URL, and one over the batch's `maxURLLength` is never sent, so this one is a POST with the
 * input in its body (`allowMethodOverride` in the server's http/server.ts).
 */
const hasLongInput = (path: string): boolean => path === 'variables.resolve'

export const trpcClient = createTRPCClient<AppRouter>({
  links: [
    splitLink({
      condition: (op) => op.type === 'subscription',
      true: wsLink({ client: wsClient }),
      false: splitLink({
        condition: (op) => hasLongInput(op.path),
        true: httpLink({ url: '/api/trpc', headers: sessionKeyHeaders, methodOverride: 'POST' }),
        false: splitLink({
          condition: (op) => op.context.skipBatch === true || callsOutside(op.path),
          true: httpLink({ url: '/api/trpc', headers: sessionKeyHeaders }),
          false: splitLink({
            condition: (op) => readsFiles(op.path),
            // a link of its own is a batch of its own
            true: httpBatchLink({ url: '/api/trpc', maxURLLength: 4000, headers: sessionKeyHeaders }),
            false: httpBatchLink({ url: '/api/trpc', maxURLLength: 4000, headers: sessionKeyHeaders }),
          }),
        }),
      }),
    }),
  ],
})

/** Query/mutation option factories usable both in components and in route loaders. */
export const trpc = createTRPCOptionsProxy<AppRouter>({ client: trpcClient, queryClient })

/** The WebSocket's session is fixed when it connects, so reconnect after signing in or out. */
export function resetRealtime(): void {
  wsClient.close()
}
