import { type DeploymentStatus, IN_PROGRESS_DEPLOYMENT } from '@space-station/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { CatchBoundary, type ErrorComponentProps, Link, useBlocker } from '@tanstack/react-router'
import {
  ChartLine,
  ExternalLink,
  GitCompareArrows,
  HardDrive,
  History,
  type LucideIcon,
  Network,
  RefreshCw,
  Rocket,
  ScrollText,
  Settings2,
  Square,
  SquareTerminal,
  TriangleAlert,
  Variable,
  Wrench,
} from 'lucide-react'
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { toast } from 'sonner'
import { ChunkError } from '@/components/chunk-error'
import { BlockedButton, ConfirmDialog, CopyButton, InfoTip, Loading } from '@/components/common'
import { ServiceStatusBadge } from '@/components/status'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { DeploymentsTab, RuntimeLog } from '@/features/deployments'
import { ShownSource } from '@/features/reference-text'
import {
  heldControl,
  type OnDuplicated,
  useRunningControl,
  useServiceActions,
  useStartStop,
} from '@/features/service-actions'
import { ServiceControls } from '@/features/service-controls'
import { AdvancedTab, EnvironmentTab, GeneralTab, NetworkingTab, VolumesTab } from '@/features/service-tabs'
import { UnstagedEditsContext } from '@/features/unstaged-edits'
import { UpdateArrows } from '@/features/update-arrows'
import { useEveryMinute } from '@/hooks/use-every-minute'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { lazyPart, whenIdle } from '@/lib/code-chunks'
import { downFacts, downOutput, downTitle, type Part, previousRuns, shownDrift } from '@/lib/down'
import { dateTime } from '@/lib/format'
import { ServiceIcon } from '@/lib/icons'
import { RESOURCES_SECTION_ID } from '@/lib/resources'
import { CONTROL_RUNNING, redeployBlocked } from '@/lib/service-actions'
import {
  EDIT_TABS,
  SERVICE_TAB_LABELS,
  SERVICE_TABS,
  type ServiceTab,
  stagedTabs,
  warningTab,
} from '@/lib/service-tabs'
import { toastError } from '@/lib/toast-error'
import { errorMessage, type RouterOutputs, trpc, UNBATCHED } from '@/lib/trpc'

const TAB_ICONS: Record<ServiceTab, LucideIcon> = {
  general: Settings2,
  networking: Network,
  environment: Variable,
  volumes: HardDrive,
  deployments: History,
  metrics: ChartLine,
  logs: ScrollText,
  terminal: SquareTerminal,
  advanced: Wrench,
}

/** xterm.js and the tab around it come in a chunk of their own, on the tab's first visit. */
const ServiceTerminal = lazy(() => import('@/features/service-terminal'))

/** The charts library is heavy too, but the tab is an everyday one: its chunk is loaded ahead, once the browser is idle. */
const MetricsTab = lazyPart(() => import('@/features/metrics').then((m) => m.MetricsTab))
whenIdle(() => void MetricsTab.preload())

type Reporter = (section: string, dirty: boolean) => void

type At = { pathname: string; search: unknown }

/** A navigation away from the open service: to none (the sheet closes), to another one or to another page. */
function leavesService({ current, next }: { current: At; next: At }): boolean {
  const service = (at: At) => (at.search as { service?: unknown }).service
  return next.pathname !== current.pathname || service(next) !== service(current)
}

/** The focus ring of a panel that is a Tab stop: Radix makes it one, the generated styles hide its focus. */
const VIEW_PANEL = 'rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

/**
 * A service's side sheet: its name, status and addresses with the banners, then the tabs (lib/service-tabs.ts). The
 * tab lives in the URL (`?tab=`). The settings tabs keep edits that are not staged yet across tab switches, mark the
 * tabs that hold them, and ask before the sheet closes and throws them away.
 */
