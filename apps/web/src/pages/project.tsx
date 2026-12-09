import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi, useNavigate } from '@tanstack/react-router'
import { Braces, Download, Ellipsis, Pencil, Plus, Trash2, TriangleAlert } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog, LoadError, Loading } from '@/components/common'
import { PageHeader } from '@/components/page'
import { ProjectSwitcher } from '@/components/project-switcher'
import { StagedPill } from '@/components/staged-pill'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { NewServiceDialog } from '@/features/new-service-dialog'
import { ServiceCard } from '@/features/service-card'
import { ServiceSheet } from '@/features/service-sheet'
import { ReviewDialog, StagedBar } from '@/features/staged-changes'
import { VariablesEditor } from '@/features/variables'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { sheetTab } from '@/lib/service-tabs'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { downloadText } from '@/lib/utils'

const route = getRouteApi('/app/projects/$projectSlug')

type Project = RouterOutputs['projects']['get']

export function ProjectPage() {
  const { projectSlug } = route.useParams()
  const search = route.useSearch()
  const navigate = route.useNavigate()
  const qc = useQueryClient()
  const project = useQuery(trpc.projects.get.queryOptions({ slug: projectSlug }))
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState(false)
  // The page stays mounted when the project changes underneath it (Back, the palette): its dialogs close instead of
  // going on with the other project
  const [dialogsOf, setDialogsOf] = useState(projectSlug)
  if (dialogsOf !== projectSlug) {
    setDialogsOf(projectSlug)
    setAdding(false)
    setEditing(false)
  }
  const sharedFocus = useReturnFocus()

  const p = project.data
  const selected = p?.services.find((s) => s.slug === search.service)
  const crumbs = [
    { label: 'Projects', to: '/projects' },
    {
      label: p?.name ?? projectSlug,
      control: <ProjectSwitcher slug={projectSlug} name={p?.name ?? projectSlug} />,
    },
  ]

  // The open sheet, its tab, the review and the shared variables live in the URL. Changing only them keeps the page
  // where it is scrolled to: the router scrolls every new location to the top.
  const setSearch = (update: (prev: typeof search) => typeof search) =>
    navigate({ search: update, resetScroll: false })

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

  return (
    <>
      <PageHeader
        crumbs={crumbs}
        status={p && <StagedPill projectSlug={p.slug} count={p.stagedCount} errors={p.stagedErrors} />}
        actions={
          p && (
            <>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setSearch((prev) => ({ ...prev, shared: true }))}
              >
                <Braces />
                Shared variables
                {p.sharedCount > 0 && <span className="text-muted-foreground">{p.sharedCount}</span>}
              </Button>
              <Button size="sm" onClick={() => setAdding(true)}>
                <Plus />
                New service
              </Button>
              <ProjectMenu key={p.id} project={p} onEdit={() => setEditing(true)} />
            </>
          )
        }
      />
      <div className="canvas-dots relative flex flex-1 flex-col">
        {!p ? (
          <Loading className="flex-1" />
        ) : (
          <div className="mx-auto w-full max-w-7xl flex-1 px-6 py-8">
            {project.error && (
              <Alert variant="destructive" className="mb-6 py-2">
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
            )}
            <div className="mb-6">
              <h1 className="font-semibold text-2xl tracking-tight">{p.name}</h1>
              {p.description && <p className="mt-1 text-muted-foreground text-sm">{p.description}</p>}
            </div>
            {p.services.length === 0 ? (
              <Empty className="border border-dashed bg-background/60">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Plus />
                  </EmptyMedia>
                  <EmptyTitle>Add the first service</EmptyTitle>
                  <EmptyDescription>
                    Services in this project reach each other by name over a private network. Nothing starts
                    until you deploy.
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button onClick={() => setAdding(true)}>
                    <Plus />
                    New service
                  </Button>
                </EmptyContent>
              </Empty>
            ) : (
              <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
                {p.services.map((s) => (
                  <ServiceCard
                    key={s.id}
                    s={s}
                    selected={s.slug === search.service}
                    // on the General tab, whichever tab was open before
                    onOpen={() =>
                      setSearch((prev) => ({
                        ...prev,
                        service: s.slug,
                        tab: undefined,
                        deployment: undefined,
                      }))
                    }
                  />
                ))}
              </div>
            )}
            <StagedBar
              projectId={p.id}
              count={p.stagedCount}
              errors={p.stagedErrors}
              onReview={() => setSearch((prev) => ({ ...prev, review: true }))}
            />
          </div>
        )}
      </div>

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
            onCreated={async (slug) => {
              // the effect above closes the sheet of a service the list doesn't have yet: refetch the list first
              await qc.invalidateQueries({ queryKey: trpc.projects.get.queryKey({ slug: p.slug }) })
              await setSearch((prev) => ({
                ...prev,
                service: slug,
                tab: 'environment',
                deployment: undefined,
              }))
            }}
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
              // writes down the tab shown too: an old link to a deployment has none and shows Deployments
              // (sheetTab), which must stay open once the deployment is closed
              onDeployment={(deployment) =>
                setSearch((prev) => ({ ...prev, tab: sheetTab(prev), deployment }))
              }
              onReview={() => setSearch((prev) => ({ ...prev, review: true }))}
            />
          )}
          <ReviewDialog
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
                <SheetTitle>Shared variables</SheetTitle>
                <SheetDescription>
                  Not injected anywhere by themselves. Services use them with{' '}
                  <code className="text-primary">{'${{shared.KEY}}'}</code>; changing one redeploys the
                  services that reference it.
                </SheetDescription>
              </SheetHeader>
              <div className="min-h-0 flex-1 overflow-y-auto p-4">
                <VariablesEditor target={{ kind: 'shared', projectId: p.id }} />
              </div>
            </SheetContent>
          </Sheet>
          <EditProjectDialog project={p} open={editing} onOpenChange={setEditing} />
        </>
      )}
    </>
  )
}

