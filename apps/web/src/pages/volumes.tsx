import { formatBytes } from '@space-station/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Download, HardDrive, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Code, ConfirmDialog, Loading } from '@/components/common'
import { PageBody, PageHeader, PageTitle } from '@/components/page'
import { TonePill } from '@/components/status'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { timeAgo } from '@/lib/format'
import { errorMessage, type RouterOutputs, trpc, UNBATCHED } from '@/lib/trpc'

type Vol = RouterOutputs['volumes']['list'][number]

export function VolumesPage() {
  const list = useQuery(trpc.volumes.list.queryOptions())
  const sizes = useQuery({ ...trpc.volumes.sizes.queryOptions(undefined, UNBATCHED), staleTime: 60_000 })
  const [deleting, setDeleting] = useState<Vol | null>(null)
  // the volume stays set while the dialog animates closed, so its text does not collapse
  const [backingUp, setBackingUp] = useState<Vol | null>(null)
  const [backupOpen, setBackupOpen] = useState(false)
  const del = useMutation(
    trpc.volumes.delete.mutationOptions({
      onSuccess: () => {
        toast.success('Volume deleted')
        setDeleting(null)
      },
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const backup = useMutation(
    trpc.volumes.prepareBackup.mutationOptions({
      onSuccess: (r) => {
        // the browser fetches the single-use link itself and streams the archive to disk, never into this page
        const a = document.createElement('a')
        a.href = r.url
        a.download = r.filename
        a.click()
        toast.success(`Downloading ${r.filename}`)
        setBackupOpen(false)
      },
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  // `docker system df` sizes every volume on the host: add up the panel's own
  const sized = sizes.data
  const total =
    sized && list.data
      ? list.data.reduce((a, v) => a + (v.exists ? Math.max(0, sized[v.name]?.size ?? 0) : 0), 0)
      : null
  return (
    <>
      <PageHeader crumbs={[{ label: 'Volumes' }]} />
      <PageBody>
        <PageTitle
          title="Volumes"
          description="Named volumes created by Space station. Deleting a service keeps its volumes unless you choose otherwise; delete them here when you no longer need the data."
          actions={
            total !== null && (
              <span className="text-muted-foreground text-sm">{formatBytes(total)} in total</span>
            )
          }
        />
        {list.isPending ? (
          <Loading />
        ) : list.error ? (
          <p className="text-destructive text-sm">{errorMessage(list.error)}</p>
        ) : list.data.length === 0 ? (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <HardDrive />
              </EmptyMedia>
              <EmptyTitle>No volumes</EmptyTitle>
              <EmptyDescription>
                Add a volume to a service in its Settings → Volumes; it is created on deploy.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="overflow-hidden rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Volume</TableHead>
                  <TableHead>Used by</TableHead>
                  <TableHead className="text-right">Size</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead className="w-20" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.data.map((v) => {
                  const size = sizes.data?.[v.name]
                  return (
                    <TableRow key={v.name}>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <span className="font-medium font-mono">{v.name}</span>
                          {!v.exists && <TonePill tone="staged">created on deploy</TonePill>}
                        </div>
                        <div className="text-muted-foreground text-xs">project {v.project}</div>
                      </TableCell>
                      <TableCell>
                        {v.services.length === 0 ? (
                          <TonePill tone="warning">unused</TonePill>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {v.services.map((s) => (
                              <Code key={s}>{s}</Code>
                            ))}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">
                        {!v.exists ? (
                          '–'
                        ) : sizes.isPending ? (
                          <Skeleton className="ml-auto h-4 w-14" />
                        ) : size && size.size >= 0 ? (
                          formatBytes(size.size)
                        ) : (
                          '?'
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-xs">
                        {v.createdAt ? timeAgo(v.createdAt) : '–'}
                      </TableCell>
                      <TableCell>
                        <div className="flex justify-end gap-1">
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            disabled={!v.exists}
                            title="Download backup"
                            onClick={() => {
                              setBackingUp(v)
                              setBackupOpen(true)
                            }}
                          >
                            <Download />
                          </Button>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            disabled={!v.exists || v.services.length > 0}
                            title={v.services.length ? 'Detach it from its services first' : 'Delete'}
                            onClick={() => setDeleting(v)}
                          >
                            <Trash2 />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </PageBody>
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete volume ${deleting?.name}?`}
        description="All data in it is gone for good. There is no undo. Stopped containers of earlier deployments that still mount it are removed first; their last output stays viewable."
        typeToConfirm={deleting?.name}
        confirmLabel="Delete volume"
        pending={del.isPending}
        onConfirm={(typed) => deleting && del.mutate({ name: deleting.name, confirm: typed })}
      />
      <ConfirmDialog
        open={backupOpen}
        onOpenChange={setBackupOpen}
        title={`Download a backup of ${backingUp?.name}?`}
        description={backingUp && <BackupNotes volume={backingUp} />}
        confirmLabel="Download"
        destructive={false}
        pending={backup.isPending}
        onConfirm={() => backingUp && backup.mutate({ name: backingUp.name })}
      />
    </>
  )
}

function BackupNotes({ volume }: { volume: Vol }) {
  return (
    <>
      <p>
        A .tar.gz of every file in the volume.{' '}
        {volume.services.length
          ? 'It is read while the services keep running: for a consistent copy of a database, stop the services that use it first.'
          : 'No service uses it right now.'}
      </p>
      {volume.services.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {volume.services.map((s) => (
            <Code key={s}>{s}</Code>
          ))}
        </div>
      )}
      <p>
        Secrets stored in the volume, such as keys or a database's data, end up in the file. Keep it safe.
      </p>
      <p>The download is recorded in the audit log.</p>
    </>
  )
}