export function ServiceSheet({
  serviceId,
  tab,
  deploymentId,
  onClose,
  onTab,
  onDeployment,
  onReview,
  onDuplicated,
}: {
  serviceId: string
  tab: ServiceTab
  deploymentId?: string
  onClose: () => void
  onTab: (tab: ServiceTab) => void
  onDeployment: (id: string | undefined) => void
  onReview: () => void
  /** The General tab staged a copy of the service: its slug. */
  onDuplicated: OnDuplicated
}) {
  const svc = useQuery(trpc.services.get.queryOptions({ id: serviceId }))
  const s = svc.data
  // The settings tabs mount on their first visit and then stay mounted (only hidden), so edits in progress survive a
  // look at another tab. Not before: a GitHub source's editor asks GitHub for its repository and branches, the
  // Networking tab loads the domains, and so on
  const [visited, setVisited] = useState<ReadonlySet<ServiceTab>>(() => new Set([tab]))
  if (!visited.has(tab)) setVisited(new Set([...visited, tab]))
  const keep = (t: ServiceTab) => (EDIT_TABS.has(t) && visited.has(t)) || undefined
  // the titles of the settings sections with edits that are not staged yet, and the tab of each. The ref is current
  // at once; the state (a render later) arms the guard, names the sections and marks the tabs
  const [unstaged, setUnstaged] = useState<ReadonlyMap<string, ServiceTab>>(() => new Map())
  const unstagedNow = useRef(unstaged)
  const reportUnstaged = useCallback((t: ServiceTab, section: string, dirty: boolean) => {
    if (unstagedNow.current.has(section) === dirty) return
    const next = new Map(unstagedNow.current)
    if (dirty) next.set(section, t)
    else next.delete(section)
    unstagedNow.current = next
    setUnstaged(next)
  }, [])
  // one reporter per tab, the same for the sheet's whole life: a section reports again whenever its reporter changes
  const reporters = useMemo(
    () =>
      Object.fromEntries(
        SERVICE_TABS.map((t) => [t, (section: string, dirty: boolean) => reportUnstaged(t, section, dirty)]),
      ) as Record<ServiceTab, Reporter>,
    [reportUnstaged],
  )
  // the edits live in the sheet: closing it (Escape, the overlay, X), Back or another page would throw them away.
  // Switching tabs keeps them (the settings tabs stay mounted)
  const hasUnstaged = useCallback(() => unstagedNow.current.size > 0, [])
  const leaving = useBlocker({
    shouldBlockFn: useCallback((args) => hasUnstaged() && leavesService(args), [hasUnstaged]),
    disabled: unstaged.size === 0,
    enableBeforeUnload: hasUnstaged,
    withResolver: true,
  })
  // the edits it asks about can go while it asks (staged or discarded in another tab, which starts their section
  // again): nothing is left to throw away, so the sheet does what the user asked for
  const { proceed } = leaving
  const nothingLeft = unstaged.size === 0
  useEffect(() => {
    if (nothingLeft) proceed?.()
  }, [nothingLeft, proceed])
  // a deploy, a redeploy or a banner's View logs shows the deployment on its tab
  const showDeployment = (id: string) => {
    onTab('deployments')
    onDeployment(id)
  }
  const tabList = useRef<HTMLDivElement>(null)
  // on a narrow screen the tabs scroll sideways: keep the open one in view (a link to Advanced, arrow keys)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the list renders once the service has loaded
  useEffect(() => {
    const box = tabList.current
    const active = box?.querySelector<HTMLElement>('[role="tab"][data-state="active"]')
    if (!box || !active) return
    // offsets within the list (it is positioned), with room for its padding on either side
    const margin = 24
    const left = active.offsetLeft - margin
    const right = active.offsetLeft + active.offsetWidth + margin
    if (left < box.scrollLeft) box.scrollLeft = left
    else if (right > box.scrollLeft + box.clientWidth) box.scrollLeft = right - box.clientWidth
  }, [tab, !!s])
  // the tabs share one scroller. The settings tabs stay mounted, so each keeps its own place: coming back finds an
  // edit where it was left. The others render afresh and open at the top, as does a tab not visited yet
  const panels = useRef<HTMLDivElement>(null)
  const scrolled = useRef(new Map<ServiceTab, number>())
  // before the paint, so neither the previous tab's place nor a lost focus shows for a frame
  useLayoutEffect(() => {
    const box = panels.current
    if (!box) return
    // a switch the sheet makes itself (General's redeploy opens the Deployments tab) hides the button that was
    // pressed: the focus goes to the open tab, rather than out of the sheet where the next Tab key starts over.
    // Read before the scroll below lays the page out, which can make the browser drop the hidden focus. A focus
    // already lost (on the page, or on the sheet, where the dialog's focus trap puts it) goes there too
    const focused = document.activeElement
    const panel = [...box.children].find((p) => p.contains(focused))
    if (!focused || focused.contains(box) || panel?.getAttribute('data-state') === 'inactive')
      tabList.current?.querySelector<HTMLElement>('[role="tab"][data-state="active"]')?.focus()
    box.scrollTop = (EDIT_TABS.has(tab) && scrolled.current.get(tab)) || 0
  }, [tab])
  const unsavedTabs = new Set(unstaged.values())
  const staged = s ? stagedTabs(s) : new Set<ServiceTab>()
  const warningTabs = new Set((s?.warnings ?? []).map((w) => warningTab(w.path)))
  const down = s ? downTitle(s) : null
  // opened by a card (a navigation), not a trigger of its own: closing it sends the focus back to that card
  const returnFocus = useReturnFocus()
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        className="w-full gap-0 overflow-hidden p-0 sm:max-w-[min(66rem,calc(100vw-3rem))]"
        {...returnFocus}
        // Radix would focus the first focusable, the header's Copy private hostname button, whose tooltip then opens
        // on every opening and takes the first Escape. Start on the open tab instead; with the service still
        // loading there is none yet, and the effect above moves the focus there once it shows.
        // Escape typed into the Terminal tab is the shell's (vim, a line being edited): the sheet stays open
        onEscapeKeyDown={(e) => {
          if (e.target instanceof Element && e.target.closest('[data-terminal]')) e.preventDefault()
        }}
        onOpenAutoFocus={(e) => {
          returnFocus.onOpenAutoFocus()
          const active = tabList.current?.querySelector<HTMLElement>('[role="tab"][data-state="active"]')
          if (!active) return
          e.preventDefault()
          active.focus()
        }}
      >
        <ConfirmDialog
          open={leaving.status === 'blocked'}
          onOpenChange={(o) => !o && leaving.reset?.()}
          title="Discard unstaged changes?"
          description={
            <p>
              {[...unstaged]
                .map(([section, t]) =>
                  section === SERVICE_TAB_LABELS[t] ? section : `${section} (${SERVICE_TAB_LABELS[t]})`,
                )
                .join(', ')}{' '}
              {unstaged.size === 1 ? 'has' : 'have'} edits that are not staged yet. Leaving throws them away.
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
                <ServiceIcon icon={s.icon} seed={s.slug} color={s.iconColor} size="lg" />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <SheetTitle className="flex min-w-0 items-center gap-2 text-lg">
                      <span className="truncate">{s.name}</span>
                      <ServiceStatusBadge status={s.status} className="font-normal" />
                    </SheetTitle>
                    {/* beside the heading, not in it: their texts would join its name, and the sheet's */}
                    <UpdateArrows update={s.update} />
                  </div>
                  <SheetDescription asChild>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                      <ShownSource
                        source={s.source}
                        template={s.sourceTemplate}
                        className="truncate font-mono"
                      />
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
                <ServiceControls service={s} onDeployment={showDeployment} />
              </div>
              <ServiceBanner service={s} onReview={onReview} onDeployment={showDeployment} />
              <DriftBanner service={s} onDeployment={showDeployment} />
              {/* edge to edge, and scrolled sideways when the tabs don't fit; the padding below keeps the active
                  tab's underline, which overlaps the header's border, inside the scroller */}
              <div
                ref={tabList}
                className="relative -mx-6 -mb-[2px] overflow-x-auto overflow-y-hidden px-6 pb-px [scrollbar-width:thin]"
              >
                <TabsList variant="line" className="flex h-10 w-max">
                  {SERVICE_TABS.map((t) => {
                    const Icon = TAB_ICONS[t]
                    const marks = {
                      warning: warningTabs.has(t),
                      staged: staged.has(t),
                      unsaved: unsavedTabs.has(t),
                    }
                    return (
                      <TabsTrigger
                        key={t}
                        value={t}
                        aria-label={tabName(SERVICE_TAB_LABELS[t], marks)}
                        className="flex-none"
                        // nothing has run yet: no metrics, logs or container to show
                        disabled={(t === 'metrics' || t === 'logs' || t === 'terminal') && s.isNew}
                      >
                        <Icon />
                        {SERVICE_TAB_LABELS[t]}
                        <TabMarks {...marks} />
                      </TabsTrigger>
                    )
                  })}
                </TabsList>
              </div>
            </SheetHeader>
            {/* The settings tabs open on a field, so their panels are no Tab stop of their own (Radix makes every panel
                one, with no visible focus). The others keep the stop, with a ring, to scroll a log or reach a chart. */}
            {/* positioned, so that what is absolute in a tab (the sr-only texts) scrolls with it: the sheet itself would get
                taller for it, and a link to a section would scroll the header out of sight, for good */}
            <div
              ref={panels}
              className="relative min-h-0 flex-1 overflow-y-auto px-6 py-5"
              onScroll={(e) => scrolled.current.set(tab, e.currentTarget.scrollTop)}
            >
              <TabsContent
                value="general"
                forceMount={keep('general')}
                tabIndex={-1}
                className="data-[state=inactive]:hidden"
              >
                {/* mounted with its panel, or the tab would come back without the lines, and lose its place to them */}
                {down && (
                  <DownBanner
                    service={s}
                    title={down}
                    open={tab === 'general'}
                    onOpenLog={() => onTab('logs')}
                  />
                )}
                <UnstagedEditsContext.Provider value={reporters.general}>
                  <GeneralTab
                    service={s}
                    onDeployment={showDeployment}
                    unstagedEdits={unstaged.size > 0}
                    onDuplicated={onDuplicated}
                    onDeleted={() => {
                      if (!s.isNew) return
                      // the service is gone: its unstaged edits have nothing left to ask about
                      unstagedNow.current = new Map()
                      onClose()
                    }}
                  />
                </UnstagedEditsContext.Provider>
              </TabsContent>
              <TabsContent
                value="networking"
                forceMount={keep('networking')}
                tabIndex={-1}
                className="data-[state=inactive]:hidden"
              >
                <UnstagedEditsContext.Provider value={reporters.networking}>
                  <NetworkingTab service={s} />
                </UnstagedEditsContext.Provider>
              </TabsContent>
              <TabsContent
                value="environment"
                forceMount={keep('environment')}
                tabIndex={-1}
                className="data-[state=inactive]:hidden"
              >
                <UnstagedEditsContext.Provider value={reporters.environment}>
                  <EnvironmentTab service={s} />
                </UnstagedEditsContext.Provider>
              </TabsContent>
              <TabsContent
                value="volumes"
                forceMount={keep('volumes')}
                tabIndex={-1}
                className="data-[state=inactive]:hidden"
              >
                <UnstagedEditsContext.Provider value={reporters.volumes}>
                  <VolumesTab service={s} />
                </UnstagedEditsContext.Provider>
              </TabsContent>
              <TabsContent value="deployments" className={VIEW_PANEL}>
                <DeploymentsTab
                  serviceId={s.id}
                  deploymentId={deploymentId}
                  // a staged deletion is a staged change too: settle it before deploying something else
                  hasDraft={s.staged || s.pendingDelete > 0}
                  github={s.spec?.source.type === 'github' ? s.spec.source : null}
                  onOpen={onDeployment}
                />
              </TabsContent>
              <TabsContent value="metrics" className={VIEW_PANEL}>
                {tab === 'metrics' && !s.isNew && (
                  <ChunkTab>
                    <MetricsTab serviceId={s.id} />
                  </ChunkTab>
                )}
              </TabsContent>
              <TabsContent value="logs" className={VIEW_PANEL}>
                {tab === 'logs' && !s.isNew && (
                  <RuntimeLog
                    // a stream ends with its deployment: another one to show (loggedDeployment on the server) opens
                    // a new one. A redeploy of a running service is not that yet: its old container still logs
                    key={s.loggedDeployment?.id ?? 'none'}
                    serviceId={s.id}
                    // named as the deployment's own download: <service>-<seq>-<log>.log
                    fileName={`${s.slug}-${s.loggedDeployment?.seq ?? 'none'}-container.log`}
                    className="h-[calc(100vh-15rem)]"
                  />
                )}
              </TabsContent>
              {/* mounted from the first visit until the sheet closes, hidden meanwhile: the shell stays open */}
              <TabsContent
                value="terminal"
                forceMount={(visited.has('terminal') && !s.isNew) || undefined}
                tabIndex={-1}
                className="data-[state=inactive]:hidden"
              >
                {visited.has('terminal') && !s.isNew && (
                  <ChunkTab>
                    <ServiceTerminal serviceId={s.id} />
                  </ChunkTab>
                )}
              </TabsContent>
              <TabsContent
                value="advanced"
                forceMount={keep('advanced')}
                tabIndex={-1}
                className="data-[state=inactive]:hidden"
              >
                <UnstagedEditsContext.Provider value={reporters.advanced}>
                  <AdvancedTab service={s} />
                </UnstagedEditsContext.Provider>
              </TabsContent>
            </div>
          </Tabs>
        )}
      </SheetContent>
    </Sheet>
  )
}

