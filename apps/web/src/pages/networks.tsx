import { SLUG_HINT, SLUG_RE } from '@space-station/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Network, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Code, ConfirmDialog, LoadError, Loading } from '@/components/common'
import { PageBody, PageHeader, PageTitle } from '@/components/page'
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
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { AddressPointer } from '@/features/space-station-address'
import { timeAgo } from '@/lib/format'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'

type Net = RouterOutputs['networks']['list'][number]

export function NetworksPage() {
  const list = useQuery(trpc.networks.list.queryOptions())
  const [creating, setCreating] = useState(false)
  const [deleting, setDeleting] = useState<Net | null>(null)
  const del = useMutation(
    trpc.networks.delete.mutationOptions({
      onSuccess: () => {
        toast.success('Network deleted')
        setDeleting(null)
      },
      onError: (e) => toast.error(errorMessage(e)),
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
              Every project gets its own private network, where services find each other by name. A shared
              network connects services of different projects: on it, a service is reachable as{' '}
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
                  <TableHead>Services</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead className="w-12" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.data.map((n) => (
                  <TableRow key={n.id}>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <span className="font-medium font-mono">{n.slug}</span>
                        {!n.created && <TonePill tone="muted">created on first use</TonePill>}
                      </div>
                      <div className="text-muted-foreground text-xs">
                        {n.description || (
                          <>
                            Docker network <Code>{n.dockerName}</Code>
                          </>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      {n.services.length === 0 ? (
                        <span className="text-muted-foreground text-xs">none</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {n.services.map((s) => (
                            <Code key={s}>{s}</Code>
                          ))}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-muted-foreground text-xs">{timeAgo(n.createdAt)}</TableCell>
                    <TableCell>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        disabled={n.services.length > 0}
                        title={n.services.length ? 'Detach the services first' : 'Delete'}
                        onClick={() => setDeleting(n)}
                      >
                        <Trash2 />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </PageBody>
      <NewNetworkDialog open={creating} onOpenChange={setCreating} />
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

function NewNetworkDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [slug, setSlug] = useState('')
  const [description, setDescription] = useState('')
  const create = useMutation(
    trpc.networks.create.mutationOptions({
      onSuccess: () => {
        toast.success('Network created', {
          description: 'Attach services to it on their Networking tab.',
        })
        setSlug('')
        setDescription('')
        onOpenChange(false)
      },
    }),
  )
  const ok = SLUG_RE.test(slug)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (ok) create.mutate({ slug, description })
          }}
        >
          <DialogHeader>
            <DialogTitle>New shared network</DialogTitle>
            <DialogDescription>
              The Docker network is created when the first service using it deploys.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-5">
            <Field data-invalid={!!slug && !ok}>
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
            {create.error && <FieldError>{errorMessage(create.error)}</FieldError>}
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
