import type { QueryClient } from '@tanstack/react-query'
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  type ErrorComponentProps,
  Link,
  Outlet,
  redirect,
  useRouter,
} from '@tanstack/react-router'
import { z } from 'zod'
import { AppLayout } from '@/components/app-layout'
import { ThemeSync } from '@/components/theme-sync'
import { Button } from '@/components/ui/button'
import { SORT_KEYS } from '@/lib/resources'
import { SERVICE_TABS } from '@/lib/service-tabs'
import { errorCode, errorMessage, trpc } from '@/lib/trpc'
import { LoginPage, SetupPage } from '@/pages/auth'
import { DomainsPage } from '@/pages/domains'
import { NetworksPage } from '@/pages/networks'
import { ProjectPage } from '@/pages/project'
import { ProjectSettingsPage } from '@/pages/project-settings'
import { ProjectsPage } from '@/pages/projects'
import { ResourcesPage } from '@/pages/resources'
import { SettingsPage } from '@/pages/settings'
import { SystemPage } from '@/pages/system'
import { VolumesPage } from '@/pages/volumes'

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

/** In place of a route that failed: its sign-in check got no answer, or the page crashed. */
function RouteError({ error }: ErrorComponentProps) {
  const router = useRouter()
  return (
    <div className="flex min-h-[50svh] flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <p className="font-medium">This page could not be shown</p>
      <p className="max-w-lg whitespace-pre-line text-muted-foreground text-sm">{errorMessage(error)}</p>
      <div className="flex gap-2">
        {/* reloads the routes, and with them the failed one */}
        <Button size="sm" onClick={() => void router.invalidate()}>
          Retry
        </Button>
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
  component: SetupPage,
  beforeLoad: async ({ context }) => {
    const s = await authState(context.queryClient)
    if (!s.needsSetup) throw redirect({ to: s.user ? '/projects' : '/login' })
  },
})

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  component: LoginPage,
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
  component: AppLayout,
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
  component: ProjectsPage,
})

export const projectRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/projects/$projectSlug',
  component: ProjectPage,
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
  component: ProjectSettingsPage,
})

const domainsRoute = createRoute({ getParentRoute: () => appRoute, path: '/domains', component: DomainsPage })
const networksRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/networks',
  component: NetworksPage,
})
const volumesRoute = createRoute({ getParentRoute: () => appRoute, path: '/volumes', component: VolumesPage })
/** Every service's CPU and memory (pages/resources.tsx); the table's sort is in the URL, so Back keeps it. */
const resourcesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/resources',
  component: ResourcesPage,
  validateSearch: z.object({
    sort: z.enum(SORT_KEYS).optional().catch(undefined),
    dir: z.enum(['asc', 'desc']).optional().catch(undefined),
  }),
})
const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings',
  component: SettingsPage,
})
const systemRoute = createRoute({ getParentRoute: () => appRoute, path: '/system', component: SystemPage })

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
    resourcesRoute,
    settingsRoute,
    systemRoute,
  ]),
])

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0,
    // every route: inside the layout, a failed page keeps the sidebar
    defaultErrorComponent: RouteError,
    scrollRestoration: true,
  })
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>
  }
}