/**
 * A tab whose code is a chunk of its own, loading or failed. Its file can be missing: the server was upgraded since
 * the page was opened, or gives no answer. Then only the tab says so; without a boundary here the whole page would be
 * replaced, and the edits in the sheet lost.
 */
function ChunkTab({ children }: { children: ReactNode }) {
  return (
    <CatchBoundary getResetKey={() => 'tab'} errorComponent={ChunkTabError}>
      <Suspense fallback={<Loading />}>{children}</Suspense>
    </CatchBoundary>
  )
}

const ChunkTabError = ({ error }: ErrorComponentProps) => <ChunkError what="This tab" error={error} />

type Detail = RouterOutputs['services']['get']

type Marks = { warning: boolean; staged: boolean; unsaved: boolean }

/** A tab's name with what its marks say, for screen readers: "Advanced, staged changes, unsaved changes". */
function tabName(label: string, m: Marks): string {
  return [label, m.warning && 'risky settings', m.staged && 'staged changes', m.unsaved && 'unsaved changes']
    .filter(Boolean)
    .join(', ')
}

/**
 * What a tab holds beyond what it shows at a glance: risky settings, staged changes, edits not staged yet. Each has a
 * shape of its own (a warning sign, a ring, a dot) and a tooltip, and the tab's name says them (tabName), so colour
 * alone carries nothing.
 */
