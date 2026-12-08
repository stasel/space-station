import { type DeploymentStatus, IN_PROGRESS_DEPLOYMENT } from '@space-station/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useBlocker } from '@tanstack/react-router'
import {
  ChartLine,
  Ellipsis,
  ExternalLink,
  GitCompareArrows,
  History,
  Play,
  RefreshCw,
  Rocket,
  RotateCcw,
  ScrollText,
  Settings2,
  Square,
  TriangleAlert,
  Variable,
} from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog, CopyButton, Loading } from '@/components/common'
import { ServiceStatusBadge } from '@/components/status'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { DeploymentsTab, RuntimeLog } from '@/features/deployments'
import { MetricsTab } from '@/features/metrics'
import { SettingsTab, UnstagedEditsContext } from '@/features/service-settings'
import { VariablesEditor } from '@/features/variables'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { ServiceIcon } from '@/lib/icons'
import { errorMessage, type RouterOutputs, trpc } from '@/lib/trpc'
import type { ServiceTab } from '@/router'

type At = { pathname: string; search: unknown }

/** A navigation away from the open service: to none (the sheet closes), to another one or to another page. */
function leavesService({ current, next }: { current: At; next: At }): boolean {
  const service = (at: At) => (at.search as { service?: unknown }).service
  return next.pathname !== current.pathname || service(next) !== service(current)
}

