import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi, Link } from '@tanstack/react-router'
import { Braces, FileUp, Plus, Settings, TriangleAlert } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { InfoTip, LoadError, Loading } from '@/components/common'
import { PageHeader } from '@/components/page'
import { ProjectSwitcher } from '@/components/project-switcher'
import { StagedPill } from '@/components/staged-pill'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Spinner } from '@/components/ui/spinner'
import { ImportDialog } from '@/features/import-dialog'
import { NewServiceDialog } from '@/features/new-service-dialog'
import { ProjectCanvas } from '@/features/project-canvas'
import { openCanvasMenu, ProjectCanvasMenu } from '@/features/project-canvas-menu'
import { ServiceSheet } from '@/features/service-sheet'
import { ReviewDialog, StagedBar } from '@/features/staged-changes'
import { VariablesEditor } from '@/features/variables'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { sheetTab } from '@/lib/service-tabs'
import { errorMessage, trpc } from '@/lib/trpc'

const route = getRouteApi('/app/projects/$projectSlug')

export function ProjectPage() {
  const { projectSlug } = route.useParams()
  const search = route.useSearch()
  const navigate = route.useNavigate()
  const qc = useQueryClient()
  const project = useQuery(trpc.projects.get.queryOptions({ slug: projectSlug }))
  const [adding, setAdding] = useState(false)
  // a Compose file or docker run commands, staged as services of this project
  const [importing, setImporting] = useState(false)
  // the New service dialog's tab: the canvas menu offers a GitHub repository too
  const [addKind, setAddKind] = useState<'image' | 'github'>('image')
  const newService = (kind: 'image' | 'github') => {
    setAddKind(kind)
    setAdding(true)
  }
  // The page stays mounted when the project changes underneath it (Back, the palette): its dialogs close instead of
  // going on with the other project
  const [dialogsOf, setDialogsOf] = useState(projectSlug)
  if (dialogsOf !== projectSlug) {
    setDialogsOf(projectSlug)
    setAdding(false)
    setImporting(false)
  }
  const sharedFocus = useReturnFocus()
  /** The canvas menu's trigger layer, under the canvas, which opens the menu on it (openCanvasMenu). */
  const canvasMenu = useRef<HTMLDivElement>(null)

  const p = project.data
  const selected = p?.services.find((s) => s.slug === search.service)
  const crumbs = [
    { label: 'Projects', to: '/projects' },
    {
      label: p?.name ?? projectSlug,
      control: <ProjectSwitcher slug={projectSlug} name={p?.name ?? projectSlug} />,
    },
  ]

  // A request can answer after the user left (a deploy first waits for the staged deletions). What it opens or closes
  // is this project's, so it does nothing then: the router would take them off the page they went to.
  const shownSlug = useRef<string | null>(null)
  useEffect(() => {
    shownSlug.current = projectSlug
    return () => {
      shownSlug.current = null
    }
  }, [projectSlug])
  const stillHere = () => shownSlug.current === projectSlug
  // The open sheet, its tab, the review and the shared variables live in the URL. Changing only them keeps the page
  // where it is scrolled to: the router scrolls every new location to the top.
  const setSearch = async (update: (prev: typeof search) => typeof search) => {
    if (stillHere()) await navigate({ search: update, resetScroll: false })
  }
  // a service just staged (a new one, a duplicate) opens: the effect below closes the sheet of a service the list
  // doesn't have yet, so the list is refetched first
  const openStaged = async (slug: string, tab?: 'environment') => {
    await qc.invalidateQueries({ queryKey: trpc.projects.get.queryKey({ slug: projectSlug }) })
    await setSearch((prev) => ({ ...prev, service: slug, tab, deployment: undefined }))
  }
  // a duplicate staged in another project opens there; that project's list is marked stale
  // first, so its page loads it afresh rather than close the sheet of a service its cached list doesn't have
  const openDuplicate = async (slug: string, inProject: string) => {
    if (inProject === projectSlug) return openStaged(slug)
    await qc.invalidateQueries({ queryKey: trpc.projects.get.queryKey({ slug: inProject }) })
    if (!stillHere()) return
    await navigate({
      to: '/projects/$projectSlug',
      params: { projectSlug: inProject },
      search: { service: slug },
    })
  }

  // A service that disappeared (discarded, deleted) closes its sheet, in place of the history entry that names it,
  // so that Back doesn't land there again. Not while the list is loading: a cached one may not have the service yet
  // (the palette or a link opens one that another tab just added).
  useEffect(() => {
    if (p && !project.isFetching && search.service && !selected)
      void navigate({
        replace: true,
        resetScroll: false,
        search: (prev) => ({ ...prev, service: undefined, tab: undefined, deployment: undefined }),
      })
  }, [p, project.isFetching, search.service, selected, navigate])

  // failed before it ever loaded; a failed refetch keeps the page (and an open sheet or dialog) with a banner
  if (project.error && !p)
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <LoadError
          className="p-8"
          error={project.error}
          retrying={project.isFetching}
          onRetry={() => void project.refetch()}
        />
      </>
    )

  const refreshError = project.error && (
    <Alert variant="destructive" className="pointer-events-auto-unless-modal mb-6 w-fit max-w-full py-2">
      <TriangleAlert />
      <AlertTitle>Could not refresh the project; showing what was last loaded</AlertTitle>
      <AlertDescription className="flex flex-wrap items-center gap-2">
        <span className="whitespace-pre-line">{errorMessage(project.error)}</span>
        <Button
          size="xs"
          variant="outline"
          disabled={project.isFetching}
          onClick={() => void project.refetch()}
        >
          {project.isFetching && <Spinner />}
          Retry
        </Button>
      </AlertDescription>
    </Alert>
  )
  const heading = p && (
    <div className="mb-6">
      {/* can take the focus, like PageTitle's (pageHeading) */}
      <h1
        tabIndex={-1}
        className="pointer-events-auto-unless-modal w-fit font-semibold text-2xl tracking-tight outline-none"
      >
        {p.name}
      </h1>
      {p.description && (
        <p className="pointer-events-auto-unless-modal mt-1 w-fit text-muted-foreground text-sm">
          {p.description}
        </p>
      )}
    </div>
  )
  const stagedBar = p && (
    // one per project: its open confirm must not go on with the project switched to
    <StagedBar
      key={p.id}
      projectId={p.id}
      count={p.stagedCount}
      errors={p.stagedErrors}
      onReview={() => setSearch((prev) => ({ ...prev, review: true }))}
    />
  )

  return (
    <>
      <PageHeader
        crumbs={crumbs}
        status={p && <StagedPill projectSlug={p.slug} count={p.stagedCount} errors={p.stagedErrors} />}
        actions={
          p && (
            <>
              {/* gone in a header narrower than 28rem (a phone), as Import is: they would leave the project's name a
                  letter. Project settings (the gear) has the shared variables too, and the canvas menu and the command
                  palette have Import */}
              <Button
                size="sm"
                variant="ghost"
                className="@max-md/header:hidden"
                onClick={() => setSearch((prev) => ({ ...prev, shared: true }))}
              >
                <Braces />
                {/* in a header narrower than 60rem (components/page.tsx), Shared variables, Import and New service are
                    their icons: with their labels they leave the project's name no room. Their names stay for screen
                    readers. */}
                <span className="sr-only @min-[60rem]/header:not-sr-only">Shared variables</span>
                {p.sharedCount > 0 && <span className="text-muted-foreground">{p.sharedCount}</span>}
              </Button>
              {/* a Compose file or docker run commands, staged into this project, as on the Projects page */}
              <Button
                size="sm"
                variant="ghost"
                className="@max-md/header:hidden"
                onClick={() => setImporting(true)}
              >
                <FileUp />
                <span className="sr-only @min-[60rem]/header:not-sr-only">Import</span>
              </Button>
              <Button size="sm" onClick={() => newService('image')}>
                <Plus />
                <span className="sr-only @min-[60rem]/header:not-sr-only">New service</span>
              </Button>
              {/* the name, shared variables, network, export and delete: the project's own page */}
              <Button size="icon-sm" variant="ghost" asChild>
                <Link
                  to="/projects/$projectSlug/settings"
                  params={{ projectSlug: p.slug }}
                  aria-label="Project settings"
                  title="Project settings"
                >
                  <Settings />
                </Link>
              </Button>
            </>
          )
        }
      />
      {!p ? (
        <div className="canvas-dots relative flex flex-1 flex-col">
          <Loading className="flex-1" />
        </div>
      ) : p.services.length === 0 ? (
        <div className="canvas-dots relative flex flex-1 flex-col">
          <ProjectCanvasMenu project={p} onNewService={newService} onImport={() => setImporting(true)} />
          {/* Over the canvas menu's trigger, and transparent to the pointer where it shows nothing: a right click there
              is on the canvas's empty space. What it shows takes the pointer again, but not while a menu or a dialog is
              open (pointer-events-auto-unless-modal); the staged changes bar's own wrapper lets it through around the
              bar */}
          <div className="pointer-events-none relative mx-auto w-full max-w-7xl flex-1 px-6 py-8">
            {refreshError}
            {heading}
            <Empty className="border border-dashed bg-background/60">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Plus />
                </EmptyMedia>
                <EmptyTitle>Add the first service</EmptyTitle>
                <EmptyDescription>Nothing starts until you deploy.</EmptyDescription>
              </EmptyHeader>
              <EmptyContent className="flex-row justify-center">
                <Button className="pointer-events-auto-unless-modal" onClick={() => newService('image')}>
                  <Plus />
                  New service
                </Button>
                <Button
                  variant="outline"
                  className="pointer-events-auto-unless-modal"
                  onClick={() => setImporting(true)}
                >
                  <FileUp />
                  Import
                </Button>
              </EmptyContent>
            </Empty>
            {stagedBar}
          </div>
        </div>
      ) : (
        // the canvas fills the rest of the window (the layout's column is at least the window's height); the heading
        // and the staged changes bar float over it, transparent to the pointer where they show nothing, as above
        <div className="relative min-h-96 flex-1">
          <ProjectCanvasMenu
            project={p}
            onNewService={newService}
            onImport={() => setImporting(true)}
            trigger={canvasMenu}
          />
          <div className="absolute inset-0 bg-background">
            {/* one per project: a project switch starts from that project's own zoom and pan */}
            <ProjectCanvas
              key={p.id}
              project={p}
              selectedSlug={search.service}
              // on the General tab, whichever tab was open before, or on the tab its menu chose
              onOpen={(slug, tab) =>
                setSearch((prev) => ({ ...prev, service: slug, tab, deployment: undefined }))
              }
              onDuplicated={(slug, inProject) => void openDuplicate(slug, inProject)}
              onCanvasMenu={(x, y) => openCanvasMenu(canvasMenu.current, x, y)}
            />
          </div>
          <div className="pointer-events-none absolute inset-0 flex flex-col px-6 pt-6">
            {refreshError}
            {heading}
            <div className="flex-1" />
            {stagedBar}
          </div>
        </div>
      )}

      {p && (
        <>
          {/* one per project: a project switch starts the next one empty */}
          <NewServiceDialog
            key={p.id}
            projectId={p.id}
            projectSlug={p.slug}
            existingSlugs={p.services.map((s) => s.slug)}
            open={adding}
            onOpenChange={setAdding}
            initialKind={addKind}
            onCreated={(slug) => openStaged(slug, 'environment')}
          />
          <ImportDialog
            key={`import-${p.id}`}
            open={importing}
            onOpenChange={setImporting}
            project={{ id: p.id, slug: p.slug, name: p.name }}
          />
          {selected && (
            <ServiceSheet
              key={selected.id}
              serviceId={selected.id}
              tab={sheetTab(search)}
              deploymentId={search.deployment}
              onClose={() =>
                setSearch((prev) => ({ ...prev, service: undefined, tab: undefined, deployment: undefined }))
              }
              onTab={(tab) =>
                setSearch((prev) => ({
                  ...prev,
                  tab,
                  deployment: tab === 'deployments' ? prev.deployment : undefined,
                }))
              }
              // writes down the tab shown too: a link to a deployment may have none and shows Deployments
              // (sheetTab), which must stay open once the deployment is closed
              onDeployment={(deployment) =>
                setSearch((prev) => ({ ...prev, tab: sheetTab(prev), deployment }))
              }
              onReview={() => setSearch((prev) => ({ ...prev, review: true }))}
              onDuplicated={(slug, inProject) => void openDuplicate(slug, inProject)}
            />
          )}
          <ReviewDialog
            key={`review-${p.id}`}
            projectId={p.id}
            open={!!search.review}
            onOpenChange={(o) => setSearch((prev) => ({ ...prev, review: o || undefined }))}
            onDeployed={() => setSearch((prev) => ({ ...prev, review: undefined }))}
          />
          <Sheet
            open={!!search.shared}
            onOpenChange={(o) => !o && setSearch((prev) => ({ ...prev, shared: undefined }))}
          >
            {/* opened by a plain button, not a trigger of its own: closing it sends the focus back there */}
            <SheetContent className="w-full gap-0 sm:max-w-2xl" {...sharedFocus}>
              <SheetHeader className="border-b">
                {/* what a change does stays in view; how they are used is on demand, beside the title, not in it */}
                <div className="flex items-center gap-1">
                  <SheetTitle>Shared variables</SheetTitle>
                  <InfoTip
                    label="About Shared variables"
                    text="Not injected anywhere by themselves: services use them with `${{shared.KEY}}`."
                  />
                </div>
                <SheetDescription>Changing one redeploys the services that reference it.</SheetDescription>
              </SheetHeader>
              <div className="min-h-0 flex-1 overflow-y-auto p-4">
                <VariablesEditor target={{ kind: 'shared', projectId: p.id }} />
              </div>
            </SheetContent>
          </Sheet>
        </>
      )}
    </>
  )
}