function TabMarks({ warning, staged, unsaved }: Marks) {
  return (
    <>
      {warning && (
        <span aria-hidden title="Risky settings">
          <TriangleAlert className="size-3.5 text-warning" />
        </span>
      )}
      {staged && (
        <span aria-hidden title="Staged changes" className="size-2 rounded-full border-2 border-staged" />
      )}
      {unsaved && <span aria-hidden title="Unsaved changes" className="size-2 rounded-full bg-primary" />}
    </>
  )
}

/**
 * A banner's title with the sentence that explains it behind an info button beside it (beside, not in it, so the
 * title stays the text tests and screen readers find), and kept as an sr-only line of the banner, so a screen reader
 * still hears it when the banner shows. The state is the title; the explanation helps only sometimes.
 */
function BannerTitle({ children, about, info }: { children: ReactNode; about: string; info: string | null }) {
  return (
    <div className="col-start-2 flex items-center gap-1">
      <AlertTitle>{children}</AlertTitle>
      {info && <InfoTip label={`About ${about}`} text={info} />}
      {info && <span className="sr-only">{info}</span>}
    </div>
  )
}

/**
 * What the service is waiting for, at the top of the sheet: a staged deletion, a first deploy, a recovery, a failed
 * deployment, one in progress, or staged changes. A title and its button; why is behind the title's info button. Why
 * its container is down is not here but on the General tab (DownBanner).
 */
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
  const failed = (title: string, info: string) =>
    latest && (
      <Alert variant="destructive" className="py-2">
        <TriangleAlert />
        <BannerTitle about="the failed deployment" info={info}>
          {title}
        </BannerTitle>
        <AlertDescription className="flex flex-wrap items-center gap-2">
          <Button size="xs" variant="outline" onClick={() => onDeployment(latest.id)}>
            View logs
          </Button>
        </AlertDescription>
      </Alert>
    )
  if (s.pendingDelete)
    return (
      <Alert variant="destructive" className="py-2">
        <TriangleAlert />
        <BannerTitle
          about="Deletion staged"
          info="The service is removed when you deploy the staged changes."
        >
          Deletion staged
        </BannerTitle>
        <AlertDescription className="flex flex-wrap items-center gap-2">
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
        <BannerTitle
          about="Not deployed yet"
          info="Set its variables and ports, then deploy the staged changes to start it."
        >
          Not deployed yet
        </BannerTitle>
        <AlertDescription className="flex flex-wrap items-center gap-2">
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
        <BannerTitle
          about="Recovering"
          info="A deployment was cut short; Space station is putting the previous container back. Deploys and actions of this service wait until it is done."
        >
          Recovering after a Space station restart
        </BannerTitle>
        <AlertDescription className="flex flex-wrap items-center gap-2">
          {latest && (
            <Button size="xs" variant="outline" onClick={() => onDeployment(latest.id)}>
              View logs
            </Button>
          )}
        </AlertDescription>
      </Alert>
    )
  if (latest && latestStatus === 'failed' && s.activeDeployment && latest.id !== s.activeDeployment.id)
    return failed(
      `Deployment #${latest.seq} failed${
        previousRuns(s.status) ? `; #${s.activeDeployment.seq} is still running` : ''
      }`,
      'Its settings stay current. Fix them and deploy again, or roll back.',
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
  // a first deploy: after the staged changes, as a fix that is staged is what to deploy
  if (latest && latestStatus === 'failed')
    return failed(`Deployment #${latest.seq} failed`, 'Its settings stay current. Fix them and deploy again.')
  return null
}

