import { formatBytes } from '@space-station/shared'
import { type QueryKey, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleAlert, DatabaseBackup, TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { toast } from 'sonner'
import { Code, InfoTip, LoadError, Loading } from '@/components/common'
import { PageBody, PageHeader, PageTitle, Section } from '@/components/page'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { CleanupRow } from '@/features/cleanup'
import { ProxyStatusCard } from '@/features/proxy-status'
import {
  CLEAN_UP_SECTION_ID,
  DiskAlerts,
  DiskBars,
  ServerSection,
  useServerLoad,
} from '@/features/server-load'
import { useSectionLink } from '@/hooks/use-section-link'
import { dateTime, duration } from '@/lib/format'
import { toastError } from '@/lib/toast-error'
import { errorMessage, trpc, trpcClient, UNBATCHED } from '@/lib/trpc'
import { cn } from '@/lib/utils'

export function SystemPage() {
  const info = useQuery(trpc.system.info.queryOptions())
  const disk = useQuery({ ...trpc.system.diskUsage.queryOptions(undefined, UNBATCHED), staleTime: 60_000 })
  const load = useServerLoad()
  // the proxy's card is above Clean up, and is not there until this answers
  const caddy = useQuery(trpc.domains.caddy.queryOptions())
  useSectionLink(CLEAN_UP_SECTION_ID, !info.isPending && !load.query.isPending && !caddy.isPending)
  const d = info.data?.docker
  return (
    <>
      <PageHeader crumbs={[{ label: 'System' }]} />
      <PageBody>
        <PageTitle title="System" />
        {info.data?.dockerError && (
          <Alert variant="destructive" className="mb-8">
            <CircleAlert />
            <AlertTitle>Docker is not reachable</AlertTitle>
            <AlertDescription>{info.data.dockerError}</AlertDescription>
          </Alert>
        )}
        <DiskAlerts disks={load.disks} />
        {/* apart from what asks Docker: the server's load is there when Docker is not */}
        <ServerSection load={load} />
        {info.isPending ? (
          <Loading />
        ) : !info.data ? (
          // failed before it ever loaded; a failed refetch keeps the page, and an open clean-up dialog
          <LoadError error={info.error} retrying={info.isFetching} onRetry={() => void info.refetch()} />
        ) : (
          <>
            <div className="mb-10 grid gap-4 md:grid-cols-2">
              <InfoCard title="Docker">
                {d ? (
                  <>
                    <Row
                      label="Engine"
                      info={`Space station calls the Docker API as version ${d.pinnedApiVersion}.`}
                    >
                      {d.version} · API {d.apiVersion}
                    </Row>
                    <Row label="Host">
                      {d.name} · {d.operatingSystem}
                    </Row>
                    <Row label="Hardware">
                      {d.cpus} CPUs · {formatBytes(d.memory)} memory · {d.arch}
                    </Row>
                    <Row label="Storage">
                      {d.storageDriver} · {d.imageStore} image store · cgroup v{d.cgroupVersion}
                    </Row>
                    <Row label="Containers">
                      {d.containersRunning} running of {d.containers} · {d.images} images
                    </Row>
                    <Row label="Endpoint">
                      <Code>{d.endpoint}</Code>
                    </Row>
                  </>
                ) : (
                  <p className="text-muted-foreground text-sm">Not connected</p>
                )}
              </InfoCard>
              <InfoCard title="Space station">
                <Row label="Version">{info.data.version}</Row>
                <Row label="Node.js">{info.data.node}</Row>
                <Row label="Running for">{duration(Date.now() - info.data.startedAt)}</Row>
                <Row label="Data">
                  <Code>{info.data.dataDir}</Code>
                </Row>
                <Row label="Instance">
                  <Code>{info.data.instanceId}</Code>
                </Row>
                <Row label="Tools">
                  docker CLI{' '}
                  <ToolVersion value={info.data.tools.dockerCli} dockerDown={!!info.data.dockerError} /> ·
                  Compose{' '}
                  <ToolVersion
                    value={info.data.tools.compose}
                    dockerDown={!!info.data.dockerError}
                    optional
                  />{' '}
                  · buildx <ToolVersion value={info.data.tools.buildx} dockerDown={!!info.data.dockerError} />{' '}
                  · git <ToolVersion value={info.data.tools.git} />
                </Row>
              </InfoCard>
            </div>
            <Section
              title="Proxy"
              info="The managed Caddy that serves your domains. Domains and certificates are on the Domains page."
            >
              <ProxyStatusCard hasInternalCa={false} />
            </Section>
            <Section
              title="Disk usage"
              info="Space used on the Docker host by everything, not only by Space station's objects. The data disk holds the volumes and Space station's own data, the Docker disk the images and containers; a server with one disk has both on it."
            >
              <DiskBars disks={load.disks} />
              {/* Docker is away, or `docker system df` failed: the tiles would look as if they were still loading */}
              {disk.error && !disk.data ? (
                <LoadError
                  error={disk.error}
                  retrying={disk.isFetching}
                  onRetry={() => void disk.refetch()}
                />
              ) : (
                <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                  <Stat
                    label="Images"
                    value={disk.data ? formatBytes(disk.data.layers) : null}
                    hint={disk.data ? `${disk.data.images} images` : undefined}
                  />
                  {/* Docker's volumes and the folders of Space station's volumes, which Docker does not size */}
                  <Stat
                    label="Volumes"
                    value={
                      disk.data
                        ? `${disk.data.volumesComplete ? '' : 'at least '}${formatBytes(disk.data.volumes)}`
                        : null
                    }
                    hint={
                      disk.data
                        ? `${formatBytes(disk.data.volumeFolders)} in volume folders${disk.data.volumesComplete ? '' : ', measured in part'}`
                        : undefined
                    }
                  />
                  <Stat
                    label="Container layers"
                    value={disk.data ? formatBytes(disk.data.containersSize) : null}
                    hint={disk.data ? `${disk.data.managedContainers} managed containers` : undefined}
                  />
                  <Stat label="Build cache" value={disk.data ? formatBytes(disk.data.buildCache) : null} />
                </div>
              )}
            </Section>
            <Section
              id={CLEAN_UP_SECTION_ID}
              title="Clean up"
              info="Removes the images Space station pulled or built that no deployment uses, helper containers left behind and networks whose project is gone. Never volumes, and never an image a container or a rollback needs. Automatic runs once a day and leaves a pulled image for 7 days after its last use; Clean up now removes it at once, and also offers the build cache and the untagged images of the whole Docker host."
            >
              <CleanupRow docker={!!info.data.docker} />
            </Section>
          </>
        )}
        <BackupsSection />
        <AuditLog />
      </PageBody>
    </>
  )
}

/**
 * A tool's version. Detection does not need the daemon, but while Docker is disconnected a failed check says little
 * about the CLI, so it reads "unknown" rather than "missing".
 */
function ToolVersion({
  value,
  dockerDown = false,
  optional = false,
}: {
  value: string | null
  dockerDown?: boolean
  /** The panel works without it (Compose: the panel exports compose files but never runs them). */
  optional?: boolean
}) {
  if (value) return <span>{value}</span>
  if (dockerDown) return <span className="text-muted-foreground">unknown</span>
  if (optional) return <span className="text-muted-foreground">not installed</span>
  return <span className="text-destructive">missing</span>
}

/**
 * The longest normal gap between two daily copies, plus a margin: a copy is made every 24 hours from the panel's
 * start, and at a start only when the last one is older than 20 hours, so a restart can stretch a gap to 44 hours.
 */
const BACKUP_OVERDUE_MS = (20 + 24 + 2) * 3_600_000

const BACKUP_KIND = { nightly: 'daily', manual: 'on demand', 'pre-migrate': 'before a migration' } as const

function BackupsSection() {
  const qc = useQueryClient()
  const q = useQuery(trpc.system.backups.queryOptions())
  const b = q.data
  const overdue = b ? b.lastBackupAt === null || Date.now() - b.lastBackupAt > BACKUP_OVERDUE_MS : false
  // the list shows the new copy, or why it failed; the audit log has the attempt either way. A first load still
  // running (the page just opened) may predate the copy, and invalidating would only wait for it: it is dropped
  const reload = (queryKey: QueryKey) =>
    void qc.cancelQueries({ queryKey }).then(() => qc.invalidateQueries({ queryKey }))
  const refresh = () => {
    reload(trpc.system.backups.queryKey())
    reload(['audit-log'])
  }
  const backup = useMutation(
    trpc.system.backupNow.mutationOptions({
      onSuccess: (r) => {
        toast.success('Database backed up', { description: `${r.name} (${formatBytes(r.size)})` })
        refresh()
      },
      onError: (e) => {
        toastError(e)
        refresh()
      },
    }),
  )
  return (
    <Section
      title="Database backups"
      info={`A copy of Space station's database every day and with each Back up now (the newest ${b?.keep ?? 7} of each kind are kept), plus one before each migration. Secrets in them stay encrypted with the master key. On a server install they are in the backups folder of the data folder on the server (\`SPACE_STATION_HOST_DATA_DIR\`, \`/srv/space-station\` by default). Copy them off the server now and then: Backups in docs/server-setup.md shows how.`}
      actions={
        <Button
          size="sm"
          variant="outline"
          // not `disabled` while it runs: that would drop the keyboard focus
          aria-disabled={backup.isPending || undefined}
          className={cn('shrink-0', backup.isPending && 'opacity-50')}
          onClick={() => !backup.isPending && backup.mutate()}
        >
          {backup.isPending ? <Spinner /> : <DatabaseBackup />}
          Back up now
        </Button>
      }
    >
      {!b ? (
        q.error ? (
          <p className="text-destructive text-sm">{errorMessage(q.error)}</p>
        ) : (
          <Loading />
        )
      ) : (
        <>
          {b.lastBackupError ? (
            <Alert variant="destructive" className="mb-4">
              <CircleAlert />
              <AlertTitle>The last copy failed</AlertTitle>
              <AlertDescription>{b.lastBackupError}</AlertDescription>
            </Alert>
          ) : (
            overdue && (
              <Alert variant="warning" className="mb-4">
                <TriangleAlert />
                <AlertTitle>
                  {`${b.lastBackupAt ? `No copy since ${dateTime(b.lastBackupAt)}` : 'No copy yet'}: Space station's log says why`}
                </AlertTitle>
              </Alert>
            )
          )}
          {b.files.length === 0 ? (
            <p className="text-muted-foreground text-sm">No copies yet.</p>
          ) : (
            <div className="overflow-hidden rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-44">Made</TableHead>
                    <TableHead>File</TableHead>
                    <TableHead>Kind</TableHead>
                    <TableHead className="text-right">Size</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {b.files.map((f) => (
                    <TableRow key={f.name}>
                      <TableCell className="text-muted-foreground text-xs">{dateTime(f.at)}</TableCell>
                      <TableCell className="font-mono text-xs">{f.name}</TableCell>
                      <TableCell className="text-xs">{BACKUP_KIND[f.kind]}</TableCell>
                      <TableCell className="text-right text-xs tabular-nums">{formatBytes(f.size)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          {/* where Space station sees them; the folder on the server is in the section's info */}
          <p className="mt-2 text-muted-foreground text-xs">
            In <Code>{b.dir}</Code> as Space station sees it. The master key is not in a copy: keep a copy of
            it elsewhere.
          </p>
        </>
      )}
    </Section>
  )
}

function InfoCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card className="gap-3">
      <CardContent>
        <h2 className="mb-3 font-medium">{title}</h2>
        <dl className="space-y-2 text-sm">{children}</dl>
      </CardContent>
    </Card>
  )
}

/** A row of an info card; `info` goes behind an info button after the value, for what is rarely needed. */
function Row({ label, info, children }: { label: string; info?: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7rem_1fr] gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">
        {children}
        {info && (
          <span className="ml-1 inline-flex align-middle">
            <InfoTip label={`About ${label}`} text={info} />
          </span>
        )}
      </dd>
    </div>
  )
}

function Stat({ label, value, hint }: { label: string; value: string | null; hint?: string }) {
  return (
    <Card className="gap-1 p-4">
      <div className="text-muted-foreground text-xs">{label}</div>
      <div className="font-semibold text-lg tabular-nums">{value ?? <Skeleton className="h-6 w-20" />}</div>
      {hint && <div className="text-muted-foreground text-xs">{hint}</div>}
    </Card>
  )
}

function AuditLog() {
  const log = useInfiniteQuery({
    queryKey: ['audit-log'],
    queryFn: ({ pageParam }) => trpcClient.system.audit.query({ limit: 50, before: pageParam }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => (last.length === 50 ? last.at(-1)?.id : undefined),
  })
  const rows = log.data?.pages.flat() ?? []
  return (
    <Section title="Audit log" info="Sign-ins, deploys, reveals of secrets and deletions.">
      {log.isPending ? (
        <Loading />
      ) : !log.data ? (
        // an empty table would read as "nothing was logged"
        <LoadError error={log.error} retrying={log.isFetching} onRetry={() => void log.refetch()} />
      ) : (
        <div className="overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-44">When</TableHead>
                <TableHead>Action</TableHead>
                <TableHead>Target</TableHead>
                <TableHead>Who</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="text-muted-foreground text-xs">{dateTime(r.at)}</TableCell>
                  <TableCell>
                    <span className="font-mono text-xs">{r.action}</span>
                    {r.detail && (
                      <div className="max-w-md truncate text-muted-foreground text-xs">{r.detail}</div>
                    )}
                  </TableCell>
                  <TableCell className="font-mono text-xs">{r.target}</TableCell>
                  <TableCell className="text-xs">
                    {r.actor}
                    {r.ip && <span className="text-muted-foreground"> · {r.ip}</span>}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {log.hasNextPage && (
        <div className="mt-3 flex justify-center">
          <Button
            size="sm"
            variant="outline"
            disabled={log.isFetchingNextPage}
            onClick={() => log.fetchNextPage()}
          >
            {log.isFetchingNextPage && <Spinner />}
            Older entries
          </Button>
        </div>
      )}
    </Section>
  )
}
