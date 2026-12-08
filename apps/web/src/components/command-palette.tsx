import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import { type LinkOptions, useNavigate, useParams } from '@tanstack/react-router'
import { Braces, FolderKanban, FolderPlus, LogOut, type LucideIcon, Plus, Rocket, Search } from 'lucide-react'
import {
  createContext,
  Fragment,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react'
import { ServiceStatusBadge } from '@/components/status'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '@/components/ui/command'
import { Kbd, KbdGroup } from '@/components/ui/kbd'
import { useSidebar } from '@/components/ui/sidebar'
import { NewProjectDialog } from '@/features/new-project-dialog'
import { NewServiceDialog } from '@/features/new-service-dialog'
import { ServiceIcon } from '@/lib/icons'
import { type PaletteEntry, rankGroups } from '@/lib/palette-score'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'

/** A page of the app, as the sidebar lists it. */
export interface PaletteLink {
  to: NonNullable<LinkOptions['to']>
  label: string
  icon: LucideIcon
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent)

/** Cmd+K on a Mac, Ctrl+K elsewhere. `code` covers keyboard layouts whose K key types another letter. */
function isShortcut(e: KeyboardEvent): boolean {
  const k = e.key === 'k' || e.key === 'K' || (e.code === 'KeyK' && !/^[a-z]$/i.test(e.key))
  return k && !e.altKey && !e.shiftKey && (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)
}

const OpenPalette = createContext<() => void>(() => {})

type Form = { kind: 'project' } | { kind: 'service'; projectSlug: string }

/**
 * Cmd+K (Ctrl+K elsewhere), from anywhere in the signed-in app, even inside an input: jump to a project, service or
 * page, or run a common action. It wraps the layout so that the top bar's button can open it.
 */
export function CommandPalette({
  pages,
  onSignOut,
  children,
}: {
  pages: readonly PaletteLink[]
  onSignOut: () => void
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  // the New project / New service dialogs it opens; they stay mounted after closing so they can animate out
  const [form, setForm] = useState<Form | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const { isMobile, setOpenMobile } = useSidebar()
  // `open` for the event handlers, without resubscribing; false as soon as the palette starts closing
  const isOpen = useRef(false)
  // The dialog has no trigger for Radix to refocus, so a dismissed palette sends focus back to where it was itself.
  const returnFocus = useRef<HTMLElement | null>(null)
  const dismissed = useRef(false)

  const show = useCallback(() => {
    if (isOpen.current) return
    // reopened while still closing: keep the spot from before
    if (!dismissed.current) {
      const el = document.activeElement
      returnFocus.current = el instanceof HTMLElement && el !== document.body ? el : null
    }
    dismissed.current = false
    isOpen.current = true
    setOpen(true)
  }, [])

  // Escape, a click outside or the shortcut again
  const dismiss = useCallback(() => {
    if (!isOpen.current) return
    isOpen.current = false
    dismissed.current = true
    setOpen(false)
  }, [])

  // Runs when the dialog's content unmounts after its exit animation, so the focus trap and the aria-hidden on the
  // page are gone by then.
  const restoreFocus = useCallback(() => {
    if (!dismissed.current) return
    dismissed.current = false
    const el = returnFocus.current
    returnFocus.current = null
    if (el)
      setTimeout(() => {
        if (el.isConnected) el.focus()
      })
  }, [])

  // Choosing an item closes the palette first, then goes there: the page, sheet or dialog it opens takes the focus.
  const choose = useCallback(
    (run: () => void) => {
      // an Enter or click that reaches a palette already on its way out
      if (!isOpen.current) return
      isOpen.current = false
      dismissed.current = false
      returnFocus.current = null
      setOpen(false)
      if (isMobile) setOpenMobile(false)
      run()
    },
    [isMobile, setOpenMobile],
  )

  const startForm = useCallback((next: Form) => {
    setForm(next)
    setFormOpen(true)
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isShortcut(e) || e.isComposing) return
      // capture phase: runs before inputs and cmdk (whose Ctrl+K moves the selection up) and keeps the browser's
      // own Ctrl+K (its search bar) from running
      e.preventDefault()
      if (e.repeat) return
      if (isOpen.current) dismiss()
      else show()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [show, dismiss])

  return (
    <OpenPalette.Provider value={show}>
      {children}
      {/* CommandDialog renders its screen-reader title and description here, outside its portal. Hidden, they still
          name and describe the dialog (aria-labelledby reads hidden elements) but don't linger in the page. */}
      <div hidden>
        <CommandDialog
          open={open}
          onOpenChange={(o) => {
            if (!o) dismiss()
          }}
          title="Command palette"
          description="Search projects, services and pages, or run an action."
          className="sm:max-w-lg"
        >
          {/* only mounted while the dialog is open, so the data loads when it is first opened */}
          <PaletteBody
            pages={pages}
            choose={choose}
            onClosed={restoreFocus}
            onNewProject={() => startForm({ kind: 'project' })}
            onNewService={(projectSlug) => startForm({ kind: 'service', projectSlug })}
            onSignOut={onSignOut}
          />
        </CommandDialog>
      </div>
      {form?.kind === 'project' && <NewProjectDialog open={formOpen} onOpenChange={setFormOpen} />}
      {form?.kind === 'service' && (
        <NewServiceForm
          key={form.projectSlug}
          projectSlug={form.projectSlug}
          open={formOpen}
          onOpenChange={setFormOpen}
        />
      )}
    </OpenPalette.Provider>
  )
}

type PaletteService = RouterOutputs['projects']['allServices'][number]

/** A line of the palette: what the search matches (lib/palette-score.ts), what it shows and what choosing it does. */
interface Entry extends PaletteEntry {
  content: ReactNode
  onSelect: () => void
}

function PaletteBody({
  pages,
  choose,
  onClosed,
  onNewProject,
  onNewService,
  onSignOut,
}: {
  pages: readonly PaletteLink[]
  choose: (run: () => void) => void
  onClosed: () => void
  onNewProject: () => void
  onNewService: (projectSlug: string) => void
  onSignOut: () => void
}) {
  useEffect(() => onClosed, [onClosed])
  const navigate = useNavigate()
  const projectSlug = useParams({ strict: false, select: (p) => p.projectSlug })
  const [search, setSearch] = useState('')
  // the same queries as the sidebar and the project page, so live updates refresh them while the palette is open
  const projects = useQuery(trpc.projects.list.queryOptions())
  const current = useQuery(trpc.projects.get.queryOptions(projectSlug ? { slug: projectSlug } : skipToken))
  // every service of every project; it loads when the palette first opens, and live updates refresh it like the rest
  const allServices = useQuery(trpc.projects.allServices.queryOptions())
  const here = current.data

  // the open project's services first
  const all = allServices.data ?? []
  const services = [
    ...all.filter((s) => s.projectSlug === projectSlug),
    ...all.filter((s) => s.projectSlug !== projectSlug),
  ]
  const loadError = projects.error ?? allServices.error

  const openService = (s: PaletteService) =>
    choose(
      () =>
        void navigate({
          to: '/projects/$projectSlug',
          params: { projectSlug: s.projectSlug },
          search: { service: s.slug },
          // one of the open project's: its page stays where it is scrolled to
          resetScroll: s.projectSlug !== projectSlug,
        }),
    )

  // the open project's actions, which only change its page's search: that page stays where it is scrolled to
  const actions: Entry[] = []
  if (here) {
    if (here.stagedCount > 0)
      actions.push({
        value: 'action:review',
        action: true,
        keywords: ['Review staged changes', 'deploy apply', here.name],
        onSelect: () =>
          choose(
            () =>
              void navigate({
                to: '/projects/$projectSlug',
                params: { projectSlug: here.slug },
                search: (prev) => ({ ...prev, review: true }),
                resetScroll: false,
              }),
          ),
        content: (
          <>
            <Rocket />
            Review staged changes <InProject name={here.name} />
          </>
        ),
      })
    actions.push(
      {
        value: 'action:new-service',
        action: true,
        keywords: ['New service', 'add create', here.name],
        onSelect: () => choose(() => onNewService(here.slug)),
        content: (
          <>
            <Plus />
            New service <InProject name={here.name} />
          </>
        ),
      },
      {
        value: 'action:shared-variables',
        action: true,
        keywords: ['Shared variables', 'environment env', here.name],
        onSelect: () =>
          choose(
            () =>
              void navigate({
                to: '/projects/$projectSlug',
                params: { projectSlug: here.slug },
                search: (prev) => ({ ...prev, shared: true }),
                resetScroll: false,
              }),
          ),
        content: (
          <>
            <Braces />
            Shared variables <InProject name={here.name} />
          </>
        ),
      },
    )
  }
  actions.push(
    {
      value: 'action:new-project',
      action: true,
      keywords: ['New project', 'add create'],
      onSelect: () => choose(onNewProject),
      content: (
        <>
          <FolderPlus />
          New project
        </>
      ),
    },
    {
      value: 'action:sign-out',
      action: true,
      keywords: ['Sign out', 'log out logout'],
      onSelect: () => choose(onSignOut),
      content: (
        <>
          <LogOut />
          Sign out
        </>
      ),
    },
  )

  // Matched and ranked here, not by cmdk (shouldFilter={false}): cmdk keeps the groups in this order and highlights
  // the first match, so an action that merely contains the typed letters would come before the project, service or
  // page they name, and Enter would run it
  const groups = rankGroups<Entry>(
    [
      { heading: 'Actions', entries: actions },
      {
        heading: 'Projects',
        entries: (projects.data ?? []).map((p) => ({
          value: `project:${p.id}`,
          keywords: [p.name, p.slug],
          onSelect: () =>
            choose(() => void navigate({ to: '/projects/$projectSlug', params: { projectSlug: p.slug } })),
          content: (
            <>
              <FolderKanban />
              <span className="truncate">{p.name}</span>
              {/* the sidebar's mark for staged changes */}
              {p.staged > 0 && <CommandShortcut className="size-1.5 shrink-0 rounded-full bg-staged" />}
            </>
          ),
        })),
      },
      {
        heading: 'Services',
        entries: services.map((s) => ({
          value: `service:${s.id}`,
          keywords: [s.name, s.slug, s.projectName],
          onSelect: () => openService(s),
          content: (
            <>
              <ServiceIcon icon={s.icon} seed={s.slug} size="sm" />
              <span className="truncate">{s.name}</span>{' '}
              <span className="truncate text-muted-foreground text-xs">{s.projectName}</span>{' '}
              <CommandShortcut className="tracking-normal">
                <ServiceStatusBadge status={s.status} />
              </CommandShortcut>
            </>
          ),
        })),
      },
      {
        heading: 'Pages',
        entries: pages.map((p) => ({
          value: `page:${p.to}`,
          keywords: [p.label],
          onSelect: () => choose(() => void navigate({ to: p.to })),
          content: (
            <>
              <p.icon />
              {p.label}
            </>
          ),
        })),
      },
    ],
    search,
  )

  return (
    <Command label="Search projects, services, pages and actions" shouldFilter={false} loop>
      <CommandInput
        placeholder="Search projects, services, pages…"
        value={search}
        onValueChange={setSearch}
      />
      <CommandList className="max-h-[min(26rem,60vh)]">
        <CommandEmpty>
          {loadError
            ? errorMessage(loadError)
            : projects.isPending || allServices.isPending
              ? 'Loading…'
              : 'No results found.'}
        </CommandEmpty>
        {groups.map((g, i) => (
          <Fragment key={g.heading}>
            {i > 0 && <CommandSeparator />}
            <CommandGroup heading={g.heading}>
              {g.entries.map((e) => (
                <CommandItem key={e.value} value={e.value} onSelect={e.onSelect}>
                  {e.content}
                </CommandItem>
              ))}
            </CommandGroup>
          </Fragment>
        ))}
      </CommandList>
    </Command>
  )
}

function InProject({ name }: { name: string }) {
  return <span className="truncate text-muted-foreground">in {name}</span>
}

/** The project page's New service dialog, for the open project; like the page, it then shows the new variables. */
function NewServiceForm({
  projectSlug,
  open,
  onOpenChange,
}: {
  projectSlug: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const openSlug = useParams({ strict: false, select: (p) => p.projectSlug })
  // only while open: the form stays mounted after it closes (to animate out), and a query of a page that isn't shown
  // would be refetched on every live update. The cached project still shows the closing dialog
  const project = useQuery({ ...trpc.projects.get.queryOptions({ slug: projectSlug }), enabled: open })
  const p = project.data
  if (!p) return null
  return (
    <NewServiceDialog
      projectId={p.id}
      projectSlug={p.slug}
      existingSlugs={p.services.map((s) => s.slug)}
      open={open}
      onOpenChange={onOpenChange}
      onCreated={async (slug) => {
        // the project page closes the sheet of a service its list doesn't have (yet): refetch the list first
        await qc.invalidateQueries({ queryKey: trpc.projects.get.queryKey({ slug: p.slug }) })
        await navigate({
          to: '/projects/$projectSlug',
          params: { projectSlug: p.slug },
          search: { service: slug, tab: 'variables' },
          // still on that project's page, like the page's own New service: it stays where it is scrolled to
          resetScroll: openSlug !== p.slug,
        })
      }}
    />
  )
}

/** The search-style button in the top bar of every page; on a narrow screen it is just the icon. */
export function CommandPaletteTrigger() {
  const openPalette = useContext(OpenPalette)
  return (
    <Button
      size="sm"
      variant="outline"
      className="text-muted-foreground md:w-48 md:justify-start"
      aria-label="Search and run commands"
      aria-keyshortcuts={IS_MAC ? 'Meta+K' : 'Control+K'}
      onClick={openPalette}
    >
      <Search />
      <span className="hidden flex-1 text-left font-normal md:inline">Search…</span>
      <Shortcut className="hidden md:inline-flex" />
    </Button>
  )
}

function Shortcut({ className }: { className?: string }) {
  return (
    <KbdGroup className={className}>
      <Kbd>{IS_MAC ? '⌘' : 'Ctrl'}</Kbd>
      <Kbd>K</Kbd>
    </KbdGroup>
  )
}