/** How often an unhealthy service's last check is read again. */
const CHECK_REFETCH_MS = 10_000

/**
 * Why a service that should run does not, or keeps failing. On the General tab, which its card and a notification's
 * link open, and not in the header, which does not scroll: a phone has no room for log lines there. The title is in
 * the service itself, so it shows at once; Docker is asked for the rest. The words are lib/down.ts's. A group and not
 * an alert, which a screen reader would read aloud at every restart of a loop.
 */
function DownBanner({
  service: s,
  title,
  open,
  onOpenLog,
}: {
  service: Detail
  title: string
  /**
   * The General tab is open. While another one is, Docker is asked once, by a new banner, so that General comes back to
   * its place with the lines there; they stay until General has asked again.
   */
  open: boolean
  onOpenLog: () => void
}) {
  const id = useId()
  useEveryMinute()
  const { data: why } = useQuery({
    // a request of its own: the service's status would wait for Docker's log
    ...trpc.services.whyDown.queryOptions({ id: s.id }, UNBATCHED),
    // forgotten with the banner, or the next crash would open with the lines of this one
    gcTime: 0,
    // so that General asks again whenever it opens: a first request still under way at the next crash is not made
    // anew, and its answer, which can be about the crash before, would count as fresh
    staleTime: 0,
    enabled: (q) => open || q.state.data === undefined,
    // a change of the service refetches it (lib/live.ts), but one more failed health check is no change of it
    refetchInterval: s.status === 'unhealthy' && CHECK_REFETCH_MS,
  })
  const facts = downFacts(s, why)
  const output = downOutput(s, why)
  return (
    <Alert
      role="group"
      aria-labelledby={id}
      variant={s.status === 'unhealthy' ? 'warning' : 'destructive'}
      className="mb-5"
    >
      <TriangleAlert />
      <AlertTitle id={id}>{title}</AlertTitle>
      {(facts.length > 0 || output) && (
        <AlertDescription className="gap-2">
          {facts.length > 0 && (
            <p>
              {facts.map((part, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one text, in their order
                <FactPart key={i} part={part} service={s} />
              ))}
            </p>
          )}
          {output && (
            <pre className="wrap-anywhere w-full first:mt-1.5 whitespace-pre-wrap rounded-md border bg-log px-3 py-2 font-mono text-[12px] text-foreground leading-[1.55]">
              {output.text}
            </pre>
          )}
          {output?.log && (
            <Button size="xs" variant="outline" onClick={onOpenLog}>
              Open the log
            </Button>
          )}
        </AlertDescription>
      )}
    </Alert>
  )
}

