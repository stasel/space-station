import { formatBytes } from '@space-station/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { CircleAlert, Download, Folder, Trash2 } from 'lucide-react'
import { type MouseEvent, type ReactNode, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Code,
  ConfirmDialog,
  CopyButton,
  EmptyHint,
  InfoTip,
  LoadError,
  Loading,
  RowAction,
} from '@/components/common'
import { PageBody, PageHeader, PageTitle } from '@/components/page'
import { TonePill } from '@/components/status'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { timeAgo } from '@/lib/format'
import { toastError } from '@/lib/toast-error'
import { errorMessage, type RouterOutputs, trpc, UNBATCHED } from '@/lib/trpc'
import { usageMark } from '@/lib/usage'
import { isRowClick } from '@/lib/utils'
import {
  backupBlocked,
  deleteBlocked,
  dockerVolumeText,
  filesBlocked,
  sizeText,
  VOLUME_STATE,
  volumesTotal,
} from '@/lib/volumes'

type Vol = RouterOutputs['volumes']['list'][number]
type Storage = RouterOutputs['volumes']['storage']

/** How the data folder's path for Docker was found: the info button after "Stored in <folder>". */
const FOUND: Record<NonNullable<Storage['from']>, string> = {
  env: 'Set by `SPACE_STATION_HOST_DATA_DIR`.',
  mount: "The folder of the server mounted in Space station's container.",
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
        {/* while the storage check fails, the folder is where Space station sees it (its container's path on a
            server install), and the note after the copy button says so */}
        <PageTitle
          title="Volumes"
          info="A volume is a folder on the server, kept across deploys, that services of any project can mount. Deleting a service keeps its volumes unless you choose otherwise; delete them here when you no longer need the data."
          description={
            folder && (
              <span className="flex flex-wrap items-center gap-1">
                {/* a path has no spaces to break at: without this a long one is wider than a phone's screen */}
                Stored in <Code className="wrap-anywhere">{folder}</Code>
                <CopyButton value={folder} label="Copy the folder's path" />
                {storageError && <span className="text-xs">(as Space station sees it)</span>}
                {!storageError && storage.data?.from && FOUND[storage.data.from] && (
                  <InfoTip label="About the folder" text={FOUND[storage.data.from]} />
                )}
              </span>
            )
          }
          actions={
            total &&
            list.data?.length !== 0 &&
            ('bytes' in total ? (
              <span className="text-muted-foreground text-sm">{formatBytes(total.bytes)} in total</span>
            ) : (
              <span className="inline-flex items-center gap-0.5 text-muted-foreground text-sm">
                No total
                <InfoTip label="Why there is no total" text={total.missing} />
              </span>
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
        ) : !list.data ? (
          // failed before it ever loaded; a failed refetch keeps what is on screen
          <LoadError error={list.error} retrying={list.isFetching} onRetry={() => void list.refetch()} />
        ) : list.data.length === 0 ? (
          // a volume is added on a service's Volumes tab and created on deploy: there is no action here
          <EmptyHint>No volumes yet. Add one on a service's Volumes tab.</EmptyHint>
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
                  <TableHead className="w-28" />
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
  const navigate = useNavigate()
  const noFiles = filesBlocked(v, storageError)
  const openFiles = () => void navigate({ to: '/volumes/$volume/files', params: { volume: v.volume } })
  // a click anywhere on the row opens the volume's files, as its Files button does for the keyboard
  const openRow = (e: MouseEvent<HTMLTableRowElement>) => {
    if (!noFiles && isRowClick(e)) openFiles()
  }
  // top-aligned cells (TableCell centres them): a long problem text or several users must not float the other cells
  return (
    <TableRow className={noFiles ? undefined : 'cursor-pointer'} onClick={openRow}>
      <TableCell className="align-top">
        {/* named as mounts name it; the Docker volume is for those who look in Docker, so it is behind the info
            button with what the state means */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium font-mono">{v.volume}</span>
          <TonePill tone={state.tone}>{state.label}</TonePill>
          <InfoTip label={`About ${v.volume}`} text={`${state.hint} ${dockerVolumeText(v)}`} />
        </div>
        {v.problem && <p className="mt-1 max-w-md whitespace-normal text-destructive text-xs">{v.problem}</p>}
      </TableCell>
      <TableCell className="max-w-xs align-top">
        {/* the path Docker sees; where Space station's container has the folder, when that differs, is on demand */}
        {where && (
          <div className="flex items-center gap-1">
            <span className="truncate font-mono text-xs" title={where}>
              {where}
            </span>
            <CopyButton value={where} label={`Copy the path of ${v.volume}'s folder`} />
            {v.folder && v.ownFolder && v.ownFolder !== v.folder && (
              <InfoTip
                label={`About the folder of ${v.volume}`}
                text={`In Space station's container: \`${v.ownFolder}\``}
              />
            )}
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
          <RowAction label={`Files of ${v.volume}`} blocked={noFiles} onClick={openFiles}>
            {/* what the row is for: larger than the icons of the other actions */}
            <Folder className="size-5" />
          </RowAction>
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

function DeleteNotes({ volume }: { volume: Vol }) {
  const folder = volume.folder ?? volume.ownFolder
  const path = folder ? (
    <>
      {' '}
      <Code className="wrap-anywhere">{folder}</Code>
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
            Its Docker volume keeps its files in <Code className="wrap-anywhere">{volume.boundTo}</Code>: they
            stay there, as removing a Docker volume bound to a folder leaves the folder as it is.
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
      {/* a .tar.gz of every file in its folder, recorded in the audit log */}
      {volume.users.length > 0 && (
        <>
          <p>
            It is read while the services keep running: for a consistent copy of a database, stop them first.
          </p>
          <div className="flex flex-wrap gap-1">
            {volume.users.map((u) => (
              <Code key={u.serviceId}>{u.label}</Code>
            ))}
          </div>
        </>
      )}
      <p>
        The file holds every secret stored in the volume, such as keys or a database's data: keep it safe.
      </p>
    </>
  )
}