export function ServiceSheet({
  serviceId,
  tab,
  deploymentId,
  onClose,
  onTab,
  onDeployment,
  onReview,
}: {
  serviceId: string
  tab: ServiceTab
  deploymentId?: string
  onClose: () => void
  onTab: (tab: ServiceTab) => void
  onDeployment: (id: string | undefined) => void
  onReview: () => void
}) {
  const svc = useQuery(trpc.services.get.queryOptions({ id: serviceId }))
  const domains = useQuery(trpc.domains.list.queryOptions())
  const settings = useQuery(trpc.settings.get.queryOptions())
  const s = svc.data
  // Variables and Settings mount on their first visit and then stay mounted (only hidden), so edits in progress
  // survive a look at another tab. Not before: the settings look up a GitHub source's repository and branches
  const [visited, setVisited] = useState<ReadonlySet<ServiceTab>>(() => new Set([tab]))
  if (!visited.has(tab)) setVisited(new Set([...visited, tab]))
  const keep = (t: ServiceTab) => visited.has(t) || undefined
  // titles of the settings sections with edits that are not staged yet. The ref is current at once; the state
  // (a render later) arms the guard and names the sections
  const [unstaged, setUnstaged] = useState<ReadonlySet<string>>(() => new Set())
  const unstagedNow = useRef<ReadonlySet<string>>(unstaged)
  const reportUnstaged = useCallback((section: string, dirty: boolean) => {
    if (unstagedNow.current.has(section) === dirty) return
    const next = new Set(unstagedNow.current)
    if (dirty) next.add(section)
    else next.delete(section)
    unstagedNow.current = next
    setUnstaged(next)
  }, [])
  // the edits live in the sheet: closing it (Escape, the overlay, X), Back or another page would throw them away.
  // Switching tabs keeps them (the settings stay mounted)
  const hasUnstaged = useCallback(() => unstagedNow.current.size > 0, [])
  const leaving = useBlocker({
    shouldBlockFn: useCallback((args) => hasUnstaged() && leavesService(args), [hasUnstaged]),
    disabled: unstaged.size === 0,
    enableBeforeUnload: hasUnstaged,
    withResolver: true,
  })
  // opened by a card (a navigation), not a trigger of its own: closing it sends the focus back to that card
  const returnFocus = useReturnFocus()
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        className="w-full gap-0 overflow-hidden p-0 sm:max-w-[min(66rem,calc(100vw-3rem))]"
        {...returnFocus}
      >
        <ConfirmDialog
          open={leaving.status === 'blocked'}
          onOpenChange={(o) => !o && leaving.reset?.()}
          title="Discard unstaged changes?"
          description={
            <p>
              {[...unstaged].join(', ')} {unstaged.size === 1 ? 'has' : 'have'} edits that are not staged yet.
              Leaving throws them away.
            </p>
          }
          confirmLabel="Discard"
          onConfirm={() => leaving.proceed?.()}
        />
        {!s ? (
          <>
            <SheetHeader className="sr-only">
              <SheetTitle>Service</SheetTitle>
              <SheetDescription>Loading</SheetDescription>
            </SheetHeader>
            {svc.error ? (
              <p className="p-6 text-destructive text-sm">{errorMessage(svc.error)}</p>
            ) : (
              <Loading className="h-full" />
            )}
          </>
        ) : (
          <Tabs
            value={tab}
            onValueChange={(v) => onTab(v as ServiceTab)}
            className="flex h-full min-h-0 flex-col gap-0"
          >
            <SheetHeader className="gap-3 border-b px-6 pt-5 pb-0">
              <div className="flex items-start gap-3 pr-8">
                <ServiceIcon icon={s.icon} seed={s.slug} size="lg" />
                <div className="min-w-0 flex-1">
                  <SheetTitle className="flex items-center gap-2 text-lg">
                    <span className="truncate">{s.name}</span>
                    <ServiceStatusBadge status={s.status} className="font-normal" />
                  </SheetTitle>
                  <SheetDescription asChild>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                      <span className="truncate font-mono">{s.source}</span>
                      <span className="inline-flex items-center font-mono">
                        {s.privateDomain}
                        <CopyButton value={s.privateDomain} label="Copy private hostname" />
                      </span>
                    </div>
                  </SheetDescription>
                  {s.urls.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
                      {s.urls.map((u) => (
                        <a
                          key={u}
                          href={u}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-primary text-sm hover:underline"
                        >
                          {u.replace(/^https?:\/\//, '')}
                          <ExternalLink className="size-3" />
                        </a>
                      ))}
                    </div>
                  )}
                </div>
                <ServiceActions
                  service={s}
                  onDeployment={(id) => {
                    onTab('deployments')
                    onDeployment(id)
                  }}
                />
              </div>
              <ServiceBanner
                service={s}
                onReview={onReview}
                onDeployment={(id) => {
                  onTab('deployments')
                  onDeployment(id)
                }}
              />
              <DriftBanner
                service={s}
                onDeployment={(id) => {
                  onTab('deployments')
                  onDeployment(id)
                }}
              />
              <TabsList variant="line" className="-mb-px h-10">
                <TabsTrigger value="deployments">
                  <History />
                  Deployments
                </TabsTrigger>
                <TabsTrigger value="variables">
                  <Variable />
                  Variables
                </TabsTrigger>
                <TabsTrigger value="metrics" disabled={s.isNew}>
                  <ChartLine />
                  Metrics
                </TabsTrigger>
                <TabsTrigger value="logs" disabled={s.isNew}>
                  <ScrollText />
                  Logs
                </TabsTrigger>
                <TabsTrigger value="settings">
                  <Settings2 />
                  Settings
                </TabsTrigger>
              </TabsList>
            </SheetHeader>
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
              <TabsContent value="deployments">
                <DeploymentsTab
                  serviceId={s.id}
                  deploymentId={deploymentId}
                  // a staged deletion is a staged change too: settle it before deploying something else
                  hasDraft={s.staged || s.pendingDelete > 0}
                  github={s.spec?.source.type === 'github' ? s.spec.source : null}
                  onOpen={onDeployment}
                />
              </TabsContent>
              <TabsContent
                value="variables"
                forceMount={keep('variables')}
                className="data-[state=inactive]:hidden"
              >
                <VariablesEditor
                  target={{ kind: 'service', serviceId: s.id }}
                  buildArgs={s.sourceType === 'github'}
                  disabled={s.pendingDelete ? 'This service is staged for deletion.' : undefined}
                />
              </TabsContent>
              <TabsContent value="metrics">
                {tab === 'metrics' && !s.isNew && <MetricsTab serviceId={s.id} />}
              </TabsContent>
              <TabsContent value="logs">
                {tab === 'logs' && !s.isNew && (
                  <RuntimeLog
                    key={s.activeDeployment?.id ?? 'none'}
                    serviceId={s.id}
                    // named as the deployment's own download: <service>-<seq>-<log>.log
                    fileName={`${s.slug}-${s.activeDeployment?.seq ?? 'none'}-container.log`}
                    className="h-[calc(100vh-15rem)]"
                  />
                )}
              </TabsContent>
              <TabsContent
                value="settings"
                forceMount={keep('settings')}
                className="data-[state=inactive]:hidden"
              >
                <UnstagedEditsContext.Provider value={reportUnstaged}>
                  <SettingsTab
                    service={s}
                    domains={(domains.data ?? []).map((d) => ({ id: d.id, name: d.name, scheme: d.scheme }))}
                    serverLanIp={settings.data?.serverLanIp ?? ''}
                    onDeleted={() => {
                      if (!s.isNew) return
                      // the service is gone: its unstaged edits have nothing left to ask about
                      unstagedNow.current = new Set()
                      onClose()
                    }}
                  />
                </UnstagedEditsContext.Provider>
              </TabsContent>
            </div>
          </Tabs>
        )}
      </SheetContent>
    </Sheet>
  )
}

