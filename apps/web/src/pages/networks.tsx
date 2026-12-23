/**
 * The Networks page: every network of Space station in two tables. Shared networks (networks.list), which connect
 * services of different projects, are made, edited (a sheet with their settings and members) and deleted here. The
 * projects' own networks (networks.projects) are listed with the same columns; their settings are on each project's
 * settings page, which a row links to (`…/settings#network`). Each row says where the network's addresses come from
 * (lib/network-settings.ts listedAddresses), what is worth seeing about its state (listedMarks), and its members.
 */
import { SLUG_HINT, SLUG_RE } from '@space-station/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Plus, Settings2, Trash2 } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { toast } from 'sonner'
import { Code, ConfirmDialog, EmptyHint, LoadError, Loading, RowAction } from '@/components/common'
import { PageBody, PageHeader, PageTitle, Section } from '@/components/page'
import { TonePill } from '@/components/status'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { NetworkAddressFields, SharedNetworkSettings, useNetworkCheck } from '@/features/network-settings'
import { NewProjectDialog } from '@/features/new-project-dialog'
import { AddressPointer } from '@/features/space-station-address'
import { useForgetOnEdit } from '@/hooks/use-forget-on-edit'
import { useOnOpen } from '@/hooks/use-on-open'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { timeAgo } from '@/lib/format'
import {
  draftOf,
  draftProblems,
  hasErrors,
  listedAddresses,
  listedMarks,
  type NetworkDraft,
  settingsOf,
} from '@/lib/network-settings'
import { toastError } from '@/lib/toast-error'
import { toastLines } from '@/lib/toast-lines'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { usageMark } from '@/lib/usage'

type Net = RouterOutputs['networks']['list'][number]
type ProjectNet = RouterOutputs['networks']['projects'][number]

