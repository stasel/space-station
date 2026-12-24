import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import { type LinkOptions, useNavigate, useParams } from '@tanstack/react-router'
import {
  BellRing,
  Braces,
  FileUp,
  FolderKanban,
  FolderPlus,
  LogOut,
  type LucideIcon,
  Plus,
  Rocket,
  Search,
  Settings,
} from 'lucide-react'
import {
  createContext,
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { StationMark } from '@/components/brand'
import { pageHeading } from '@/components/page'
import { ServiceStatusBadge, StagedMark } from '@/components/status'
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
import { GLOBAL_VARIABLES_SECTION_ID } from '@/features/global-variables'
import { ImportDialog } from '@/features/import-dialog'
import { NewProjectDialog } from '@/features/new-project-dialog'
import { NewServiceDialog } from '@/features/new-service-dialog'
import { NOTIFICATIONS_SECTION_ID } from '@/features/notification-settings'
import { useProjectPageSlug } from '@/hooks/use-project-page'
import { handOnOpener } from '@/hooks/use-return-focus'
import { atSection, showSection } from '@/hooks/use-section-link'
import { ServiceIcon } from '@/lib/icons'
import { type PaletteEntry, PROJECT_SETTINGS_WORDS, rankGroups } from '@/lib/palette-score'
import { ADDRESS_SECTION_ID } from '@/lib/space-station-address'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { IS_MAC } from '@/lib/utils'

/** A page of the app, as the sidebar lists it. */
export interface PaletteLink {
  to: NonNullable<LinkOptions['to']>
  label: string
  icon: LucideIcon
}

/** Cmd+K on a Mac, Ctrl+K elsewhere. `code` covers keyboard layouts whose K key types another letter. */
function isShortcut(e: KeyboardEvent): boolean {
  const k = e.key === 'k' || e.key === 'K' || (e.code === 'KeyK' && !/^[a-z]$/i.test(e.key))
  return k && !e.altKey && !e.shiftKey && (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)
}

const OpenPalette = createContext<() => void>(() => {})

type Form =
  | { kind: 'project' }
  | { kind: 'service'; projectSlug: string }
  /** The Import dialog: into the project, or as a new one. */
  | { kind: 'import'; project?: { id: string; slug: string; name: string } }

/** An entry chosen: where the focus was before the palette, the page then, and the navigation it started, if any. */
interface Chosen {
  origin: HTMLElement | null
  path: string
  navigation: Promise<unknown> | null
}

/**
 * Where the focus goes once a chosen entry has done its part and the palette is gone, unless what it opened took the
 * focus (a sheet or a dialog, which give it back to `origin` when they close: handOnOpener): the heading of the page
 * it opened, or what had the focus before the palette when it stayed on the page (and that is still there). Without
 * this the focus would be on <body>, and the next Tab would start over at the sidebar. A page may show its heading
 * only once its data is in, so it waits for it a while.
 */
async function settleFocus({ origin, path, navigation }: Chosen): Promise<void> {
  await navigation?.catch(() => undefined)
  const until = Date.now() + 5000
  for (;;) {
    const active = document.activeElement
    if (active && active !== document.body) return
    const moved = window.location.pathname !== path
    const target = !moved && origin?.isConnected ? origin : pageHeading()
    if (target) {
      target.focus({ preventScroll: true })
      return
    }
    if (Date.now() > until) return
    await new Promise((resolve) => requestAnimationFrame(resolve))
  }
}

/**
 * Cmd+K (Ctrl+K elsewhere), from anywhere in the signed-in app, even inside an input: jump to a project, service or
 * page, or run a common action. It wraps the layout so that the top bar's button can open it. The one exception is a
 * service's terminal, where Ctrl+K is the shell's (it cuts to the end of the line); Cmd+K opens the palette there too.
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
  // what a chosen entry does once the palette is gone (`choose`)
  const afterClose = useRef<(() => void) | null>(null)
  // the entry chosen, for where the focus goes once the palette is gone (settleFocus)
  const chosen = useRef<Chosen | null>(null)
  // the palette's content, for handOnOpener
  const body = useRef<HTMLDivElement>(null)

  const show = useCallback(() => {
    if (isOpen.current) return
    // reopened while still closing: keep the spot from before
    if (!dismissed.current) {
      const el = document.activeElement
      returnFocus.current = el instanceof HTMLElement && el !== document.body ? el : null
    }
    dismissed.current = false
    // reopened before an entry chosen last time got to run: that choice is over
    afterClose.current = null
    chosen.current = null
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
  // page are gone by then. Its timer runs after Radix's own, which gives the focus back to what had it before.
  const restoreFocus = useCallback(() => {
    const then = afterClose.current
    afterClose.current = null
    const entry = chosen.current
    chosen.current = null
    if (then) {
      setTimeout(then)
      return
    }
    if (entry) {
      setTimeout(() => void settleFocus(entry))
      return
    }
    if (!dismissed.current) return
    dismissed.current = false
    const el = returnFocus.current
    returnFocus.current = null
    if (el)
      setTimeout(() => {
        if (el.isConnected) el.focus()
      })
  }, [])

  // Choosing an item closes the palette first, then goes there: the sheet or dialog it opens takes the focus, and
  // gives it back to where it was before the palette when it closes (handOnOpener); otherwise the page it opened
  // takes it at its heading, or it goes back to where it was (settleFocus). `run` returns the navigation it starts.
  // `then` runs once the palette is gone instead, for a place that is on screen already and takes the focus itself.
  const choose = useCallback(
    (run: () => unknown, then?: () => void) => {
      // an Enter or click that reaches a palette already on its way out
      if (!isOpen.current) return
      isOpen.current = false
      dismissed.current = false
      const origin = returnFocus.current
      returnFocus.current = null
      setOpen(false)
      if (isMobile) setOpenMobile(false)
      afterClose.current = then ?? null
      // what opens from the palette notes the palette's field as its opener, which is gone by the time it closes
      handOnOpener(body.current?.closest('[role="dialog"]') ?? null, () =>
        origin?.isConnected ? origin : pageHeading(),
      )
      const entry: Chosen = { origin, path: window.location.pathname, navigation: null }
      chosen.current = entry
      const started = run()
      if (started instanceof Promise) entry.navigation = started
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
      // left alone, it goes on to the terminal, which keeps it from the browser itself
      if (!IS_MAC && e.target instanceof Element && e.target.closest('[data-terminal]')) return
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
            root={body}
            pages={pages}
            choose={choose}
            onClosed={restoreFocus}
            onNewProject={() => startForm({ kind: 'project' })}
            onNewService={(projectSlug) => startForm({ kind: 'service', projectSlug })}
            onImport={(project) => startForm({ kind: 'import', project })}
            onSignOut={onSignOut}
          />
        </CommandDialog>
      </div>
      {form?.kind === 'project' && <NewProjectDialog open={formOpen} onOpenChange={setFormOpen} />}
      {form?.kind === 'import' && (
        <ImportDialog
          key={form.project?.id ?? 'new'}
          open={formOpen}
          onOpenChange={setFormOpen}
          project={form.project}
        />
      )}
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
  root,
  pages,
  choose,
  onClosed,
  onNewProject,
  onNewService,
  onImport,
  onSignOut,
}: {
  root: Ref<HTMLDivElement>
  pages: readonly PaletteLink[]
  choose: (run: () => unknown, then?: () => void) => void
  onClosed: () => void
  onNewProject: () => void
  onNewService: (projectSlug: string) => void
  onImport: (project?: { id: string; slug: string; name: string }) => void
  onSignOut: () => void
}) {
  useEffect(() => onClosed, [onClosed])
  const navigate = useNavigate()
  // the open project: on its page or its settings page
  const projectSlug = useParams({ strict: false, select: (p) => p.projectSlug })
  // on its page itself: a navigation there that only changes the search keeps the page where it is scrolled to
  const pageSlug = useProjectPageSlug()
  const [search, setSearch] = useState('')
  const input = useRef<HTMLInputElement>(null)
  // whether the user moved the highlight (keys or pointer) since the search last changed
  const moved = useRef(false)
  const selectingFirst = useRef(false)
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
    choose(() =>
      navigate({
        to: '/projects/$projectSlug',
        params: { projectSlug: s.projectSlug },
        search: { service: s.slug },
        // one of the open project's, on its page: the page stays where it is scrolled to
        resetScroll: s.projectSlug !== pageSlug,
      }),
    )

  // the open project's actions; those that only change its page's search keep the page where it is scrolled to when
  // it is open (not from the settings page)
  const actions: Entry[] = []
  if (here) {
    if (here.stagedCount > 0)
      actions.push({
        value: 'action:review',
        action: true,
        keywords: ['Review staged changes', 'deploy apply', here.name],
        onSelect: () =>
          choose(() =>
            navigate({
              to: '/projects/$projectSlug',
              params: { projectSlug: here.slug },
              search: (prev) => ({ ...prev, review: true }),
              resetScroll: here.slug !== pageSlug,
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
        value: 'action:import-here',
        action: true,
        keywords: ['Import Compose file docker run', 'yaml compose.yml', here.name],
        onSelect: () => choose(() => onImport({ id: here.id, slug: here.slug, name: here.name })),
        content: (
          <>
            <FileUp />
            Import Compose file or docker run <InProject name={here.name} />
          </>
        ),
      },
      {
        value: 'action:shared-variables',
        action: true,
        keywords: ['Shared variables', 'environment env', here.name],
        onSelect: () =>
          choose(() =>
            navigate({
              to: '/projects/$projectSlug',
              params: { projectSlug: here.slug },
              search: (prev) => ({ ...prev, shared: true }),
              resetScroll: here.slug !== pageSlug,
            }),
          ),
        content: (
          <>
            <Braces />
            Shared variables <InProject name={here.name} />
          </>
        ),
      },
      {
        value: 'action:project-settings',
        action: true,
        keywords: ['Project settings', PROJECT_SETTINGS_WORDS, here.name],
        onSelect: () =>
          choose(() =>
            navigate({
              to: '/projects/$projectSlug/settings',
              params: { projectSlug: here.slug },
            }),
          ),
        content: (
          <>
            <Settings />
            Project settings <InProject name={here.name} />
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
      value: 'action:import',
      action: true,
      keywords: ['Import Compose file docker run as a new project', 'yaml compose.yml'],
      onSelect: () => choose(() => onImport()),
      content: (
        <>
          <FileUp />
          Import as a new project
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

  /** An entry for a section of the Settings page: `words` are its name and what else people look for it by. */
  const settingsSection = (id: string, Icon: LucideIcon, words: [name: string, others: string]): Entry => ({
    value: `page:/settings#${id}`,
    keywords: words,
    // on its words only, like an action: its many keywords would match stray letters of any search
    action: true,
    onSelect: () =>
      // there already: the router does nothing for the same URL, so it is shown once the palette is gone
      atSection('/settings', id)
        ? choose(
            () => undefined,
            () => showSection(id),
          )
        : choose(() => navigate({ to: '/settings', hash: id })),
    content: (
      <>
        <Icon />
        {words[0]}
      </>
    ),
  })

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
            choose(() => navigate({ to: '/projects/$projectSlug', params: { projectSlug: p.slug } })),
          content: (
            <>
              <FolderKanban />
              <span className="truncate">{p.name}</span>
              {p.staged > 0 && (
                <CommandShortcut className="flex tracking-normal">
                  <StagedMark />
                </CommandShortcut>
              )}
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
              <ServiceIcon icon={s.icon} seed={s.slug} color={s.iconColor} size="sm" />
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
        entries: [
          ...pages.map((p) => ({
            value: `page:${p.to}`,
            keywords: [p.label],
            onSelect: () => choose(() => navigate({ to: p.to })),
            content: (
              <>
                <p.icon />
                {p.label}
              </>
            ),
          })),
          // a section of the Domains page, listed on its own: people look for Space station's own name in other
          // places (Settings, Networks), so the palette finds it by what it is called
          {
            value: `page:/domains#${ADDRESS_SECTION_ID}`,
            // the words people look for it by, the owner's "DNS name for the space station itself" among them
            keywords: ['Space station address', 'own hostname dns name subdomain domain https url'],
            // on its words only, like an action: its many keywords would match stray letters of any search
            action: true,
            onSelect: () =>
              // there already: the router does nothing for the same URL, so it is shown once the palette is gone
              atSection('/domains', ADDRESS_SECTION_ID)
                ? choose(
                    () => undefined,
                    () => showSection(ADDRESS_SECTION_ID),
                  )
                : choose(() => navigate({ to: '/domains', hash: ADDRESS_SECTION_ID })),
            content: (
              <>
                <StationMark />
                Space station address
              </>
            ),
          },
          // sections of the Settings page: the values every project shares (TZ, PUID…), found by what is in them,
          // and where Space station tells of what happens
          settingsSection(GLOBAL_VARIABLES_SECTION_ID, Braces, [
            'Server-wide variables',
            'global env environment TZ timezone PUID PGID',
          ]),
          settingsSection(NOTIFICATIONS_SECTION_ID, BellRing, [
            'Notification channels',
            'ntfy gotify webhook alerts push messages phone channel',
          ]),
        ],
      },
    ],
    search,
  )

  // cmdk highlights the first entry when the search changes, and keeps the highlighted one when the list changes
  // under it: once the services arrive (or a live update) and one ranks first, Enter would still run what was first
  // before. So the highlight follows the first entry until the user moves it. cmdk has no call for that; its Home key
  // does it (and moves aria-activedescendant and scrolls), so it is given one.
  const first = groups[0]?.entries[0]?.value
  useLayoutEffect(() => {
    if (!first || moved.current) return
    selectingFirst.current = true
    try {
      input.current?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }),
      )
    } finally {
      selectingFirst.current = false
    }
  }, [first])
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (!selectingFirst.current && movesHighlight(e)) moved.current = true
  }

  return (
    <Command
      ref={root}
      label="Search projects, services, pages and actions"
      shouldFilter={false}
      loop
      onKeyDown={onKeyDown}
    >
      <CommandInput
        ref={input}
        placeholder="Search projects, services, pages…"
        value={search}
        onValueChange={(value) => {
          // a new search highlights its first entry again
          moved.current = false
          setSearch(value)
        }}
      />
      <CommandList
        className="max-h-[min(26rem,60vh)]"
        // cmdk highlights the entry the pointer moves over
        onPointerMove={(e) => {
          if (e.target instanceof Element && e.target.closest('[cmdk-item]')) moved.current = true
        }}
      >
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

/** The keys cmdk moves the highlight with: the arrows (with Alt or Cmd too), Home, End, and Ctrl+N, J, P, K. */
function movesHighlight(e: ReactKeyboardEvent): boolean {
  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return true
  return e.ctrlKey && ['n', 'j', 'p', 'k'].includes(e.key)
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
  const openSlug = useProjectPageSlug()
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
          search: { service: slug, tab: 'environment' },
          // still on that project's page, like the page's own New service: it stays where it is scrolled to
          resetScroll: openSlug !== p.slug,
        })
      }}
    />
  )
}

/** The search-style button in the top bar of every page; in a header narrower than 48rem it is just the icon. */
export function CommandPaletteTrigger() {
  const openPalette = useContext(OpenPalette)
  return (
    <Button
      size="sm"
      variant="outline"
      className="text-muted-foreground @3xl/header:w-48 @3xl/header:justify-start"
      aria-label="Search and run commands"
      aria-keyshortcuts={IS_MAC ? 'Meta+K' : 'Control+K'}
      onClick={openPalette}
    >
      <Search />
      <span className="hidden flex-1 text-left font-normal @3xl/header:inline">Search…</span>
      <Shortcut className="hidden @3xl/header:inline-flex" />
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
