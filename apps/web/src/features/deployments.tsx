import {
  type DeploymentStatus,
  type GithubSource,
  IN_PROGRESS_DEPLOYMENT,
  shortSha,
} from '@space-station/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useSubscription } from '@trpc/tanstack-react-query'
import {
  ArrowLeft,
  CircleAlert,
  CircleCheck,
  CircleX,
  Ellipsis,
  GitBranch,
  GitCommitHorizontal,
  History,
  Loader,
  RotateCcw,
  Square,
  Zap,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Combobox } from '@/components/combobox'
import { BlockedButton, EmptyHint, LoadError, Loading } from '@/components/common'
import { DeploymentStatusPill } from '@/components/status'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ChangeList } from '@/features/staged-changes'
import { canRollBackTo, triggerLabel } from '@/lib/deployments'
import { dateTime, duration, timeAgo } from '@/lib/format'
import { RETRY_MS } from '@/lib/live'
import { appendLines, EMPTY_LOG, type LogLines } from '@/lib/log-lines'
import { toastError } from '@/lib/toast-error'
import { errorCode, errorMessage, type RouterInputs, type RouterOutputs, signedOut, trpc } from '@/lib/trpc'
import { cn } from '@/lib/utils'
import { LogViewer, type ViewLine } from './log-viewer'

type DeploymentItem = RouterOutputs['deployments']['list'][number]
type LogKind = NonNullable<RouterInputs['deployments']['log']['kind']>

/** Why a rollback or a commit deploy waits: either would be mixed up with the staged changes. */
const STAGED_FIRST = 'Discard or deploy the staged changes first'

const STEP_LABEL: Record<string, string> = {
  source: 'Pull image',
  infrastructure: 'Networks and volumes',
  update: 'Update in place',
  'stop-previous': 'Stop previous container',
  create: 'Create container',
  start: 'Start container',
  health: 'Health check',
  activate: 'Switch over',
}

export function DeploymentsTab({
  serviceId,
  deploymentId,
  hasDraft,
  github,
  onOpen,
}: {
  serviceId: string
  deploymentId?: string
  hasDraft: boolean
  /** The applied GitHub source, when the service builds from a repository. */
  github: GithubSource | null
  onOpen: (deploymentId: string | undefined) => void
}) {
  if (deploymentId)
    return <DeploymentDetail id={deploymentId} hasDraft={hasDraft} onBack={() => onOpen(undefined)} />
  return <DeploymentList serviceId={serviceId} hasDraft={hasDraft} github={github} onOpen={onOpen} />
}

function DeploymentList({
  serviceId,
  hasDraft,
  github,
  onOpen,
}: {
  serviceId: string
  hasDraft: boolean
  github: GithubSource | null
  onOpen: (id: string) => void
}) {
  const list = useQuery(trpc.deployments.list.queryOptions({ serviceId, limit: 100 }))
  const [rollbackTo, setRollbackTo] = useState<DeploymentItem | null>(null)
  const [pickCommit, setPickCommit] = useState(false)
  if (list.isPending) return <Loading />
  // failed before it ever loaded; a failed refetch keeps the list (and an open dialog)
  if (!list.data)
    return <LoadError error={list.error} retrying={list.isFetching} onRetry={() => void list.refetch()} />
  if (list.data.length === 0)
    // the sheet's banner says how to get the first one
    return <EmptyHint>No deployments yet.</EmptyHint>
  return (
    <>
      {github && (
        <div className="mb-3 flex items-center gap-2 text-muted-foreground text-sm">
          <GitBranch className="size-4" />
          <span className="min-w-0 truncate font-mono text-xs">
            {github.repo} · {github.branch}
            {github.commit && ` @ ${shortSha(github.commit)} (pinned)`}
          </span>
          <BlockedButton
            size="sm"
            variant="outline"
            className="ml-auto"
            blocked={hasDraft ? STAGED_FIRST : null}
            onClick={() => setPickCommit(true)}
          >
            <GitCommitHorizontal />
            Deploy a commit…
          </BlockedButton>
        </div>
      )}
      <ul className="divide-y overflow-hidden rounded-lg border">
        {list.data.map((d) => (
          <DeploymentRow
            key={d.id}
            d={d}
            onOpen={() => d.id && onOpen(d.id)}
            onRollback={() => setRollbackTo(d)}
            canRollback={!hasDraft}
          />
        ))}
      </ul>
      <RollbackDialog target={rollbackTo} onClose={() => setRollbackTo(null)} onDone={(id) => onOpen(id)} />
      {github && (
        <DeployCommitDialog
          open={pickCommit}
          onOpenChange={setPickCommit}
          serviceId={serviceId}
          source={github}
          deployedShas={new Set(list.data.map((d) => d.gitSha).filter((x): x is string => !!x))}
          onDone={(id) => onOpen(id)}
        />
      )}
    </>
  )
}