export function NetworksPage() {
  const list = useQuery(trpc.networks.list.queryOptions())
  const projects = useQuery(trpc.networks.projects.queryOptions())
  const [creating, setCreating] = useState(false)
  const [creatingProject, setCreatingProject] = useState(false)
  // the network stays set while its dialog animates closed, so the dialog's title does not lose its name
  const [deleting, setDeleting] = useState<Net | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  // by id, so the sheet shows the network as the list has it now (live updates refetch it); the id stays once the
  // sheet closes, so it keeps its content while it slides out
  const [editing, setEditing] = useState<string | null>(null)
  const [editOpen, setEditOpen] = useState(false)
  const edited = list.data?.find((n) => n.id === editing) ?? null
  const editFocus = useReturnFocus()
  const del = useMutation(
    trpc.networks.delete.mutationOptions({
      onSuccess: () => {
        toast.success('Network deleted')
        setDeleteOpen(false)
      },
      onError: (e) => toastError(e),
    }),
  )
  return (
    <>
      <PageHeader
        crumbs={[{ label: 'Networks' }]}
        actions={
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus />
            New network
          </Button>
        }
      />
      <PageBody>
        <PageTitle
          title="Networks"
          info="Each project has a network of its own, where its services reach each other by name. A shared network connects services of different projects: on it, a service is reachable as `service.project.internal`."
        />
        {/* Space station's own name is asked about here, and set on the Domains page */}
        <AddressPointer />
        <Section
          title="Shared networks"
          info="A service joins a shared network on its Networking tab. The Docker networks are created when the first service that joins deploys."
        >
          {list.isPending ? (
            <Loading />
          ) : !list.data ? (
            // failed before it ever loaded; a failed refetch keeps what is on screen
            <LoadError error={list.error} retrying={list.isFetching} onRetry={() => void list.refetch()} />
          ) : list.data.length === 0 ? (
            <EmptyHint>
              No shared networks yet.{' '}
              <Button variant="link" className="h-auto p-0" onClick={() => setCreating(true)}>
                New network
              </Button>
            </EmptyHint>
          ) : (
            <div className="overflow-hidden rounded-lg border">
              <Table aria-label="Shared networks">
                <TableHeader>
                  <TableRow>
                    <TableHead>Network</TableHead>
                    <TableHead>Addresses</TableHead>
                    <TableHead>Services</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead className="w-20" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.data.map((n) => (
                    <TableRow key={n.id}>
                      <TableCell className="align-top">
                        <NameCell
                          name={<span className="font-medium font-mono">{n.slug}</span>}
                          row={n}
                          below={
                            n.description || (
                              <>
                                Docker network <Code>{n.dockerName}</Code>
                              </>
                            )
                          }
                        />
                      </TableCell>
                      <TableCell className="align-top">
                        <AddressesCell row={n} />
                      </TableCell>
                      <TableCell className="align-top">
                        <MembersCell members={n.members} />
                      </TableCell>
                      <TableCell className="align-top text-muted-foreground text-xs">
                        {timeAgo(n.createdAt)}
                      </TableCell>
                      <TableCell className="align-top">
                        <div className="flex justify-end gap-1">
                          <RowAction
                            label={`Edit network ${n.slug}`}
                            blocked={null}
                            onClick={() => {
                              setEditing(n.id)
                              setEditOpen(true)
                            }}
                          >
                            <Settings2 />
                          </RowAction>
                          <RowAction
                            label={`Delete network ${n.slug}`}
                            blocked={n.services.length ? 'Detach its services first' : null}
                            onClick={() => {
                              setDeleting(n)
                              setDeleteOpen(true)
                            }}
                          >
                            <Trash2 />
                          </RowAction>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </Section>
        <Section
          title="Project networks"
          info="A project's network is set on its settings page, under Network: the edit button of its row leads there."
        >
          {projects.isPending ? (
            <Loading />
          ) : !projects.data ? (
            <LoadError
              error={projects.error}
              retrying={projects.isFetching}
              onRetry={() => void projects.refetch()}
            />
          ) : projects.data.length === 0 ? (
            <EmptyHint>
              No projects yet.{' '}
              <Button variant="link" className="h-auto p-0" onClick={() => setCreatingProject(true)}>
                New project
              </Button>
            </EmptyHint>
          ) : (
            <div className="overflow-hidden rounded-lg border">
              <Table aria-label="Project networks">
                <TableHeader>
                  <TableRow>
                    <TableHead>Project</TableHead>
                    <TableHead>Addresses</TableHead>
                    <TableHead>Services</TableHead>
                    <TableHead className="w-20" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {projects.data.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell className="align-top">
                        <NameCell
                          name={<span className="font-medium">{p.name}</span>}
                          row={p}
                          below={
                            <>
                              Docker network <Code>{p.dockerNames.network}</Code>
                            </>
                          }
                        />
                      </TableCell>
                      <TableCell className="align-top">
                        <AddressesCell row={p} />
                      </TableCell>
                      <TableCell className="align-top">
                        <MembersCell members={p.members} />
                      </TableCell>
                      <TableCell className="align-top">
                        <div className="flex justify-end">
                          <ProjectNetworkLink project={p} />
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </Section>
      </PageBody>
      <NewNetworkDialog open={creating} onOpenChange={setCreating} />
      <NewProjectDialog open={creatingProject} onOpenChange={setCreatingProject} />
      {/* a network deleted meanwhile closes it */}
      <Sheet open={editOpen && edited !== null} onOpenChange={setEditOpen}>
        {/* opened by a plain button, not a trigger of its own: closing it sends the focus back there */}
        <SheetContent className="w-full gap-0 sm:max-w-2xl" {...editFocus}>
          <SheetHeader className="border-b">
            <SheetTitle>
              Network <span className="font-mono">{edited?.slug}</span>
            </SheetTitle>
            <SheetDescription>Its addresses, and the services on it.</SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {edited && <SharedNetworkSettings key={edited.id} network={edited} />}
          </div>
        </SheetContent>
      </Sheet>
      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete network ${deleting?.slug}?`}
        description="No service uses it. The Docker network is removed too."
        confirmLabel="Delete"
        pending={del.isPending}
        onConfirm={() => deleting && del.mutate({ id: deleting.id })}
      />
    </>
  )
}

/**
 * A network's name with its marks (listedMarks), and a line under it; why its settings could not be read, when they
 * could not (the row still shows Docker's side).
 */
function NameCell({ name, row, below }: { name: ReactNode; row: Net | ProjectNet; below: ReactNode }) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {name}
        {listedMarks(row).map((m) => (
          <TonePill key={m.label} tone={m.tone}>
            {m.label}
          </TonePill>
        ))}
      </div>
      <div className="text-muted-foreground text-xs">{below}</div>
      {row.unreadable && <div className="text-destructive text-xs">{row.unreadable}</div>}
    </>
  )
}

/** Where the network's addresses come from (listedAddresses), and whether it is custom or internal. */
function AddressesCell({ row }: { row: Net | ProjectNet }) {
  const a = listedAddresses(row)
  return (
    <div className="space-y-1 text-xs">
      {a.subnet ? (
        <>
          <div className="font-mono">{a.subnet}</div>
          {a.detail && <div className="font-mono text-muted-foreground">{a.detail}</div>}
        </>
      ) : (
        <div className="text-muted-foreground">Automatic</div>
      )}
      {(a.custom || row.settings.internal) && (
        <div className="flex flex-wrap gap-1">
          {a.custom && <TonePill tone="muted">custom</TonePill>}
          {row.settings.internal && <TonePill tone="info">internal</TonePill>}
        </div>
      )}
    </div>
  )
}

/** The services on the network, each linking to its Networking tab, with its staged or leaving mark and address. */
function MembersCell({ members }: { members: Net['members'] }) {
  if (members.length === 0) return <span className="text-muted-foreground text-xs">none</span>
  return (
    <ul className="flex flex-col gap-1">
      {members.map((m) => {
        const mark = usageMark(m)
        return (
          <li key={m.serviceId} className="flex flex-wrap items-center gap-1.5">
            <Link
              to="/projects/$projectSlug"
              params={{ projectSlug: m.projectSlug }}
              search={{ service: m.serviceSlug, tab: 'networking' }}
              className="font-mono text-xs hover:underline"
            >
              {m.label}
            </Link>
            {mark && <TonePill tone={mark.tone}>{mark.label}</TonePill>}
            {m.ip && <span className="font-mono text-muted-foreground text-xs">{m.ip}</span>}
          </li>
        )
      })}
    </ul>
  )
}

/** A project row's one link: its settings page at the Network section, where the project's network is edited. */
function ProjectNetworkLink({ project }: { project: ProjectNet }) {
  const label = `Edit the network of ${project.name}`
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button asChild size="icon-sm" variant="ghost">
          <Link
            to="/projects/$projectSlug/settings"
            params={{ projectSlug: project.slug }}
            hash="network"
            aria-label={label}
          >
            <Settings2 />
          </Link>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

const NO_ADDRESSES = draftOf({})

/**
 * A shared network's record: its name, a description and its addresses (Automatic unless the user picks Custom),
 * checked as typed like the edit sheet's (features/network-settings.tsx), with "Suggest a block" asking the server for
 * a free one under the name typed. The Docker networks come with the first deploy of a service that joins it. Each
 * opening starts empty.
 */
function NewNetworkDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [slug, setSlug] = useState('')
  const [description, setDescription] = useState('')
  const [addresses, setAddresses] = useState<NetworkDraft>(NO_ADDRESSES)
  const create = useMutation(
    trpc.networks.create.mutationOptions({
      onSuccess: (r) => {
        toast.success('Network created', {
          description: toastLines(['Attach services to it on their Networking tab.', ...r.warnings]),
        })
      },
    }),
  )
  useOnOpen(open, () => {
    setSlug('')
    setDescription('')
    setAddresses(NO_ADDRESSES)
    // also lets go of a save the last opening was closed on, whose answer would otherwise close this one
    create.reset()
  })
  useForgetOnEdit(create.reset, [slug, description, addresses], create.isPending)
  // opened by a plain button, not a Trigger
  const returnFocus = useReturnFocus()
  const checked = useNetworkCheck({ kind: 'shared', slug }, addresses, open)
  const problems = draftProblems(addresses, 'shared', checked)
  const slugOk = SLUG_RE.test(slug)
  const ok = slugOk && !hasErrors(problems)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* with Custom addresses it is taller than a small window: it scrolls, as Add a domain does */}
      <DialogContent {...returnFocus} className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!ok) return
            create.mutate(
              { slug, description, settings: settingsOf(addresses, 'shared') },
              { onSuccess: () => onOpenChange(false) },
            )
          }}
        >
          <DialogHeader>
            <DialogTitle>New shared network</DialogTitle>
            <DialogDescription>
              The Docker network is created when the first service using it deploys.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-5">
            <Field data-invalid={!!slug && !slugOk}>
              <FieldLabel htmlFor="net-slug">Name</FieldLabel>
              <Input
                id="net-slug"
                autoFocus
                className="font-mono"
                placeholder="monitoring"
                value={slug}
                onChange={(e) => setSlug(e.target.value.trim().toLowerCase())}
              />
              <FieldDescription>{SLUG_HINT}.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="net-desc">Description</FieldLabel>
              <Input
                id="net-desc"
                value={description}
                maxLength={300}
                onChange={(e) => setDescription(e.target.value)}
              />
            </Field>
            <NetworkAddressFields
              kind="shared"
              idPrefix="net-new"
              draft={addresses}
              onChange={setAddresses}
              problems={problems}
              checked={checked}
              target={{ kind: 'shared', slug }}
            />
            {create.error && (
              <FieldError className="whitespace-pre-line">{errorMessage(create.error)}</FieldError>
            )}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ok || create.isPending}>
              {create.isPending && <Spinner />}
              Create network
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
