import { formatBytes } from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { CircleAlert, Download, HardDrive, Trash2 } from 'lucide-react'
import { type ReactNode, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Code, ConfirmDialog, CopyButton, InfoTip, Loading, useTapTooltip } from '@/components/common'
import { PageBody, PageHeader, PageTitle } from '@/components/page'
import { TonePill } from '@/components/status'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { timeAgo } from '@/lib/format'
import { toastError } from '@/lib/toast-error'
import { errorMessage, type RouterOutputs, trpc, UNBATCHED } from '@/lib/trpc'
import { usageMark } from '@/lib/usage'
import {
  backupBlocked,
  deleteBlocked,
  dockerVolumeText,
  sizeText,
  VOLUME_STATE,
  volumesTotal,
} from '@/lib/volumes'

type Vol = RouterOutputs['volumes']['list'][number]
type Storage = RouterOutputs['volumes']['storage']

/** How the data folder's path for Docker was found, after "Stored in <folder>". */
const FOUND: Record<NonNullable<Storage['from']>, string> = {
  env: 'set by SPACE_STATION_HOST_DATA_DIR',
  mount: "the folder of the server mounted in Space station's container",
  local: '',
}

export function VolumesPage() {
  const qc = useQueryClient()
  const list = useQuery(trpc.volumes.list.queryOptions())
  const sizes = useQuery(trpc.volumes.sizes.queryOptions(undefined, UNBATCHED))
  // a check that fails starts a helper container each time: asked again on Check again, or after a minute
  const storage = useQuery({ ...trpc.volumes.storage.queryOptions(undefined, UNBATCHED), staleTime: 60_000 })
  // the volume stays set while its dialog animates closed, so the dialog's text does not collapse
  const [deleting, setDeleting] = useState<Vol | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [backingUp, setBackingUp] = useState<Vol | null>(null)
  const [backupOpen, setBackupOpen] = useState(false)
  // after a delete its row is gone: the focus goes to the Delete button of the row now in its place, or the last
  const rows = useRef<HTMLTableSectionElement>(null)
  const deletedAt = useRef(0)
  const nextDelete = () => {
    const buttons = rows.current?.querySelectorAll<HTMLElement>('[data-action="delete"]')
    return buttons?.length ? buttons[Math.min(deletedAt.current, buttons.length - 1)] : null
  }
  const del = useMutation(
    trpc.volumes.delete.mutationOptions({
      onSuccess: async (r, { volume }) => {
        // the volume is gone for Docker, but files are left of its folder: say where and why. A file in the folder's
        // place is left as the dialog said ("no files are deleted there"): no failure, only where it is
        if (r.folderError)
          toast.warning(`Deleted volume ${volume}, but not all of its folder: ${r.folderError}`)
        else if (r.folderNote) toast.success(`Deleted volume ${volume}: ${r.folderNote}`)
        else toast.success(`Deleted volume ${volume}`)
        // the list without it before the dialog closes, so the focus goes to the row now in its place (nextDelete)
        await qc.invalidateQueries({ queryKey: trpc.volumes.list.queryKey() })
        setDeleteOpen(false)
      },
      onError: (e) => toastError(e),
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
      onError: (e) => toastError(e),
    }),
  )
  const total = list.data && sizes.data ? volumesTotal(list.data, sizes.data) : null
  const storageError = storage.data?.error ?? null
  // where the volumes are as Docker sees them; while the check fails, only where Space station keeps them is certain
  const folder = storageError ? (storage.data?.ownFolder ?? null) : (storage.data?.folder ?? null)
  return (
    <>
      <PageHeader crumbs={[{ label: 'Volumes' }]} />
      <PageBody>
        <PageTitle
          title="Volumes"
          description={
            <>
              A volume is a folder on the server, kept across deploys, that services of any project can mount.
              Deleting a service keeps its volumes unless you choose otherwise; delete them here when you no
              longer need the data.
              {folder && (
                <span className="mt-1 flex flex-wrap items-center gap-1">
                  Stored in <Code>{folder}</Code>
                  <CopyButton value={folder} label="Copy the folder's path" />
                  {storageError ? (
                    <span className="text-xs">
                      (as Space station sees it: the storage check below failed)
                    </span>
                  ) : (
                    storage.data?.from &&
                    FOUND[storage.data.from] && <span className="text-xs">({FOUND[storage.data.from]})</span>
                  )}
                </span>
              )}
            </>
          }
          actions={
            total &&
            list.data?.length !== 0 &&
            ('bytes' in total ? (
              <span className="text-muted-foreground text-sm">{formatBytes(total.bytes)} in total</span>
            ) : (
              <span className="max-w-sm text-right text-muted-foreground text-xs">{total.missing}</span>
            ))
          }
        />
        {storageError && (
          <Alert variant="destructive" className="mb-6">
            <CircleAlert />
            <AlertTitle>Volumes cannot be created or backed up</AlertTitle>
            <AlertDescription>
              <p className="whitespace-pre-line">{storageError}</p>
              <Button
                size="sm"
                variant="outline"
                disabled={storage.isFetching}
                onClick={() => void storage.refetch()}
              >
                Check again
              </Button>
            </AlertDescription>
          </Alert>
        )}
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
                Add a volume to a service on its Volumes tab; it is created on deploy.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="overflow-hidden rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Volume</TableHead>
                  <TableHead>Folder</TableHead>
                  <TableHead>Used by</TableHead>
                  <TableHead className="text-right">Size</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead className="w-20" />
                </TableRow>
              </TableHeader>
              <TableBody ref={rows}>
                {list.data.map((v, i) => (
                  <VolumeRow
                    key={v.volume}
                    v={v}
                    storageError={storageError}
                    size={
                      sizes.isPending ? (
                        <Skeleton className="ml-auto h-4 w-14" />
                      ) : (
                        <SizeCell
                          v={v}
                          sizes={sizes.data}
                          error={sizes.error ? errorMessage(sizes.error) : null}
                        />
                      )
                    }
                    onBackup={() => {
                      setBackingUp(v)
                      setBackupOpen(true)
                    }}
                    onDelete={() => {
                      deletedAt.current = i
                      setDeleting(v)
                      setDeleteOpen(true)
                    }}
                  />
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </PageBody>
      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete volume ${deleting?.volume}?`}
        description={deleting && <DeleteNotes volume={deleting} />}
        typeToConfirm={deleting?.volume}
        confirmLabel="Delete volume"
        pending={del.isPending}
        focusFallback={nextDelete}
        onConfirm={(typed) => deleting && del.mutate({ volume: deleting.volume, confirm: typed })}
      />
      <ConfirmDialog
        open={backupOpen}
        onOpenChange={setBackupOpen}
        title={`Download a backup of ${backingUp?.volume}?`}
        description={backingUp && <BackupNotes volume={backingUp} />}
        confirmLabel="Download"
        destructive={false}
        pending={backup.isPending}
        onConfirm={() => backingUp && backup.mutate({ volume: backingUp.volume })}
      />
    </>
  )
}

function VolumeRow({
  v,
  size,
  storageError,
  onBackup,
  onDelete,
}: {
  v: Vol
  size: ReactNode
  storageError: string | null
  onBackup: () => void
  onDelete: () => void
}) {
  const state = VOLUME_STATE[v.state]
  const where = v.folder ?? v.ownFolder
  // top-aligned cells (TableCell centres them): a long problem text or several users must not float the other cells
  return (
    <TableRow>
      <TableCell className="align-top">
        {/* named as mounts name it; the Docker volume is for those who look in Docker */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium font-mono">{v.volume}</span>
          <TonePill tone={state.tone}>{state.label}</TonePill>
          <InfoTip label={`What "${state.label}" means`} text={state.hint} />
        </div>
        <div className="text-muted-foreground text-xs">{dockerVolumeText(v)}</div>
        {v.problem && <p className="mt-1 max-w-md whitespace-normal text-destructive text-xs">{v.problem}</p>}
      </TableCell>
      <TableCell className="max-w-xs align-top">
        {where && (
          <div className="flex items-center gap-1">
            <span className="truncate font-mono text-xs" title={where}>
              {where}
            </span>
            <CopyButton value={where} label={`Copy the path of ${v.volume}'s folder`} />
          </div>
        )}
        {v.folder && v.ownFolder && (
          <div className="truncate text-muted-foreground text-xs" title={v.ownFolder}>
            in Space station's container: <span className="font-mono">{v.ownFolder}</span>
          </div>
        )}
        {!v.folder && <div className="text-muted-foreground text-xs">in Space station's container</div>}
      </TableCell>
      <TableCell className="align-top">
        {v.users.length === 0 ? (
          <TonePill tone="muted">unused</TonePill>
        ) : (
          <ul className="flex flex-col gap-1">
            {v.users.map((u) => {
              const mark = usageMark(u)
              return (
                <li key={u.serviceId} className="flex flex-wrap items-center gap-1.5">
                  <Link
                    to="/projects/$projectSlug"
                    params={{ projectSlug: u.projectSlug }}
                    search={{ service: u.serviceSlug, tab: 'volumes' }}
                    className="font-mono text-xs hover:underline"
                  >
                    {u.label}
                  </Link>
                  {u.hostFolder && <TonePill tone="info">host folder</TonePill>}
                  {mark && <TonePill tone={mark.tone}>{mark.label}</TonePill>}
                </li>
              )
            })}
          </ul>
        )}
      </TableCell>
      <TableCell className="text-right align-top font-mono text-xs tabular-nums">{size}</TableCell>
      <TableCell className="align-top text-muted-foreground text-xs">
        {v.createdAt ? timeAgo(v.createdAt) : '–'}
      </TableCell>
      <TableCell className="align-top">
        <div className="flex justify-end gap-1">
          <RowAction
            label={`Download a backup of ${v.volume}`}
            blocked={backupBlocked(v, storageError)}
            onClick={onBackup}
          >
            <Download />
          </RowAction>
          <RowAction
            action="delete"
            label={`Delete volume ${v.volume}`}
            blocked={deleteBlocked(v)}
            onClick={onDelete}
          >
            <Trash2 />
          </RowAction>
        </div>
      </TableCell>
    </TableRow>
  )
}

/** The size column: none for a volume without a folder, `at least …` with the reason for one measured in part. */
function SizeCell({
  v,
  sizes,
  error,
}: {
  v: Vol
  sizes: RouterOutputs['volumes']['sizes'] | undefined
  error: string | null
}) {
  const size = sizes?.[v.volume]
  if (!size && !v.hasFolder) return '–'
  const text = sizeText(size)
  const why =
    size?.incomplete ??
    (size ? null : error ? `The sizes could not be measured: ${error}` : 'Not measured yet')
  if (!why) return text
  return (
    <span className="inline-flex items-center justify-end gap-0.5">
      {text}
      <InfoTip label={`Why the size of ${v.volume} is not exact`} text={why} />
    </span>
  )
}

/**
 * An icon button of a row, named after the action and the volume, with its name in a tooltip. When the action is not
 * possible it stays focusable but does nothing (aria-disabled, not disabled: a disabled button takes neither focus nor
 * hover), and says why in a tooltip, which a tap opens too, and as its description. `action` marks the button for the
 * page's focus handling (the Delete of the next row, once a volume is deleted).
 */
function RowAction({
  action,
  label,
  blocked,
  onClick,
  children,
}: {
  action?: string
  label: string
  blocked: string | null
  onClick: () => void
  children: ReactNode
}) {
  const id = useId()
  const tip = useTapTooltip()
  if (!blocked)
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button size="icon-sm" variant="ghost" aria-label={label} data-action={action} onClick={onClick}>
            {children}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    )
  return (
    <>
      <Tooltip {...tip.root}>
        <TooltipTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={label}
            aria-disabled
            aria-describedby={id}
            data-action={action}
            className="cursor-not-allowed opacity-50"
            {...tip.trigger}
          >
            {children}
          </Button>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">{blocked}</TooltipContent>
      </Tooltip>
      <span id={id} className="sr-only">
        {blocked}
      </span>
    </>
  )
}

function DeleteNotes({ volume }: { volume: Vol }) {
  const folder = volume.folder ?? volume.ownFolder
  const path = folder ? (
    <>
      {' '}
      <Code>{folder}</Code>
    </>
  ) : null
  return (
    <>
      {volume.hasFolder ? (
        <p>Its folder{path && <>,{path},</>} is deleted with all data in it, for good. There is no undo.</p>
      ) : (
        <p>It has no folder{path && <> at{path}</>}: no files are deleted there.</p>
      )}
      {volume.state !== 'folder-only' && (
        <p>
          Its Docker volume, {volume.dockerName}, is removed too. Stopped containers of earlier deployments
          that still mount it are removed first; their last output stays viewable.
        </p>
      )}
      {volume.state === 'elsewhere' &&
        (volume.boundTo ? (
          <p>
            Its Docker volume keeps its files in <Code>{volume.boundTo}</Code>: they stay there, as removing a
            Docker volume bound to a folder leaves the folder as it is.
          </p>
        ) : (
          <p>Its Docker volume keeps its files in Docker: they are deleted with it, for good.</p>
        ))}
    </>
  )
}

function BackupNotes({ volume }: { volume: Vol }) {
  return (
    <>
      <p>
        A .tar.gz of every file in its folder.{' '}
        {volume.users.length
          ? 'It is read while the services keep running: for a consistent copy of a database, stop the services that use it first.'
          : 'No service uses it right now.'}
      </p>
      {volume.users.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {volume.users.map((u) => (
            <Code key={u.serviceId}>{u.label}</Code>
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
