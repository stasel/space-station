import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router'
import {
  Activity,
  Bell,
  ChevronsUpDown,
  FolderKanban,
  Gauge,
  Globe,
  HardDrive,
  LogOut,
  Network,
  Settings,
} from 'lucide-react'
import type { MouseEvent } from 'react'
import { BrandTile } from '@/components/brand'
import { CommandPalette, type PaletteLink } from '@/components/command-palette'
import { LanIpBanner } from '@/components/lan-ip-banner'
import { Dot, StagedMark } from '@/components/status'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider,
  SidebarRail,
  useSidebar,
} from '@/components/ui/sidebar'
import { type LiveStatus, useLiveUpdates } from '@/lib/live'
import { storeSessionKey } from '@/lib/session-key'
import { resetRealtime, trpc } from '@/lib/trpc'

const NAV = [
  { to: '/domains', label: 'Domains', icon: Globe },
  { to: '/networks', label: 'Networks', icon: Network },
  { to: '/volumes', label: 'Volumes', icon: HardDrive },
  { to: '/resources', label: 'Resources', icon: Gauge },
  { to: '/settings', label: 'Settings', icon: Settings },
  { to: '/system', label: 'System', icon: Activity },
] as const

/** Everything the sidebar links to, and the page behind the top bar's bell, for the command palette. */
const PAGES: readonly PaletteLink[] = [
  { to: '/projects', label: 'Projects', icon: FolderKanban },
  ...NAV,
  { to: '/notifications', label: 'Notifications', icon: Bell },
]

const LIVE: Record<LiveStatus, { label: string; tone: 'success' | 'warning' | 'danger' }> = {
  live: { label: 'Live', tone: 'success' },
  connecting: { label: 'Connecting…', tone: 'warning' },
  reconnecting: { label: 'Reconnecting…', tone: 'warning' },
  offline: { label: 'Offline', tone: 'danger' },
}

/** Whether `pathname` is `path` or a page below it, whole path segments only ("/projects/app" is not "/projects/a"). */
function within(pathname: string, path: string): boolean {
  return pathname === path || pathname.startsWith(`${path}/`)
}

export function AppLayout() {
  const live = useLiveUpdates()
  const signOut = useSignOut()
  return (
    <SidebarProvider>
      <CommandPalette pages={PAGES} onSignOut={signOut}>
        <AppSidebar live={live} />
        {/* the banner hands the focus to the main landmark when it closes: no outline around the whole page */}
        <SidebarInset className="min-w-0 outline-none">
          <LanIpBanner />
          <Outlet />
        </SidebarInset>
      </CommandPalette>
    </SidebarProvider>
  )
}

/**
 * Signs out and forgets everything the pages loaded. auth.state is emptied and asked for again rather than removed:
 * ThemeSync, mounted once for the whole app, goes on watching the query it started with, so with a new one it would
 * miss a change of the accent colour after signing in again in this tab.
 */
function useSignOut(): () => void {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const logout = useMutation(
    trpc.auth.logout.mutationOptions({
      onSettled: async () => {
        storeSessionKey(null)
        resetRealtime()
        const auth = qc.getQueryCache().find({ queryKey: trpc.auth.state.queryKey() })
        qc.removeQueries({ predicate: (q) => q !== auth })
        qc.getMutationCache().clear()
        void qc.resetQueries({ queryKey: trpc.auth.state.queryKey() })
        await navigate({ to: '/login' })
      },
    }),
  )
  return logout.mutate
}

function AppSidebar({ live }: { live: LiveStatus }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const projects = useQuery(trpc.projects.list.queryOptions())
  const { setOpenMobile } = useSidebar()
  // On a phone the sidebar is a sheet over the page: a click on any link in it closes it, on the open page's own too,
  // which changes no address. The user menu's Settings counts: React passes its click up to the footer, though the
  // menu is drawn outside the sidebar
  const closeOnLink = (e: MouseEvent) => {
    if (e.target instanceof Element && e.target.closest('a')) setOpenMobile(false)
  }
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader onClick={closeOnLink}>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" asChild>
              <Link to="/projects">
                <BrandTile />
                <span className="grid flex-1 text-left leading-tight">
                  <span className="truncate font-semibold">Space station</span>
                  <span className="flex items-center gap-1.5 truncate text-muted-foreground text-xs">
                    <Dot tone={LIVE[live].tone} className="size-1.5" />
                    {LIVE[live].label}
                  </span>
                </span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent onClick={closeOnLink}>
        <SidebarGroup>
          <SidebarGroupLabel>Workspace</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton asChild isActive={pathname === '/projects'} tooltip="Projects">
                  <Link to="/projects">
                    <FolderKanban />
                    <span>Projects</span>
                  </Link>
                </SidebarMenuButton>
                {(projects.data?.length ?? 0) > 0 && (
                  <SidebarMenuSub>
                    {projects.data?.map((p) => (
                      <SidebarMenuSubItem key={p.id}>
                        <SidebarMenuSubButton asChild isActive={within(pathname, `/projects/${p.slug}`)}>
                          <Link to="/projects/$projectSlug" params={{ projectSlug: p.slug }}>
                            <span className="truncate">{p.name}</span>
                            {p.staged > 0 && <StagedMark />}
                          </Link>
                        </SidebarMenuSubButton>
                      </SidebarMenuSubItem>
                    ))}
                  </SidebarMenuSub>
                )}
              </SidebarMenuItem>
              {NAV.map((item) => (
                <SidebarMenuItem key={item.to}>
                  <SidebarMenuButton asChild isActive={within(pathname, item.to)} tooltip={item.label}>
                    <Link to={item.to}>
                      <item.icon />
                      <span>{item.label}</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter onClick={closeOnLink}>
        <UserMenu />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}

function UserMenu() {
  const state = useQuery(trpc.auth.state.queryOptions())
  const signOut = useSignOut()
  const name = state.data?.user?.username ?? ''
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton size="lg">
              <span className="flex size-8 items-center justify-center rounded-lg bg-accent font-medium text-sm uppercase">
                {name.slice(0, 1)}
              </span>
              <span className="grid flex-1 text-left text-sm leading-tight">
                <span className="truncate font-medium">{name}</span>
                <span className="truncate text-muted-foreground text-xs">Administrator</span>
              </span>
              <ChevronsUpDown className="ml-auto size-4" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-56">
            <DropdownMenuLabel className="font-normal text-muted-foreground text-xs">
              Signed in as {name}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild>
              <Link to="/settings">
                <Settings />
                Settings
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => signOut()}>
              <LogOut />
              Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
