import { SLUG_HINT, SLUG_RE } from '@space-station/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ChevronDown, ChevronRight, FolderKanban, Network, Plus, Settings2, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Code, ConfirmDialog, LoadError, Loading } from '@/components/common'
import { PageBody, PageHeader, PageTitle } from '@/components/page'
import { TonePill } from '@/components/status'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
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
  DropdownMenuLabel,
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
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { NetworkAddressFields, SharedNetworkSettings, useNetworkCheck } from '@/features/network-settings'
import { AddressPointer } from '@/features/space-station-address'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { timeAgo } from '@/lib/format'
import {
  draftOf,
  draftProblems,
  hasErrors,
  type NetworkDraft,
  settingsOf,
  stateMark,
} from '@/lib/network-settings'
import { toastError } from '@/lib/toast-error'
import { toastLines } from '@/lib/toast-lines'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import { usageMark } from '@/lib/usage'

type Net = RouterOutputs['networks']['list'][number]

/**
 * "Project settings → Network", which this page does not hold: the projects' own networks are on their settings
 * pages. A menu of the projects, each opening its settings at the Network section; plain text while there is none.
 */
function ProjectNetworkLink() {
  // the sidebar's query
  const projects = useQuery(trpc.projects.list.queryOptions())
  const label = 'Project settings → Network'
  if (!projects.data?.length) return label
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="text-primary underline-offset-4 hover:underline">
        {label}
        <ChevronDown aria-hidden className="ml-0.5 inline size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel>Projects</DropdownMenuLabel>
        {projects.data.map((p) => (
          <DropdownMenuItem key={p.id} asChild>
            <Link to="/projects/$projectSlug/settings" params={{ projectSlug: p.slug }} hash="network">
              <FolderKanban className="text-muted-foreground" />
              <span className="truncate">{p.name}</span>
            </Link>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function NetworksPage() {
  const list = useQuery(trpc.networks.list.queryOptions())
  const [creating, setCreating] = useState(false)
  const [deleting, setDeleting] = useState<Net | null>(null)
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
        setDeleting(null)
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
          description={
            <>
              Every project gets its own private network, where services find each other by name; its subnet
              and gateway are set in the project's settings (<ProjectNetworkLink />
              ). A shared network connects services of different projects: on it, a service is reachable as{' '}
              <span className="font-mono">service.project.internal</span>.
            </>
          }
        />
        {/* Space station's own name is asked about here, and set on the Domains page */}
        <AddressPointer />
        {list.isPending ? (
          <Loading />
        ) : !list.data ? (
          // failed before it ever loaded; a failed refetch keeps what is on screen
          <LoadError error={list.error} retrying={list.isFetching} onRetry={() => void list.refetch()} />
        ) : list.data.length === 0 ? (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Network />
              </EmptyMedia>
              <EmptyTitle>No shared networks</EmptyTitle>
              <EmptyDescription>
                Create one when a service must reach services of another project, like a shared database or
                monitoring.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button onClick={() => setCreating(true)}>
                <Plus />
                New network
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <div className="overflow-hidden rounded-lg border">
            <Table>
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
                      <div className="flex items-center gap-2">
                        <span className="font-medium font-mono">{n.slug}</span>
                        {n.state.state === 'not-created' && (
                          <TonePill tone="muted">created on first use</TonePill>
                        )}
                        {(n.state.state === 'differs' || n.state.state === 'foreign') && (
                          <TonePill tone={stateMark(n.state.state).tone}>
                            {stateMark(n.state.state).label}
                          </TonePill>
                        )}
                      </div>
                      <div className="text-muted-foreground text-xs">
                        {n.description || (
                          <>
                            Docker network <Code>{n.dockerName}</Code>
                          </>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="align-top">
                      {n.halves ? (
                        <div className="font-mono text-xs">
                          <div>{n.settings.subnet}</div>
                          <div className="text-muted-foreground">
                            Containers {n.halves.containers} · Private names {n.halves.names}
                          </div>
                        </div>
                      ) : n.state.docker.network?.ours && n.state.docker.network.subnet ? (
                        // no subnet set: the addresses Docker picked, which a block of one's own must not overlap
                        <div className="text-xs">
                          <div className="font-mono">{n.state.docker.network.subnet}</div>
                          <div className="text-muted-foreground">picked by Docker</div>
                        </div>
                      ) : (
                        <span className="text-muted-foreground text-xs">Docker picks</span>
                      )}
                      {n.settings.internal && (
                        <TonePill tone="info" className="mt-1">
                          internal
                        </TonePill>
                      )}
                    </TableCell>
                    <TableCell className="align-top">
                      {n.members.length === 0 ? (
                        <span className="text-muted-foreground text-xs">none</span>
                      ) : (
                        <ul className="flex flex-col gap-1">
                          {n.members.map((m) => {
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
                              </li>
                            )
                          })}
                        </ul>
                      )}
                    </TableCell>
                    <TableCell className="align-top text-muted-foreground text-xs">
                      {timeAgo(n.createdAt)}
                    </TableCell>
                    <TableCell className="align-top">
                      <div className="flex justify-end gap-1">
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label={`Edit network ${n.slug}`}
                          title="Settings and members"
                          onClick={() => {
                            setEditing(n.id)
                            setEditOpen(true)
                          }}
                        >
                          <Settings2 />
                        </Button>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label={`Delete network ${n.slug}`}
                          disabled={n.services.length > 0}
                          title={n.services.length ? 'Detach the services first' : 'Delete'}
                          onClick={() => setDeleting(n)}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </PageBody>
      <NewNetworkDialog open={creating} onOpenChange={setCreating} />
      {/* a network deleted meanwhile closes it */}
      <Sheet open={editOpen && edited !== null} onOpenChange={setEditOpen}>
        {/* opened by a plain button, not a trigger of its own: closing it sends the focus back there */}
        <SheetContent className="w-full gap-0 sm:max-w-2xl" {...editFocus}>
          <SheetHeader className="border-b">
            <SheetTitle>
              Network <span className="font-mono">{edited?.slug}</span>
            </SheetTitle>
            <SheetDescription>
              Its addresses, and the services on it. A service joins it on its Networking tab.
            </SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {edited && <SharedNetworkSettings key={edited.id} network={edited} />}
          </div>
        </SheetContent>
      </Sheet>
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete network ${deleting?.slug}?`}
        description="No service uses it. The Docker network is removed too."
        confirmLabel="Delete"
        pending={del.isPending}
        onConfirm={() => deleting && del.mutate({ id: deleting.id })}
      />
    </>
  )
}

const NO_ADDRESSES = draftOf({})

/**
 * A shared network's record: its name, a description and, under "Addresses", optional address settings, checked as
 * typed like the edit sheet's (features/network-settings.tsx). The Docker networks come with the first deploy of a
 * service that joins it. The Addresses part stays open while it holds an error, so a disabled Create button never
 * hides why.
 */
function NewNetworkDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [slug, setSlug] = useState('')
  const [description, setDescription] = useState('')
  const [addresses, setAddresses] = useState<NetworkDraft>(NO_ADDRESSES)
  const [showAddresses, setShowAddresses] = useState(false)
  const create = useMutation(
    trpc.networks.create.mutationOptions({
      onSuccess: (r) => {
        toast.success('Network created', {
          description: toastLines(['Attach services to it on their Networking tab.', ...r.warnings]),
        })
        setSlug('')
        setDescription('')
        setAddresses(NO_ADDRESSES)
        setShowAddresses(false)
        onOpenChange(false)
      },
    }),
  )
  const checked = useNetworkCheck({ kind: 'shared', slug }, addresses, open)
  const problems = draftProblems(addresses, 'shared', checked)
  const addressErrors = hasErrors(problems)
  const slugOk = SLUG_RE.test(slug)
  const ok = slugOk && !addressErrors
  const addressesOpen = showAddresses || addressErrors
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* with its Addresses part open it is taller than a small window: it scrolls, as Add a domain does */}
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (ok) create.mutate({ slug, description, settings: settingsOf(addresses, 'shared') })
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
            <Collapsible open={addressesOpen} onOpenChange={setShowAddresses}>
              <CollapsibleTrigger asChild>
                <Button type="button" variant="ghost" size="sm" className="-ml-2">
                  <ChevronRight
                    className={addressesOpen ? 'rotate-90 transition-transform' : 'transition-transform'}
                  />
                  Addresses (optional)
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <FieldGroup className="pt-3">
                  <NetworkAddressFields
                    kind="shared"
                    idPrefix="net-new"
                    draft={addresses}
                    onChange={setAddresses}
                    problems={problems}
                  />
                </FieldGroup>
              </CollapsibleContent>
            </Collapsible>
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