function ProjectMenu({ project, onEdit }: { project: Project; onEdit: () => void }) {
  const navigate = useNavigate()
  const [confirm, setConfirm] = useState(false)
  const [exporting, setExporting] = useState(false)
  const del = useMutation(
    trpc.projects.delete.mutationOptions({
      onSuccess: async () => {
        toast.success('Project deleted')
        await navigate({ to: '/projects' })
      },
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="ghost" aria-label="Project actions">
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-max min-w-40">
          <DropdownMenuItem onSelect={onEdit}>
            <Pencil />
            Rename project
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setExporting(true)}>
            <Download />
            Export docker-compose.yml
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabled={project.services.length > 0}
            onSelect={() => setConfirm(true)}
          >
            <Trash2 />
            <span className="flex flex-col">
              Delete project
              {project.services.length > 0 && (
                <span className="text-muted-foreground text-xs">Delete its services first</span>
              )}
            </span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Delete ${project.name}?`}
        description="The project has no services left. Its shared variables are deleted too."
        typeToConfirm={project.slug}
        confirmLabel="Delete project"
        pending={del.isPending}
        onConfirm={() => del.mutate({ id: project.id })}
      />
      <ExportDialog project={project} open={exporting} onOpenChange={setExporting} />
    </>
  )
}

/** Downloads what runs in the project as a Compose file: the way out, should the panel ever be in the way. */
function ExportDialog({
  project,
  open,
  onOpenChange,
}: {
  project: Project
  open: boolean
  onOpenChange: (o: boolean) => void
}) {
  const [secrets, setSecrets] = useState(false)
  const exportCompose = useMutation(
    trpc.projects.exportCompose.mutationOptions({
      onSuccess: (r) => {
        downloadText(r.filename, r.yaml, 'application/yaml')
        const notes = [
          r.omittedSecrets.length
            ? `Put these in a .env file next to it, single-quoted (see its header): ${r.omittedSecrets.join(', ')}`
            : '',
          r.skipped.length ? `Not running, so left out: ${r.skipped.join(', ')}` : '',
        ].filter(Boolean)
        toast.success(`Downloaded ${r.filename}`, {
          description: notes.length ? notes.join('. ') : undefined,
        })
        onOpenChange(false)
      },
    }),
  )
  const resetExport = exportCompose.reset
  useEffect(() => {
    if (!open) return
    setSecrets(false)
    resetExport()
  }, [open, resetExport])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Export as docker-compose.yml</DialogTitle>
          <DialogDescription>
            One Compose file with what runs in {project.name}: each service's running deployment, with its
            image digest or Git commit, variables, ports exposed on the host, volumes, limits and networks. It
            runs the same containers without Space station. Services with no running deployment are left out,
            stopped ones are in a "stopped" profile, and proxied hostnames are listed in its header, for your
            own proxy.
          </DialogDescription>
        </DialogHeader>
        <label className="flex items-start gap-2.5 text-sm">
          <Checkbox checked={secrets} onCheckedChange={(v) => setSecrets(v === true)} className="mt-0.5" />
          <span>
            Include secret values
            <span className="block text-muted-foreground text-xs">
              Off: the file asks for them from a .env file instead. On: they are written in plain text. Every
              export is recorded in the audit log.
            </span>
          </span>
        </label>
        {exportCompose.error && (
          <p className="text-destructive text-sm">{errorMessage(exportCompose.error)}</p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={exportCompose.isPending}
            onClick={() => exportCompose.mutate({ id: project.id, includeSecrets: secrets })}
          >
            {exportCompose.isPending ? <Spinner /> : <Download />}
            Download
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function EditProjectDialog({
  project,
  open,
  onOpenChange,
}: {
  project: Project
  open: boolean
  onOpenChange: (o: boolean) => void
}) {
  const [name, setName] = useState(project.name)
  const [description, setDescription] = useState(project.description)
  // filled in once per opening: live updates refetch the project while the user types (a deploy, a restart)
  const filledFor = useRef<string | null>(null)
  useEffect(() => {
    if (!open) {
      filledFor.current = null
      return
    }
    if (filledFor.current === project.id) return
    filledFor.current = project.id
    setName(project.name)
    setDescription(project.description)
  }, [open, project.id, project.name, project.description])
  const update = useMutation(
    trpc.projects.update.mutationOptions({
      onSuccess: () => {
        toast.success('Saved')
        onOpenChange(false)
      },
    }),
  )
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            update.mutate({ id: project.id, name: name.trim(), description })
          }}
        >
          <DialogHeader>
            <DialogTitle>Rename project</DialogTitle>
            <DialogDescription>
              The slug <span className="font-mono">{project.slug}</span> stays: container and DNS names use
              it.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-5">
            <Field>
              <FieldLabel htmlFor="ep-name">Name</FieldLabel>
              <Input id="ep-name" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field>
              <FieldLabel htmlFor="ep-desc">Description</FieldLabel>
              <Textarea
                id="ep-desc"
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </Field>
            {update.error && <p className="text-destructive text-sm">{errorMessage(update.error)}</p>}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name.trim() || update.isPending}>
              {update.isPending && <Spinner />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