/** A part of the banner's sentences: a time with its moment on hover, a code, or the memory limit, a link to it. */
function FactPart({ part: p, service: s }: { part: Part; service: Detail }) {
  if (typeof p === 'string') return p
  if (p.kind === 'code') return <code className="font-mono">{p.text}</code>
  if (p.kind === 'time')
    return (
      <time dateTime={new Date(p.at).toISOString()} title={dateTime(p.at)}>
        {p.text}
      </time>
    )
  return (
    <Link
      to="/projects/$projectSlug"
      params={{ projectSlug: s.projectSlug }}
      search={{ service: s.slug, tab: 'advanced' }}
      hash={RESOURCES_SECTION_ID}
      resetScroll={false}
      className="underline underline-offset-2 hover:text-foreground"
    >
      {p.text}
    </Link>
  )
}

/**
 * How the running container differs from its deployment (the reconciler's drift check), with the fix: a redeploy, or
 * a stop when the container of a stopped service was started outside the panel (a redeploy would start the service).
 * What the service's status says already is left out (shownDrift). A redeploy always starts the service: for a stopped
 * one its button says so. Items a redeploy does not fix (`fixable: false`, their message says what does) offer no
 * redeploy. The stop and the redeploy are the service's controls (useServiceActions), as in the sheet's header and the
 * card's menu: while one of them runs, wherever it was started (useRunningControl), the fixes wait and say what runs.
 */