/**
 * Builds and deploys one commit of the repository, without changing the service's settings: the next redeploy
 * goes back to the newest commit of the branch (or the pinned one).
 */
function DeployCommitDialog({
  open,
  onOpenChange,
  serviceId,
  source,
  deployedShas,
  onDone,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  serviceId: string
  source: GithubSource
  deployedShas: Set<string>
  onDone: (deploymentId: string) => void
}) {
  const [branch, setBranch] = useState(source.branch)
  const [sha, setSha] = useState<string | null>(null)
  const [typed, setTyped] = useState('')
  const branches = useQuery({
    ...trpc.github.branches.queryOptions({ repo: source.repo }),
    enabled: open,
    staleTime: 30_000,
    retry: false,
  })
  const commits = useQuery({
    ...trpc.github.commits.queryOptions({ repo: source.repo, branch }),
    enabled: open && !!branch,
    staleTime: 30_000,
    retry: false,
  })
  const deploy = useMutation(
    trpc.services.deployCommit.mutationOptions({
      onSuccess: (r) => {
        toast.success('Building the commit')
        onOpenChange(false)
        onDone(r.deploymentId)
      },
    }),
  )
  const resetDeploy = deploy.reset
  useEffect(() => {
    if (!open) return
    setBranch(source.branch)
    setSha(null)
    setTyped('')
    resetDeploy()
  }, [open, source.branch, resetDeploy])
  const typedSha = /^[0-9a-f]{40}$/.test(typed.trim().toLowerCase()) ? typed.trim().toLowerCase() : null
  // a SHA in the field replaces the commit clicked in the list, also while it is not a full SHA yet
  const typing = typed.trim() !== ''
  const chosen = typing ? typedSha : sha
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(760px,90vh)] flex-col gap-4 sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Deploy a commit</DialogTitle>
          <DialogDescription>
            The settings stay as they are: the next redeploy builds{' '}
            {source.commit ? 'the pinned commit' : `the newest commit of ${source.branch}`} again.
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground text-sm">Branch</span>
          <Combobox
            className="w-60"
            value={branch}
            display={<span className="font-mono text-[13px]">{branch}</span>}
            placeholder="Choose a branch"
            searchPlaceholder="Search branches"
            items={(branches.data ?? []).map((b) => ({ value: b.name }))}
            loading={branches.isFetching}
            onChange={(b) => {
              setBranch(b)
              setSha(null)
            }}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border">
          {commits.isPending && commits.fetchStatus !== 'idle' ? (
            <div className="flex items-center justify-center gap-2 p-8 text-muted-foreground text-sm">
              <Spinner /> Loading commits…
            </div>
          ) : commits.error ? (
            <p className="p-4 text-destructive text-sm">{errorMessage(commits.error)}</p>
          ) : (
            <ul className="divide-y">
              {(commits.data ?? []).map((c) => (
                <li key={c.sha}>
                  <button
                    type="button"
                    className={cn(
                      'flex w-full items-start gap-3 px-3 py-2 text-left hover:bg-muted/50',
                      sha === c.sha && !typing && 'bg-primary/10 hover:bg-primary/15',
                    )}
                    onClick={() => {
                      setSha(c.sha)
                      setTyped('')
                    }}
                  >
                    <GitCommitHorizontal
                      className={cn(
                        'mt-0.5 size-4 shrink-0',
                        sha === c.sha && !typing ? 'text-primary' : 'text-muted-foreground',
                      )}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{c.message}</span>
                      <span className="block text-muted-foreground text-xs">
                        <span className="font-mono">{shortSha(c.sha)}</span> · {c.author}
                        {c.date ? ` · ${timeAgo(c.date)}` : ''}
                        {deployedShas.has(c.sha) && ' · deployed before'}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="shrink-0 text-muted-foreground text-sm">Or a SHA</span>
          <Input
            className="h-8 min-w-0 flex-1 font-mono text-xs"
            placeholder="full 40-character commit SHA"
            spellCheck={false}
            value={typed}
            aria-invalid={typing && !typedSha}
            aria-label="Commit SHA"
            onChange={(e) => setTyped(e.target.value)}
          />
        </div>
        {deploy.error && (
          <Alert variant="destructive">
            <AlertDescription>{errorMessage(deploy.error)}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={!chosen || deploy.isPending}
            onClick={() => chosen && deploy.mutate({ id: serviceId, sha: chosen })}
          >
            {deploy.isPending && <Spinner />}
            Deploy {chosen ? shortSha(chosen) : ''}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function DeploymentRow({
  d,
  onOpen,
  onRollback,
  canRollback,
}: {
  d: DeploymentItem
  onOpen: () => void
  onRollback: () => void
  canRollback: boolean
}) {
  const status = d.status as DeploymentStatus
  const running = IN_PROGRESS_DEPLOYMENT.has(status)
  const cancel = useMutation(trpc.deployments.cancel.mutationOptions({ onError: (e) => toastError(e) }))
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the row's buttons are keyboard reachable; the row click is a shortcut
    <li
      className={cn(
        'group flex cursor-pointer items-center gap-3 px-4 py-3 hover:bg-muted/40',
        d.active && 'bg-success/[0.04]',
      )}
      onClick={onOpen}
    >
      <div className="w-24 shrink-0">
        <DeploymentStatusPill status={d.active ? 'active' : status} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-medium">#{d.seq}</span>
          <span className="text-muted-foreground">{triggerLabel(d.trigger)}</span>
          {d.strategy === 'live' && (
            <span className="inline-flex items-center gap-0.5 text-success text-xs">
              <Zap className="size-3" />
              live
            </span>
          )}
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-2 text-muted-foreground text-xs">
          {d.gitSha ? (
            <span className="inline-flex min-w-0 items-center gap-1">
              <GitCommitHorizontal className="size-3 shrink-0" />
              <span className="font-mono">{shortSha(d.gitSha)}</span>
              {d.gitMessage && <span className="truncate">{d.gitMessage}</span>}
            </span>
          ) : (
            <span className="truncate font-mono">{d.imageRef ?? d.source}</span>
          )}
          {status === 'failed' && d.error && <span className="truncate text-destructive">{d.error}</span>}
        </div>
      </div>
      <div className="hidden shrink-0 text-right text-muted-foreground text-xs sm:block">
        <div title={dateTime(d.createdAt)}>{timeAgo(d.createdAt)}</div>
        <div>
          {running ? 'running…' : duration(d.finishedAt && d.startedAt ? d.finishedAt - d.startedAt : null)}
        </div>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
          <Button
            size="icon-sm"
            variant="ghost"
            className="opacity-60 group-hover:opacity-100"
            aria-label={`Actions for deployment #${d.seq}`}
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-max min-w-40" onClick={(e) => e.stopPropagation()}>
          <DropdownMenuItem onSelect={onOpen}>View logs</DropdownMenuItem>
          {running && d.id && (
            <DropdownMenuItem variant="destructive" onSelect={() => d.id && cancel.mutate({ id: d.id })}>
              <Square />
              Cancel deployment
            </DropdownMenuItem>
          )}
          {canRollBackTo(d) && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!canRollback} onSelect={onRollback}>
                <RotateCcw />
                Roll back to #{d.seq}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}

function RollbackDialog({
  target,
  onClose,
  onDone,
}: {
  target: DeploymentItem | null
  onClose: () => void
  onDone: (id: string) => void
}) {
  const rollback = useMutation(
    trpc.services.rollback.mutationOptions({
      onSuccess: (r) => {
        toast.success(`Rolling back to #${target?.seq}`)
        onClose()
        onDone(r.deploymentId)
      },
      onError: (e) => toastError(e),
    }),
  )
  // what reverts, compared with the current settings: always fresh, secrets may have been rotated a minute ago
  const preview = useQuery({
    ...trpc.deployments.rollbackPreview.queryOptions({ deploymentId: target?.id ?? '' }),
    enabled: !!target?.id,
    staleTime: 0,
    gcTime: 0,
  })
  // what an apply of those settings would be refused for: the server refuses the rollback too
  const problems = preview.data?.problems ?? []
  return (
    <AlertDialog open={target !== null} onOpenChange={(o) => !o && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{`Roll back to deployment #${target?.seq}?`}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>
                Deploys the image and settings of #{target?.seq} again; they become the service's current
                settings. Compared with now:
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="max-h-72 overflow-y-auto rounded-lg border px-3 py-2">
          {preview.isPending ? (
            <div className="flex items-center gap-2 py-1 text-muted-foreground text-xs">
              <Spinner /> Comparing with the current settings…
            </div>
          ) : preview.error ? (
            <p className="py-1 text-destructive text-xs">{errorMessage(preview.error)}</p>
          ) : preview.data.changes.length === 0 && preview.data.env.length === 0 ? (
            <p className="py-1 text-muted-foreground text-xs">
              The settings are the same: only the image changes.
            </p>
          ) : (
            <div className="space-y-2">
              {/* no live/restart tags: a rollback always starts a new container (a line below warns of downtime) */}
              {preview.data.changes.length > 0 && (
                <ChangeList changes={preview.data.changes} impact={false} />
              )}
              {preview.data.env.length > 0 && <EnvDifferences env={preview.data.env} />}
            </div>
          )}
        </div>
        {problems.length > 0 && (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertTitle>Cannot roll back</AlertTitle>
            <AlertDescription>
              <ul className="list-disc pl-4">
                {problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        {(preview.data?.warnings ?? []).map((w) => (
          <p key={w} className="text-warning text-xs">
            {w}
          </p>
        ))}
        {preview.data && rollbackDowntime(preview.data) && (
          <p className="text-sm">Brief downtime: the current container stops before the new one starts.</p>
        )}
        {/* a rollback is not a redeploy that keeps a stopped service stopped: it starts it, as the review says for updates */}
        {preview.data && !preview.data.running && (
          <p className="text-sm text-warning">The service is not running: the rollback starts it.</p>
        )}
        <p className="text-muted-foreground text-sm">
          Volume data is not rolled back: an app that migrated its database may not start on older code.
          {/* only when the rollback brings back values of shared or referenced variables */}
          {!!preview.data?.env.length &&
            ' The restored values of shared and referenced variables stay until the service is deployed again.'}
        </p>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={rollback.isPending}>Cancel</AlertDialogCancel>
          <Button
            disabled={rollback.isPending || problems.length > 0}
            onClick={() => target?.id && rollback.mutate({ deploymentId: target.id })}
          >
            {rollback.isPending && <Spinner />}
            Roll back
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * Whether the rollback stops a running container before its new one starts, as the engine will choose it (a rollback
 * never updates in place), which means downtime. Start-first switches over once the new container is healthy. A
 * service that is not running has nothing to stop, but the rollback starts it: the dialog says that on a line of its
 * own.
 */
function rollbackDowntime({
  strategy,
  running,
}: Pick<RouterOutputs['deployments']['rollbackPreview'], 'strategy' | 'running'>): boolean {
  return strategy !== 'start-first' && running
}

const ENV_DIFFERENCE: Record<'added' | 'removed' | 'changed', string> = {
  changed: 'value differs',
  added: 'set again (removed since)',
  removed: 'not set (added since)',
}

/**
 * Variables whose deployed value differs (shared or referenced ones too), by name only: their values never leave
 * the server.
 */
function EnvDifferences({ env }: { env: RouterOutputs['deployments']['rollbackPreview']['env'] }) {
  return (
    <div>
      <p className="py-1 text-[11px] text-muted-foreground">Resolved values that differ</p>
      <ul className="divide-y divide-border/60">
        {env.map((e) => (
          <li key={e.key} className="grid grid-cols-[minmax(0,11rem)_1fr] items-start gap-3 py-1.5 text-xs">
            <span className="truncate font-mono text-muted-foreground" title={e.key}>
              {e.key}
            </span>
            <span className={cn(e.secret && 'text-warning')}>
              {e.secret && e.kind === 'changed'
                ? 'secret differs (rotated since)'
                : `${e.secret ? 'secret ' : ''}${ENV_DIFFERENCE[e.kind]}`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function DeploymentDetail({ id, hasDraft, onBack }: { id: string; hasDraft: boolean; onBack: () => void }) {
  const d = useQuery(trpc.deployments.get.queryOptions({ id }))
  const [rollback, setRollback] = useState(false)
  const cancel = useMutation(trpc.deployments.cancel.mutationOptions({ onError: (e) => toastError(e) }))
  if (d.isPending) return <Loading />
  // failed before it ever loaded; a failed refetch keeps the deployment, its log and an open dialog
  if (!d.data)
    return (
      <div className="space-y-3">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft />
          All deployments
        </Button>
        <LoadError error={d.error} retrying={d.isFetching} onRetry={() => void d.refetch()} />
      </div>
    )
  const dep = d.data
  const status = dep.status as DeploymentStatus
  const running = IN_PROGRESS_DEPLOYMENT.has(status)
  const github = dep.sourceType === 'github'
  // opened while its image is still to be built (a rollback reuses one), a GitHub deployment shows the build
  const firstTab = github && running && !dep.imageRef && !dep.rollbackOf ? 'build' : 'deploy'
  /** Downloaded logs are named <service>-<seq>-<log>.log. */
  const fileName = (log: string) => `${dep.serviceSlug}-${dep.seq}-${log}.log`
  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="ghost" size="sm" className="-ml-2" onClick={onBack}>
          <ArrowLeft />
          All deployments
        </Button>
        <div className="flex items-center gap-2">
          <span className="font-medium">#{dep.seq}</span>
          <DeploymentStatusPill status={dep.active ? 'active' : status} />
          <span className="text-muted-foreground text-sm">{triggerLabel(dep.trigger)}</span>
        </div>
        <div className="ml-auto flex gap-2">
          {running && (
            <Button
              size="sm"
              variant="destructive"
              disabled={cancel.isPending}
              onClick={() => cancel.mutate({ id })}
            >
              <Square />
              Cancel
            </Button>
          )}
          {canRollBackTo(dep) && (
            <BlockedButton
              size="sm"
              variant="outline"
              blocked={hasDraft ? STAGED_FIRST : null}
              onClick={() => setRollback(true)}
            >
              <History />
              Roll back to this
            </BlockedButton>
          )}
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-x-6 gap-y-2 rounded-lg border bg-card/50 p-4 text-sm sm:grid-cols-4">
        <Meta label="Started">{dateTime(dep.startedAt ?? dep.createdAt)}</Meta>
        <Meta label="Duration">
          {running
            ? 'running…'
            : duration(dep.finishedAt && dep.startedAt ? dep.finishedAt - dep.startedAt : null)}
        </Meta>
        <Meta label="Strategy">{dep.strategy ?? '–'}</Meta>
        <Meta label="Container">
          <span className="font-mono text-xs">{dep.containerName ?? '–'}</span>
        </Meta>
        <Meta label="Image" wide>
          <span className="break-all font-mono text-xs">{dep.imageRef ?? dep.source}</span>
          {dep.repoDigest && (
            <div className="break-all font-mono text-[11px] text-muted-foreground">{dep.repoDigest}</div>
          )}
        </Meta>
        {dep.gitSha && (
          <Meta label="Commit" wide>
            <span className="font-mono text-xs">{shortSha(dep.gitSha)}</span> {dep.gitMessage}
          </Meta>
        )}
      </dl>

      {status === 'failed' && dep.error && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertTitle>Deployment failed</AlertTitle>
          <AlertDescription className="whitespace-pre-line break-words">{dep.error}</AlertDescription>
        </Alert>
      )}

      {dep.steps.length > 0 && (
        <ol className="flex flex-wrap gap-x-5 gap-y-2 text-xs">
          {dep.steps.map((s) => (
            <li key={s.id} className="flex items-center gap-1.5" title={s.detail ?? undefined}>
              {s.status === 'done' ? (
                <CircleCheck className="size-3.5 text-success" />
              ) : s.status === 'failed' ? (
                <CircleX className="size-3.5 text-destructive" />
              ) : running ? (
                <Loader className="size-3.5 animate-spin text-sky-400" />
              ) : (
                <CircleX className="size-3.5 text-muted-foreground" />
              )}
              <span className={cn(s.status === 'failed' && 'text-destructive')}>
                {s.step === 'source' && dep.sourceType === 'github'
                  ? 'Build image'
                  : (STEP_LABEL[s.step] ?? s.step)}
              </span>
              {s.finished_at && (
                <span className="text-muted-foreground">{duration(s.finished_at - s.started_at)}</span>
              )}
            </li>
          ))}
        </ol>
      )}

      {/* keyed: another deployment opened in place starts on its own first tab (it may have no build log) */}
      <Tabs key={id} defaultValue={firstTab} className="min-h-0 flex-1">
        <TabsList>
          <TabsTrigger value="deploy">Deploy log</TabsTrigger>
          {github && <TabsTrigger value="build">Build log</TabsTrigger>}
          <TabsTrigger value="runtime" disabled={status === 'queued'}>
            Container output
          </TabsTrigger>
          <TabsTrigger value="changes">
            Changes
            {dep.previousSeq !== null && (
              <span className="text-muted-foreground"> since #{dep.previousSeq}</span>
            )}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="deploy" className="min-h-0">
          <DeployLog key={id} id={id} kind="deploy" fileName={fileName('deploy')} />
        </TabsContent>
        {github && (
          <TabsContent value="build" className="min-h-0">
            <DeployLog key={id} id={id} kind="build" fileName={fileName('build')} />
          </TabsContent>
        )}
        <TabsContent value="runtime" className="min-h-0">
          <RuntimeLog key={id} serviceId={dep.serviceId} deploymentId={id} fileName={fileName('container')} />
        </TabsContent>
        <TabsContent value="changes">
          {dep.previousSeq === null ? (
            <p className="text-muted-foreground text-sm">The first deployment of this service.</p>
          ) : (
            <div className="rounded-lg border p-4">
              {/* no live/restart tags: the Strategy above says how this deployment applied them */}
              <ChangeList changes={dep.changes} impact={false} />
            </div>
          )}
        </TabsContent>
      </Tabs>
      <RollbackDialog
        target={rollback ? (dep as DeploymentItem) : null}
        onClose={() => setRollback(false)}
        onDone={() => onBack()}
      />
    </div>
  )
}

function Meta({ label, wide, children }: { label: string; wide?: boolean; children: React.ReactNode }) {
  return (
    <div className={cn('min-w-0', wide && 'col-span-2')}>
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="mt-0.5 truncate">{children}</dd>
    </div>
  )
}

/** One log of a deployment, live while it runs: its deploy steps, or the output of its image build. */
function DeployLog({ id, kind, fileName }: { id: string; kind: LogKind; fileName: string }) {
  const [log, setLog] = useState<LogLines<ViewLine>>(EMPTY_LOG)
  const [done, setDone] = useState(false)
  const sub = useSubscription(
    trpc.deployments.log.subscriptionOptions(
      { id, kind },
      {
        onStarted: () => {
          setLog(EMPTY_LOG)
          setDone(false)
        },
        onData: (d) => {
          setLog((prev) => appendLines(prev, d.lines))
          if (d.done) setDone(true)
        },
      },
    ),
  )
  return (
    <LogViewer
      className="h-[min(60vh,640px)]"
      lines={log.lines}
      dropped={log.dropped}
      fileName={fileName}
      emptyText={
        sub.status === 'error'
          ? errorMessage(sub.error)
          : !done
            ? 'Waiting for output…'
            : kind === 'build'
              ? 'No build output. See the deploy log.'
              : 'No output'
      }
      status={sub.status === 'error' ? 'Disconnected' : done ? 'Finished' : 'Live'}
    />
  )
}

/**
 * Container stdout/stderr of a deployment, following new lines; without a deploymentId, of the one the Logs tab shows
 * (the server's loggedDeployment). An error of the server's ends the stream (Docker restarted): it says Disconnected
 * and a new one starts after a while, with the last lines again.
 */
export function RuntimeLog({
  serviceId,
  deploymentId,
  fileName,
  className,
}: {
  serviceId: string
  deploymentId?: string
  fileName: string
  className?: string
}) {
  const [log, setLog] = useState<LogLines<ViewLine>>(EMPTY_LOG)
  const [note, setNote] = useState<string | null>(null)
  /** The server ended the stream (the container is gone or stopped for good): no longer following. */
  const [ended, setEnded] = useState(false)
  const retry = useRef<{ attempt: number; timer?: number }>({ attempt: 0 })
  const restart = useRef(() => {})
  /** A new stream sends the last lines again: its first ones replace those shown, which stay if it fails before that. */
  const startOver = useRef(false)
  const sub = useSubscription(
    trpc.deployments.runtimeLog.subscriptionOptions(
      { serviceId, deploymentId, tail: 1000 },
      {
        enabled: !!serviceId,
        onStarted: () => {
          window.clearTimeout(retry.current.timer)
          startOver.current = true
          setNote(null)
          setEnded(false)
        },
        onData: (d) => {
          retry.current.attempt = 0
          if (d.lines.length) {
            const over = startOver.current
            startOver.current = false
            setLog((prev) => appendLines(over ? EMPTY_LOG : prev, d.lines))
          }
          // a null note clears one (e.g. "Container stopped…" once it runs again)
          setNote(d.note ?? null)
        },
        onStopped: () => setEnded(true),
        onComplete: () => setEnded(true),
        onError: (err) => {
          // the session is gone, or the service is: a new stream would only fail again
          if (signedOut(err) || errorCode(err) === 'NOT_FOUND') return
          const r = retry.current
          window.clearTimeout(r.timer)
          r.timer = window.setTimeout(
            () => restart.current(),
            RETRY_MS[Math.min(r.attempt++, RETRY_MS.length - 1)],
          )
        },
      },
    ),
  )
  useEffect(() => {
    restart.current = sub.reset
  }, [sub.reset])
  useEffect(() => () => window.clearTimeout(retry.current.timer), [])
  return (
    <LogViewer
      className={cn('h-[min(60vh,640px)]', className)}
      lines={log.lines}
      dropped={log.dropped}
      fileName={fileName}
      emptyText={
        sub.status === 'error'
          ? errorMessage(sub.error)
          : (note ?? (ended ? 'No output' : 'Waiting for output…'))
      }
      status={sub.status === 'error' ? 'Disconnected' : (note ?? (ended ? 'Ended' : 'Following'))}
    />
  )
}
