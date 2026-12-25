import type { QueryClient } from '@tanstack/react-query'
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  type ErrorComponentProps,
  Link,
  lazyRouteComponent,
  Outlet,
  redirect,
  useRouter,
} from '@tanstack/react-router'
import { z } from 'zod'
import { ThemeSync } from '@/components/theme-sync'
import { Button } from '@/components/ui/button'
import { isMissingChunk, whenIdle } from '@/lib/code-chunks'
import { SORT_KEYS } from '@/lib/resources'
import { SERVICE_TABS } from '@/lib/service-tabs'
import { errorCode, errorMessage, trpc } from '@/lib/trpc'

// Each page's code is a chunk of its own, so the first visit after an upgrade starts with little more than the page it
// opens. A navigation keeps the old page on screen until the new one's code is there. When that code is missing (the
// server was upgraded since), lazyRouteComponent reloads the browser once, at the new page's address.

const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: () => (
    <>
      <ThemeSync />
      <Outlet />
    </>
  ),
})

/**
 * Whether the browser is signed in, as the server last said; navigations ask again when that is over 5 s old. A
 * request that gets no answer (the panel restarting, the network gone) keeps the last answer, so a click doesn't
 * break the page: redirects only follow what the server said.
 */
async function authState(qc: QueryClient) {
  const options = { ...trpc.auth.state.queryOptions(), staleTime: 5_000 }
  const known = qc.getQueryData(options.queryKey)
  try {
    // with an answer to fall back on, retries would only hold up the navigation
    return await qc.fetchQuery({ ...options, ...(known && { retry: false }) })
  } catch (err) {
    if (known && errorCode(err) === undefined) return known
    throw err
  }
}

/** In place of a route that failed: its sign-in check got no answer, its code did not load, or the page crashed. */
function RouteError({ error }: ErrorComponentProps) {
  const router = useRouter()
  const missing = isMissingChunk(error)
  return (
    <div className="flex min-h-[50svh] flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <p className="font-medium">This page could not be shown</p>
      <p className="max-w-lg whitespace-pre-line text-muted-foreground text-sm">
        {missing ? 'Space station may have been updated since this page was opened' : errorMessage(error)}
      </p>
      <div className="flex gap-2">
        {missing ? (
          // a retry would not help: a browser remembers an import that failed
          <Button size="sm" onClick={() => window.location.reload()}>
            Reload the page
          </Button>
        ) : (
          // reloads the routes, and with them the failed one
          <Button size="sm" onClick={() => void router.invalidate()}>
            Retry
          </Button>
        )}
        <Button size="sm" variant="outline" asChild>
          <Link to="/projects">Projects</Link>
        </Button>
      </div>
    </div>
  )
}

const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/setup',
  component: lazyRouteComponent(() => import('@/pages/auth'), 'SetupPage'),
  beforeLoad: async ({ context }) => {
    const s = await authState(context.queryClient)
    if (!s.needsSetup) throw redirect({ to: s.user ? '/projects' : '/login' })
  },
})

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  component: lazyRouteComponent(() => import('@/pages/auth'), 'LoginPage'),
  validateSearch: z.object({ redirect: z.string().optional().catch(undefined) }),
  beforeLoad: async ({ context }) => {
    const s = await authState(context.queryClient)
    if (s.needsSetup) throw redirect({ to: '/setup' })
    if (s.user) throw redirect({ to: '/projects' })
  },
})

const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'app',
  component: lazyRouteComponent(() => import('@/components/app-layout'), 'AppLayout'),
  beforeLoad: async ({ context, location }) => {
    const s = await authState(context.queryClient)
    if (s.needsSetup) throw redirect({ to: '/setup' })
    if (!s.user) throw redirect({ to: '/login', search: { redirect: location.href } })
  },
})

const indexRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: '/projects' })
  },
})

const projectsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/projects',
  component: lazyRouteComponent(() => import('@/pages/projects'), 'ProjectsPage'),
})

export const projectRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/projects/$projectSlug',
  component: lazyRouteComponent(() => import('@/pages/project'), 'ProjectPage'),
  // an outdated or hand-edited link (?tab=log, ?review=1) drops the parameter instead of failing the page
  validateSearch: z.object({
    service: z.string().optional().catch(undefined),
    tab: z.enum(SERVICE_TABS).optional().catch(undefined),
    deployment: z.string().optional().catch(undefined),
    review: z.boolean().optional().catch(undefined),
    shared: z.boolean().optional().catch(undefined),
  }),
})

/** The project's own settings: name, shared variables, network, export, delete (pages/project-settings.tsx). */
const projectSettingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/projects/$projectSlug/settings',
  component: lazyRouteComponent(() => import('@/pages/project-settings'), 'ProjectSettingsPage'),
})

const domainsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/domains',
  component: lazyRouteComponent(() => import('@/pages/domains'), 'DomainsPage'),
})
const networksRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/networks',
  component: lazyRouteComponent(() => import('@/pages/networks'), 'NetworksPage'),
})
const volumesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/volumes',
  component: lazyRouteComponent(() => import('@/pages/volumes'), 'VolumesPage'),
})
/** A volume's files in a tree and an editor (pages/volume-files.tsx); the open file is in the URL, so a link opens it. */
const volumeFilesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/volumes/$volume/files',
  component: lazyRouteComponent(() => import('@/pages/volume-files'), 'VolumeFilesPage'),
  validateSearch: z.object({ file: z.string().optional().catch(undefined) }),
})
/** Every service's CPU and memory (pages/resources.tsx); the table's sort is in the URL, so Back keeps it. */
const resourcesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/resources',
  component: lazyRouteComponent(() => import('@/pages/resources'), 'ResourcesPage'),
  validateSearch: z.object({
    sort: z.enum(SORT_KEYS).optional().catch(undefined),
    dir: z.enum(['asc', 'desc']).optional().catch(undefined),
  }),
})
/** What the bell in the top bar opens (pages/notifications.tsx). */
const notificationsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/notifications',
  component: lazyRouteComponent(() => import('@/pages/notifications'), 'NotificationsPage'),
})
const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings',
  component: lazyRouteComponent(() => import('@/pages/settings'), 'SettingsPage'),
})
const systemRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/system',
  component: lazyRouteComponent(() => import('@/pages/system'), 'SystemPage'),
})

const routeTree = rootRoute.addChildren([
  setupRoute,
  loginRoute,
  appRoute.addChildren([
    indexRoute,
    projectsRoute,
    projectRoute,
    projectSettingsRoute,
    domainsRoute,
    networksRoute,
    volumesRoute,
    volumeFilesRoute,
    resourcesRoute,
    notificationsRoute,
    settingsRoute,
    systemRoute,
  ]),
])

export function createAppRouter(queryClient: QueryClient) {
  const router = createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0,
    // every route: inside the layout, a failed page keeps the sidebar
    defaultErrorComponent: RouteError,
    scrollRestoration: true,
  })
  // With the first page on screen, the other pages' code: moving on is then as quick as with one script, and keeps
  // working while the server restarts or after it was upgraded. When this fails, it says nothing until the page is
  // opened (see the top of this file).
  const stop = router.subscribe('onResolved', () => {
    stop()
    whenIdle(() => {
      for (const route of Object.values(router.routesById)) void route.options.component?.preload?.()
    })
  })
  return router
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>
  }
}