function DriftBanner({ service: s, onDeployment }: { service: Detail; onDeployment: (id: string) => void }) {
  const { redeploy, start, stop } = useServiceActions(s.id, { onDeployment })
  const startStop = useStartStop(s, { start, stop })
  const running = useRunningControl(s.id)
  const held = running !== null
  const id = useId()
  const check = useMutation(
    trpc.services.checkDrift.mutationOptions({
      onSuccess: (r) => {
        if (!r.checked) toast.info('The service is busy; it is checked again once it is done')
        else if (!r.drift) toast.success('The container matches its deployment again')
      },
      onError: (e) => toastError(e),
    }),
  )
  const items = shownDrift(s)
  // a deploy or recovery in flight replaces or restores the container anyway
  if (items.length === 0 || s.status === 'deploying' || s.status === 'recovering') return null
  const byHand = (d: (typeof items)[number]) => d.field === 'state' && d.expected === 'stopped'
  const startedByHand = items.some(byHand)
  /** Differences a redeploy fixes, apart from a container started by hand (a stop fixes that). */
  const redeployFixes = items.some((d) => d.fixable !== false && !byHand(d))
  // a deploy always leaves the service running: a stopped one starts
  const stopped = s.desiredState === 'stopped'
  const again = s.sourceType === 'github' ? 'building the branch' : 'pulling the image'
  // how it came to differ and what the fix does: behind the title's info button, as the fix buttons name the fix
  const info = startedByHand
    ? `The service is stopped, but its container was started outside Space station. Stopping it again fixes that.${
        redeployFixes ? ' Its other differences need a redeploy, which starts the service.' : ''
      }`
    : redeployFixes
      ? `It changed after it was deployed, by hand with docker, say. ${
          stopped
            ? `The service is stopped: a redeploy creates a new container from its settings (${again} again) and starts the service.`
            : `A redeploy creates a new container from the service's settings (${again} again).`
        }`
      : null
  return (
    <Alert variant="warning" className="py-2">
      <GitCompareArrows />
      <BannerTitle about="this difference" info={info}>
        The running container differs from its deployment
      </BannerTitle>
      <AlertDescription className="gap-2">
        <ul className="max-h-28 list-disc space-y-0.5 overflow-y-auto pl-4 text-xs">
          {items.map((d) => (
            <li key={`${d.field}:${d.message}`}>{d.message}</li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          {startedByHand ? (
            <Button
              size="xs"
              variant="outline"
              {...heldControl(held, () => startStop.run('stop'))}
              aria-describedby={held ? `${id}-running` : undefined}
            >
              {running === 'stop' ? <Spinner /> : <Square />}
              Stop to fix
            </Button>
          ) : redeployFixes ? (
            // blocked with its reason (a staged deletion, as the card menu gives it), not natively disabled
            <BlockedButton
              size="xs"
              variant="outline"
              blocked={redeployBlocked(s)}
              {...heldControl(held, () => redeploy.mutate({ id: s.id }))}
              aria-describedby={held ? `${id}-running` : undefined}
            >
              {running === 'redeploy' ? <Spinner /> : <Rocket />}
              {stopped ? 'Redeploy and start' : 'Redeploy to fix'}
            </BlockedButton>
          ) : null}
          {running && (startedByHand || redeployFixes) && (
            <span id={`${id}-running`} className="text-xs">
              {CONTROL_RUNNING[running]}
            </span>
          )}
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
        {startStop.dialog}
      </AlertDescription>
    </Alert>
  )
}
