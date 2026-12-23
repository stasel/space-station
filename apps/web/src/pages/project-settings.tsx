/**
 * A project's settings page, `/projects/$projectSlug/settings`, opened by the gear button of the project page and the
 * command palette: its name and description, its shared variables (the same editor as the project page's Shared
 * variables sheet, so the two always agree), its network's addresses and members (features/network-settings.tsx), a
 * docker-compose.yml export, and the Danger zone, which deletes the project with its services. The sections are a
 * list (SECTIONS) that later settings add to.
 */
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi, Link, useLocation, useNavigate } from '@tanstack/react-router'
import { ArrowLeft, Download, Save, Trash2, TriangleAlert } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog, LabelInfo, LoadError, Loading } from '@/components/common'
import { PageBody, PageHeader, PageTitle, Section, sectionTitleId } from '@/components/page'
import { ProjectSwitcher } from '@/components/project-switcher'
import { StagedPill } from '@/components/staged-pill'
import { Alert, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { ProjectNetworkSettings } from '@/features/network-settings'
import { VariablesEditor } from '@/features/variables'
import { useForgetOnEdit } from '@/hooks/use-forget-on-edit'
import { plural } from '@/lib/format'
import { toastLines } from '@/lib/toast-lines'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { downloadText } from '@/lib/utils'
import { PROJECTS_TITLE_ID } from '@/pages/projects'

const route = getRouteApi('/app/projects/$projectSlug/settings')

type Project = RouterOutputs['projects']['get']

/** A section of the page, in order. Later settings add theirs here. */
interface SettingsSection {
  /**
   * The section's element id, for a link to it (`…/settings#network`: the Networks page links there), and its
   * heading's (sectionTitleId), which takes the focus when the page opens at it (useShowSectionOnArrival).
   */
  id: string
  title: string
  /** A line under the title, for what the section cannot do without (UI text rules in docs/development.md). */
  description?: ReactNode
  /** What the section is for, behind an info button beside its title. */
  info?: string
  render: (project: Project) => ReactNode
}

const SECTIONS: readonly SettingsSection[] = [
  {
    id: 'general',
    title: 'General',
    render: (p) => <GeneralForm project={p} />,
  },
  {
    id: 'shared-variables',
    title: 'Shared variables',
    // what a change does stays in view; how they are used is on demand
    description: 'Changing one redeploys the services that reference it.',
    info: "Not injected anywhere by themselves: services use them with `${{shared.KEY}}`. The same as Shared variables on the project's page.",
    render: (p) => (
      <Card>
        <CardContent>
          <VariablesEditor target={{ kind: 'shared', projectId: p.id }} />
        </CardContent>
      </Card>
    ),
  },
  {
    id: 'network',
    title: 'Network',
    info: "The project's own network, where its services reach each other by name, and the services on it. A subnet set before the first deploy is used when Docker creates the network; one changed later is applied with Recreate network, which reconnects the services in place.",
    render: (p) => <ProjectNetworkSettings projectId={p.id} />,
  },
  {
    id: 'export',
    title: 'Export',
    info: 'One docker-compose.yml with what runs in the project: each service\'s running deployment, with its image digest or Git commit, variables, ports exposed on the host, volumes, limits and networks. It runs the same containers without Space station. Services with no running deployment are left out, stopped ones are in a "stopped" profile, and proxied hostnames are listed in its header, for your own proxy. Every export is recorded in the audit log.',
    render: (p) => <ProjectExportForm project={p} />,
  },
  {
    id: 'danger-zone',
    title: 'Danger zone',
    render: (p) => <DangerZone project={p} />,
  },
]

/**
 * The navigations (the router's history keys) a section was shown for: Back or Forward to one of them leaves the page
 * as the router restores it. Module state, so it outlives the page; a reload starts afresh.
 */
const shownFor = new Set<string>()

/**
 * Scrolls to the section the URL's hash names and moves the focus to its heading, as following a link to an anchor
 * does, once the project has loaded: the router scrolls to a hash only as the page renders, when it may still show
 * its spinner. Once per navigation, as space-station-address.tsx does for its section.
 */
function useShowSectionOnArrival(ready: boolean) {
  const location = useLocation()
  const navigation = location.state.__TSR_key ?? location.href
  useEffect(() => {
    const id = location.hash
    if (!ready || !SECTIONS.some((s) => s.id === id) || shownFor.has(navigation)) return
    shownFor.add(navigation)
    document.getElementById(id)?.scrollIntoView({ block: 'start' })
    document.getElementById(sectionTitleId(id))?.focus({ preventScroll: true })
  }, [ready, location.hash, navigation])
}

export function ProjectSettingsPage() {
  const { projectSlug } = route.useParams()
  const project = useQuery(trpc.projects.get.queryOptions({ slug: projectSlug }))
  // a delete on its way: the project's refetch fails once it is gone, which is no news here
  const deleting = useIsMutating({ mutationKey: trpc.projects.delete.mutationKey() }) > 0
  const p = project.data
  useShowSectionOnArrival(!!p)
  const name = p?.name ?? projectSlug
  const crumbs = [
    { label: 'Projects', to: '/projects' },
    {
      label: name,
      // switching projects stays on the settings
      control: <ProjectSwitcher slug={projectSlug} name={name} to="/projects/$projectSlug/settings" />,
    },
    { label: 'Settings' },
  ]

  return (
    <>
      {/* shared variables edited here are staged: the pill says so and opens the review on the project page */}
      <PageHeader
        crumbs={crumbs}
        status={p && <StagedPill projectSlug={p.slug} count={p.stagedCount} errors={p.stagedErrors} />}
      />
      <PageBody>
        <PageTitle
          title="Project settings"
          actions={
            <Button size="sm" variant="outline" asChild>
              <Link to="/projects/$projectSlug" params={{ projectSlug }}>
                <ArrowLeft />
                Back to project
              </Link>
            </Button>
          }
        />
        {!p ? (
          project.error ? (
            <LoadError
              error={project.error}
              retrying={project.isFetching}
              onRetry={() => void project.refetch()}
            />
          ) : (
            <Loading />
          )
        ) : (
          // one per project: a switch to another project starts its forms afresh
          <div key={p.id}>
            {project.error && !deleting && (
              <Alert variant="destructive" className="mb-6 py-2">
                <TriangleAlert />
                <AlertTitle>Could not refresh the project; showing what was last loaded</AlertTitle>
              </Alert>
            )}
            {SECTIONS.map((section) => (
              <Section
                key={section.id}
                id={section.id}
                title={section.title}
                description={section.description}
                info={section.info}
              >
                {section.render(p)}
              </Section>
            ))}
          </div>
        )}
      </PageBody>
    </>
  )
}

/**
 * The name and description. The slug stays: container, network and DNS names use it. An untouched field follows the
 * stored value, which another tab can change while this one is open.
 */
function GeneralForm({ project }: { project: Project }) {
  const qc = useQueryClient()
  const [nameEdit, setNameEdit] = useState<string | null>(null)
  const [descriptionEdit, setDescriptionEdit] = useState<string | null>(null)
  const name = nameEdit ?? project.name
  const description = descriptionEdit ?? project.description
  const dirty = name.trim() !== project.name || description !== project.description
  const update = useMutation(
    trpc.projects.update.mutationOptions({
      onSuccess: (_r, vars) => {
        toast.success('Saved')
        // At once, so the fields, the crumb and the sidebar show what was saved rather than the old values until the
        // live refetch comes (later, or not at all while the live connection is down)
        const saved = { name: vars.name, description: vars.description }
        qc.setQueryData(trpc.projects.get.queryKey({ slug: project.slug }), (p) => p && { ...p, ...saved })
        qc.setQueryData(trpc.projects.list.queryKey(), (list) =>
          list?.map((x) => (x.id === vars.id ? { ...x, ...saved } : x)),
        )
        // the edits that were saved, unless typed on since
        setNameEdit((e) => (e?.trim() === vars.name ? null : e))
        setDescriptionEdit((e) => (e === vars.description ? null : e))
      },
    }),
  )
  useForgetOnEdit(update.reset, [name, description], update.isPending)
  return (
    <Card>
      <CardContent>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            update.mutate({ id: project.id, name: name.trim(), description })
          }}
        >
          <FieldGroup>
            <Field>
              <LabelInfo
                htmlFor="project-name"
                label="Name"
                info={`The slug \`${project.slug}\` stays: container, network and DNS names use it.`}
                descriptionId="project-name-about"
              />
              <Input
                id="project-name"
                className="max-w-md"
                aria-describedby="project-name-about"
                value={name}
                maxLength={64}
                onChange={(e) => setNameEdit(e.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="project-description">Description</FieldLabel>
              <Textarea
                id="project-description"
                rows={2}
                maxLength={500}
                value={description}
                onChange={(e) => setDescriptionEdit(e.target.value)}
              />
            </Field>
            {update.error && (
              <FieldError className="whitespace-pre-line">{errorMessage(update.error)}</FieldError>
            )}
            <div>
              <Button type="submit" disabled={!dirty || !name.trim() || update.isPending}>
                {update.isPending ? <Spinner /> : <Save />}
                Save
              </Button>
            </div>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  )
}

/**
 * Downloads what runs in the project as one Compose file. Each export is audited, and one with secret values like a
 * reveal.
 */
function ProjectExportForm({ project }: { project: Pick<Project, 'id'> }) {
  const [secrets, setSecrets] = useState(false)
  const exportCompose = useMutation(
    trpc.projects.exportCompose.mutationOptions({
      onSuccess: (r) => {
        downloadText(r.filename, r.yaml, 'application/yaml')
        toast.success(`Downloaded ${r.filename}`, {
          description: toastLines([
            r.omittedSecrets.length
              ? `Put these in a .env file next to it, single-quoted (see its header): ${r.omittedSecrets.join(', ')}.`
              : '',
            r.skipped.length ? `Not running, so left out: ${r.skipped.join(', ')}.` : '',
          ]),
        })
      },
    }),
  )
  return (
    <Card>
      <CardContent className="space-y-4">
        {/* off, the file asks for them from a .env file; on, the risk shows while it holds */}
        <label className="flex items-start gap-2.5 text-sm">
          <Checkbox checked={secrets} onCheckedChange={(v) => setSecrets(v === true)} className="mt-0.5" />
          <span>
            Include secret values
            {secrets && (
              <span className="block text-warning text-xs">They are written in the file in plain text.</span>
            )}
          </span>
        </label>
        {exportCompose.error && (
          <p className="whitespace-pre-line text-destructive text-sm">{errorMessage(exportCompose.error)}</p>
        )}
        <Button
          variant="outline"
          disabled={exportCompose.isPending}
          onClick={() => exportCompose.mutate({ id: project.id, includeSecrets: secrets })}
        >
          {exportCompose.isPending ? <Spinner /> : <Download />}
          Download docker-compose.yml
        </Button>
      </CardContent>
    </Card>
  )
}

function DangerZone({ project }: { project: Project }) {
  const [open, setOpen] = useState(false)
  const count = project.services.length
  return (
    <div className="rounded-xl border border-destructive/30">
      <div className="flex items-center gap-4 px-5 py-4">
        <div className="min-w-0 flex-1">
          <div className="font-medium text-sm">Delete project</div>
          <div className="text-muted-foreground text-xs">
            {count
              ? `Deletes its ${plural(count, 'service')}, shared variables and networks at once, not staged.`
              : 'Deletes its shared variables and networks at once.'}
          </div>
        </div>
        <Button variant="destructive" size="sm" onClick={() => setOpen(true)}>
          <Trash2 />
          Delete project…
        </Button>
      </div>
      <DeleteProjectDialog project={project} open={open} onOpenChange={setOpen} />
    </div>
  )
}

/** What a delete removed and kept, for its toast: a sentence each, as a list (toastLines). */
function deletedSummary(r: RouterOutputs['projects']['delete']): ReactNode {
  return toastLines([
    r.services.length
      ? `Deleted its ${r.services.length === 1 ? 'service' : 'services'} ${r.services.join(', ')}.`
      : '',
    r.removedVolumes.length
      ? `Removed the ${r.removedVolumes.length === 1 ? 'volume' : 'volumes'} ${r.removedVolumes.join(', ')}.`
      : '',
    r.keptVolumes.length
      ? `Kept the ${r.keptVolumes.length === 1 ? 'volume' : 'volumes'} ${r.keptVolumes.join(', ')}.`
      : '',
  ])
}

/**
 * Deletes the project with its services, typed to confirm. It lists what goes, from the server's preview
 * (projects.deletePreview): the services and, with "Also delete its volumes" ticked, the volumes removed and those
 * kept, and why (a service of another project uses one). A busy service holds the delete back, and so does one whose
 * settings cannot be read, which the server refuses to delete (it cannot tell what such a service uses), and which
 * the project page does not show. Afterwards the projects page opens, with the focus on its heading.
 */
function DeleteProjectDialog({
  project,
  open,
  onOpenChange,
}: {
  project: Project
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [withVolumes, setWithVolumes] = useState(false)
  // a delete stops each service first, long enough to leave by Back meanwhile: it must not take the user off the page
  // they went to
  const stillHere = useRef(false)
  useEffect(() => {
    stillHere.current = true
    return () => {
      stillHere.current = false
    }
  }, [])
  const del = useMutation(
    trpc.projects.delete.mutationOptions({
      onSuccess: async (r) => {
        // the list without it at once, so the projects page never shows it (the live refetch follows)
        qc.setQueryData(trpc.projects.list.queryKey(), (list) => list?.filter((x) => x.id !== project.id))
        toast.success(`Deleted ${project.name}`, { description: deletedSummary(r) })
        if (r.failedVolumes.length)
          toast.error(`Could not remove ${plural(r.failedVolumes.length, 'volume')}`, {
            description: toastLines(r.failedVolumes),
          })
        if (stillHere.current) await navigate({ to: '/projects' })
      },
    }),
  )
  // Not while the delete runs: each service deleted refetches it (live updates), which would show the next one as
  // busy and, once the project's row is gone, "Project not found". It keeps what was confirmed; after a failure it
  // loads again and shows what is left.
  const preview = useQuery({
    ...trpc.projects.deletePreview.queryOptions({ id: project.id }),
    enabled: open && !del.isPending,
  })
  // every opening starts with the volumes kept and no error from the last attempt
  const resetDelete = del.reset
  useEffect(() => {
    if (!open) return
    setWithVolumes(false)
    resetDelete()
  }, [open, resetDelete])

  const data = preview.data
  const busy = data?.services.filter((s) => s.busy) ?? []
  const unreadable = data?.services.filter((s) => s.unreadable) ?? []
  const removed = data?.volumes.filter((v) => !v.keptBecause) ?? []
  const kept = data?.volumes.filter((v) => v.keptBecause) ?? []
  // the services the project page knows of until the preview is there (and should it fail): never "no services" then
  const hasServices = (data?.services.length ?? project.services.length) > 0
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Delete ${project.name}?`}
      description={
        hasServices ? (
          <p>
            Right away, not staged: its services stop and are deleted with their containers and HTTP
            addresses, then its shared variables and its networks. This cannot be undone.
          </p>
        ) : (
          <p>The project has no services. Its shared variables and its networks are deleted too.</p>
        )
      }
      typeToConfirm={project.slug}
      confirmLabel="Delete project"
      pending={del.isPending}
      confirmDisabled={!data || busy.length > 0 || unreadable.length > 0}
      onConfirm={(typed) =>
        del.mutate({
          id: project.id,
          deleteServices: true,
          withVolumes: withVolumes && (data?.volumes.length ?? 0) > 0,
          confirm: typed,
        })
      }
      // the page with the button is gone after a delete: the projects page's heading takes the focus
      focusFallback={() => document.getElementById(PROJECTS_TITLE_ID)}
    >
      {preview.error ? (
        <p className="whitespace-pre-line text-destructive text-sm">{errorMessage(preview.error)}</p>
      ) : !data ? (
        <Loading className="py-4" />
      ) : (
        <>
          {data.services.length > 0 && (
            <div className="text-sm">
              <div className="font-medium">
                {data.services.length === 1
                  ? 'The service to delete'
                  : `The ${data.services.length} services to delete`}
              </div>
              <ul aria-label="Services to delete" className="mt-1 flex flex-wrap gap-1.5">
                {data.services.map((s) => (
                  <li key={s.id} className="rounded-md border px-2 py-0.5 font-mono text-xs">
                    {s.slug}
                    {s.busy && <span className="text-warning"> (busy)</span>}
                    {s.unreadable && <span className="text-destructive"> (settings unreadable)</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {busy.length > 0 && (
            <p className="text-warning text-sm">
              {busy.map((s) => s.slug).join(', ')} {busy.length === 1 ? 'is' : 'are'} deploying or busy:
              delete the project once {busy.length === 1 ? 'it is' : 'they are'} done.
            </p>
          )}
          {unreadable.length > 0 && (
            <div className="text-destructive text-sm">
              <p>
                The settings of {unreadable.map((s) => s.slug).join(', ')} cannot be read, so Space station
                cannot tell what {unreadable.length === 1 ? 'it uses' : 'they use'} and cannot delete{' '}
                {unreadable.length === 1 ? 'it' : 'them'} or the project. The server log has the same error.
              </p>
              <ul aria-label="Unreadable settings" className="mt-1 list-disc pl-5 text-xs">
                {unreadable.map((s) => (
                  <li key={s.id}>
                    <span className="font-mono">{s.slug}</span>: {s.unreadable}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {data.volumes.length > 0 && (
            <label className="flex items-start gap-2.5 rounded-lg border border-destructive/30 p-3 text-sm">
              <Checkbox
                className="mt-0.5"
                checked={withVolumes}
                onCheckedChange={(v) => setWithVolumes(v === true)}
              />
              <span className="min-w-0">
                Also delete its volumes
                <span className="block text-muted-foreground text-xs">
                  The volumes its services were deployed with. Their folders are deleted, and the data in them
                  is gone for good. A volume a service of another project mounts is kept.
                </span>
                {withVolumes ? (
                  <>
                    {removed.length > 0 && (
                      <span className="mt-2 block text-xs">
                        To delete:{' '}
                        <span className="font-mono">{removed.map((v) => v.volume).join(', ')}</span>
                      </span>
                    )}
                    {kept.length > 0 && (
                      <span className="mt-1 block text-xs">
                        Kept:{' '}
                        {kept.map((v, i) => (
                          <span key={v.volume}>
                            {i > 0 && ', '}
                            <span className="font-mono">{v.volume}</span> ({v.keptBecause})
                          </span>
                        ))}
                      </span>
                    )}
                  </>
                ) : (
                  <span className="mt-2 block font-mono text-xs">
                    {data.volumes.map((v) => v.volume).join(', ')}
                  </span>
                )}
              </span>
            </label>
          )}
        </>
      )}
      {del.error && <p className="whitespace-pre-line text-destructive text-sm">{errorMessage(del.error)}</p>}
    </ConfirmDialog>
  )
}