type Detail = RouterOutputs['services']['get']

function ServiceActions({
  service: s,
  onDeployment,
}: {
  service: Detail
  onDeployment: (id: string) => void
}) {
  const redeploy = useMutation(
    trpc.services.redeploy.mutationOptions({
      onSuccess: (r) => {
        toast.success('Redeploying')
        onDeployment(r.deploymentId)
      },
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const restart = useMutation(
    trpc.services.restart.mutationOptions({
      onSuccess: () => toast.success('Restarted'),
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const start = useMutation(
    trpc.services.start.mutationOptions({ onError: (e) => toast.error(errorMessage(e)) }),
  )
  const stop = useMutation(
    trpc.services.stop.mutationOptions({ onError: (e) => toast.error(errorMessage(e)) }),
  )
  const running = s.status !== 'stopped' && s.desiredState === 'running'
  const busy = s.status === 'deploying' || s.status === 'recovering'
  // the same rule for the button and the menu item
  const canRedeploy = !redeploy.isPending && !busy && s.pendingDelete === 0
  if (s.isNew) return null
  return (
    <div className="flex shrink-0 items-center gap-2">
      <Button
        size="sm"
        variant="outline"
        disabled={!canRedeploy}
        onClick={() => redeploy.mutate({ id: s.id })}
      >
        {redeploy.isPending ? <Spinner /> : <Rocket />}
        Redeploy
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="outline" aria-label="Service actions">
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem
            disabled={!s.activeDeployment || restart.isPending}
            onSelect={() => restart.mutate({ id: s.id })}
          >
            <RotateCcw />
            Restart container
          </DropdownMenuItem>
          {running ? (
            <DropdownMenuItem disabled={!s.activeDeployment} onSelect={() => stop.mutate({ id: s.id })}>
              <Square />
              Stop
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem disabled={!s.activeDeployment} onSelect={() => start.mutate({ id: s.id })}>
              <Play />
              Start
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={!canRedeploy} onSelect={() => redeploy.mutate({ id: s.id })}>
            <RefreshCw />
            {s.sourceType === 'github' ? 'Build and redeploy' : 'Pull and redeploy'}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function ServiceBanner({
  service: s,
  onReview,
  onDeployment,
}: {
  service: Detail
  onReview: () => void
  onDeployment: (id: string) => void
}) {
  const latest = s.latestDeployment
  const latestStatus = latest?.status as DeploymentStatus | undefined
  if (s.pendingDelete)
    return (
      <Alert variant="destructive" className="py-2">
        <TriangleAlert />
        <AlertTitle>Deletion staged</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center gap-2">
          The service is removed when you deploy the staged changes.
          <Button size="xs" variant="outline" onClick={onReview}>
            Review
          </Button>
        </AlertDescription>
      </Alert>
    )
  if (s.isNew)
    return (
      <Alert variant="info" className="py-2">
        <Rocket />
        <AlertTitle>Not deployed yet</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center gap-2">
          Set its variables and ports, then deploy the staged changes to start it.
          <Button size="xs" className="bg-staged hover:bg-staged/85" onClick={onReview}>
            Review &amp; deploy
          </Button>
        </AlertDescription>
      </Alert>
    )
  if (s.status === 'recovering')
    return (
      <Alert variant="info" className="py-2">
        <Spinner />
        <AlertTitle>Recovering after a Space station restart</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center gap-2">
          A deployment was cut short; Space station is putting the previous container back. Deploys and
          actions of this service wait until it is done.
          {latest && (
            <Button size="xs" variant="outline" onClick={() => onDeployment(latest.id)}>
              View logs
            </Button>
          )}
        </AlertDescription>
      </Alert>
    )
  if (latest && latestStatus === 'failed' && s.activeDeployment && latest.id !== s.activeDeployment.id)
    return (
      <Alert variant="destructive" className="py-2">
        <TriangleAlert />
        <AlertTitle>
          Deployment #{latest.seq} failed; #{s.activeDeployment.seq} is still running
        </AlertTitle>
        <AlertDescription className="flex flex-wrap items-center gap-2">
          Its settings stay current. Fix them and deploy again, or roll back.
          <Button size="xs" variant="outline" onClick={() => onDeployment(latest.id)}>
            View logs
          </Button>
        </AlertDescription>
      </Alert>
    )
  if (latest && latestStatus && IN_PROGRESS_DEPLOYMENT.has(latestStatus))
    return (
      <Alert variant="info" className="py-2">
        <Spinner />
        <AlertTitle>Deployment #{latest.seq} in progress</AlertTitle>
        <AlertDescription>
          <Button size="xs" variant="outline" onClick={() => onDeployment(latest.id)}>
            Follow the logs
          </Button>
        </AlertDescription>
      </Alert>
    )
  if (s.staged)
    return (
      <Alert className="border-staged/30 bg-staged/5 py-2">
        <Rocket className="text-staged" />
        <AlertTitle>Staged changes</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center gap-2">
          {s.changes.length} setting{s.changes.length === 1 ? '' : 's'} differ from what runs now.
          <Button size="xs" className="bg-staged hover:bg-staged/85" onClick={onReview}>
            Review &amp; deploy
          </Button>
        </AlertDescription>
      </Alert>
    )
  return null
}

/**
 * How the running container differs from its deployment (the reconciler's drift check), with the fix: a redeploy, or
 * a stop when the container of a stopped service was started outside the panel (a redeploy would start the service).
 * A redeploy always starts the service: for a stopped one the banner says so. Items a redeploy does not fix
 * (`fixable: false`, their message says what does) offer no redeploy.
 */
function DriftBanner({ service: s, onDeployment }: { service: Detail; onDeployment: (id: string) => void }) {
  const redeploy = useMutation(
    trpc.services.redeploy.mutationOptions({
      onSuccess: (r) => {
        toast.success('Redeploying')
        onDeployment(r.deploymentId)
      },
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const check = useMutation(
    trpc.services.checkDrift.mutationOptions({
      onSuccess: (r) => {
        if (!r.checked) toast.info('The service is busy; it is checked again once it is done')
        else if (!r.drift) toast.success('The container matches its deployment again')
      },
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const stop = useMutation(
    trpc.services.stop.mutationOptions({
      onSuccess: () => toast.success('Stopped'),
      onError: (e) => toast.error(errorMessage(e)),
    }),
  )
  const drift = s.drift
  // a deploy or recovery in flight replaces or restores the container anyway
  if (!drift || s.status === 'deploying' || s.status === 'recovering') return null
  const byHand = (d: (typeof drift.items)[number]) => d.field === 'state' && d.expected === 'stopped'
  const startedByHand = drift.items.some(byHand)
  /** Differences a redeploy fixes, apart from a container started by hand (a stop fixes that). */
  const redeployFixes = drift.items.some((d) => d.fixable !== false && !byHand(d))
  // a deploy always leaves the service running: a stopped one starts
  const stopped = s.desiredState === 'stopped'
  const again = s.sourceType === 'github' ? 'building the branch' : 'pulling the image'
  return (
    <Alert variant="warning" className="py-2">
      <GitCompareArrows />
      <AlertTitle>The running container differs from its deployment</AlertTitle>
      <AlertDescription className="gap-2">
        <ul className="max-h-28 list-disc space-y-0.5 overflow-y-auto pl-4 text-xs">
          {drift.items.map((d) => (
            <li key={`${d.field}:${d.message}`}>{d.message}</li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          {startedByHand ? (
            <>
              <span className="text-xs">
                The service is stopped, but its container was started outside Space station. Stopping it again
                fixes that.
                {redeployFixes && ' Its other differences need a redeploy, which starts the service.'}
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={stop.isPending}
                onClick={() => stop.mutate({ id: s.id })}
              >
                {stop.isPending ? <Spinner /> : <Square />}
                Stop to fix
              </Button>
            </>
          ) : redeployFixes ? (
            <>
              <span className="text-xs">
                It changed after it was deployed, by hand with docker, say.{' '}
                {stopped
                  ? `The service is stopped: a redeploy creates a new container from its settings (${again} again) and starts the service.`
                  : `A redeploy creates a new container from the service's settings (${again} again).`}
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={redeploy.isPending || s.pendingDelete > 0}
                onClick={() => redeploy.mutate({ id: s.id })}
              >
                {redeploy.isPending ? <Spinner /> : <Rocket />}
                {stopped ? 'Redeploy and start' : 'Redeploy to fix'}
              </Button>
            </>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            disabled={check.isPending}
            onClick={() => check.mutate({ id: s.id })}
          >
            {check.isPending ? <Spinner /> : <RefreshCw />}
            Check again
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  )
}
