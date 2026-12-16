import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ChevronRight, Download, RefreshCw, RotateCw, Server, TriangleAlert } from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog, InfoTip } from '@/components/common'
import { Dot } from '@/components/status'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Spinner } from '@/components/ui/spinner'
import { timeAgo } from '@/lib/format'
import { toastError } from '@/lib/toast-error'
import { errorMessage, type RouterOutputs, trpc, trpcClient, UNBATCHED } from '@/lib/trpc'
import { cn, downloadText } from '@/lib/utils'
import { LogViewer } from './log-viewer'

type CaddyStatus = RouterOutputs['domains']['caddy']

const STATE: Record<
  CaddyStatus['state'],
  { label: string; tone: 'success' | 'warning' | 'danger' | 'muted' | 'info'; pulse?: boolean }
> = {
  off: { label: 'Not running (no domains yet)', tone: 'muted' },
  preparing: { label: 'Preparing', tone: 'info', pulse: true },
  starting: { label: 'Starting', tone: 'info', pulse: true },
  running: { label: 'Running', tone: 'success' },
  stopped: { label: 'Stopped (no domains)', tone: 'muted' },
  error: { label: 'Needs attention', tone: 'danger' },
}

async function downloadRootCertificate(): Promise<void> {
  const { pem } = await trpcClient.domains.rootCertificate.query()
  if (!pem) {
    toast.error('The local certificate authority has no root yet', {
      description: 'Caddy creates it with the first local certificate. Try again in a minute.',
    })
    return
  }
  downloadText('space-station-local-root-ca.crt', pem, 'application/x-pem-file')
}

/** What a Retry / Re-apply did: apply() may only have started an image pull or build. */
function retryToast(s: CaddyStatus): void {
  if (s.state === 'error') toast.error(s.error ?? 'Failed')
  else if (s.state === 'running') toast.success('Proxy config applied')
  else if (s.state === 'preparing' || s.state === 'starting')
    // the config is applied once it is done; the card shows the progress
    toast.info(s.activity ?? STATE[s.state].label)
  else toast.info(STATE[s.state].label)
}

/** Caddy's own log (not the image pull or build output): read when opened, and again on Refresh. */
function CaddyLog() {
  const q = useQuery({
    ...trpc.domains.caddyLog.queryOptions({ tail: 1000 }, UNBATCHED),
    staleTime: 0,
    refetchOnWindowFocus: false,
  })
  const lines = useMemo(() => q.data?.lines ?? [], [q.data])
  return (
    <LogViewer
      lines={lines}
      className="h-80 rounded-none border-0"
      fileName="caddy.log"
      emptyText={
        q.isPending
          ? 'Loading…'
          : q.error
            ? errorMessage(q.error)
            : (q.data?.note ?? 'Caddy has logged nothing')
      }
      status={q.data?.lines.length ? `last ${q.data.lines.length} lines` : undefined}
      toolbar={
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          disabled={q.isFetching}
          onClick={() => void q.refetch()}
        >
          {q.isFetching ? <Spinner /> : <RefreshCw />}
          Refresh
        </Button>
      }
    />
  )
}

/** The managed Caddy at a glance: state, where it listens, and what went wrong. */
export function ProxyStatusCard({ hasInternalCa }: { hasInternalCa: boolean }) {
  const [showLog, setShowLog] = useState(false)
  const [showCaddyLog, setShowCaddyLog] = useState(false)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const qc = useQueryClient()
  const q = useQuery({
    ...trpc.domains.caddy.queryOptions(),
    refetchInterval: (query) => {
      const s = query.state.data?.state
      return s === 'preparing' || s === 'starting' ? 2000 : false
    },
  })
  const retry = useMutation(
    trpc.domains.retryCaddy.mutationOptions({
      onSuccess: (s) => {
        qc.setQueryData(trpc.domains.caddy.queryKey(), s)
        retryToast(s)
      },
      onError: (e) => toastError(e),
    }),
  )
  const restart = useMutation(
    trpc.domains.restartCaddy.mutationOptions({
      onSuccess: (s) => {
        setConfirmRestart(false)
        // 'starting' until it is back: the card polls, since the live connection may drop with the proxy
        qc.setQueryData(trpc.domains.caddy.queryKey(), s)
        toast.info('Restarting the proxy')
      },
      onError: (e) => toastError(e),
    }),
  )
  const s = q.data
  if (!s) return null
  const meta = STATE[s.state]
  const busy = s.state === 'preparing' || s.state === 'starting'
  return (
    <Card className="gap-0 py-0">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <span className="flex size-8 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Server className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 font-medium">
            Proxy
            <span className="inline-flex items-center gap-1.5 font-normal text-muted-foreground text-xs">
              <Dot tone={meta.tone} pulse={meta.pulse} />
              {meta.label}
              {s.activity && ` · ${s.activity}`}
            </span>
          </div>
          {/* where it listens; its container and when its config was applied are behind the info button */}
          <div className="flex flex-wrap items-center gap-x-1 text-muted-foreground text-xs">
            {s.hostIp ? (
              <span className="font-mono">{s.hostIp}</span>
            ) : (
              // published past ufw; the status warnings explain it once Caddy runs
              <span className="text-warning">
                <TriangleAlert className="mr-1 inline size-3 align-[-2px]" />
                all interfaces (
                <Link to="/settings" className="underline underline-offset-2 hover:text-foreground">
                  set the server LAN IP
                </Link>
                )
              </span>
            )}
            <span>
              · ports {s.httpPort} and {s.httpsPort}
              {s.state === 'running' && ` · ${s.routes} hostname${s.routes === 1 ? '' : 's'}`}
            </span>
            <InfoTip
              label="About the proxy's container"
              text={`Caddy, in the container \`${s.containerName}\`.${s.appliedAt ? ` Config applied ${timeAgo(s.appliedAt)}.` : ''}`}
            />
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {hasInternalCa && s.state === 'running' && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => downloadRootCertificate().catch((e) => toastError(e))}
            >
              <Download />
              Root certificate
            </Button>
          )}
          {s.state === 'running' && (
            <Button
              size="sm"
              variant="ghost"
              disabled={restart.isPending}
              onClick={() => setConfirmRestart(true)}
            >
              {restart.isPending ? <Spinner /> : <RotateCw />}
              Restart
            </Button>
          )}
          {(s.state === 'error' || s.state === 'running') && (
            <Button size="sm" variant="outline" disabled={retry.isPending} onClick={() => retry.mutate()}>
              {retry.isPending ? <Spinner /> : <RefreshCw />}
              {s.state === 'error' ? 'Retry' : 'Re-apply'}
            </Button>
          )}
          {busy && <Spinner className="text-muted-foreground" />}
        </div>
      </div>
      {s.error && (
        <div className="whitespace-pre-line break-words border-t px-4 py-2.5 text-destructive text-xs">
          {s.error}
        </div>
      )}
      {s.warnings.length > 0 && (
        <ul className="space-y-0.5 border-t px-4 py-2.5 text-warning text-xs">
          {s.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {s.log.length > 0 && (
        <Collapsible open={showLog || busy} onOpenChange={setShowLog} className="border-t">
          <CollapsibleTrigger className="flex w-full items-center gap-1.5 px-4 py-2 text-muted-foreground text-xs hover:text-foreground">
            <ChevronRight className={cn('size-3.5 transition-transform', (showLog || busy) && 'rotate-90')} />
            Image {s.logKind === 'build' ? 'build' : 'pull'} output
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="max-h-64 overflow-auto bg-muted/40 px-4 py-2 font-mono text-[11px] leading-relaxed">
              {s.log.slice(-120).join('\n')}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      )}
      {s.state !== 'off' && (
        <Collapsible open={showCaddyLog} onOpenChange={setShowCaddyLog} className="border-t">
          <CollapsibleTrigger className="flex w-full items-center gap-1.5 px-4 py-2 text-muted-foreground text-xs hover:text-foreground">
            <ChevronRight className={cn('size-3.5 transition-transform', showCaddyLog && 'rotate-90')} />
            Caddy log
          </CollapsibleTrigger>
          <CollapsibleContent>{showCaddyLog && <CaddyLog />}</CollapsibleContent>
        </Collapsible>
      )}
      <ConfirmDialog
        open={confirmRestart}
        onOpenChange={setConfirmRestart}
        title="Restart the proxy?"
        description={
          <p>
            Every hostname it serves, Space station's own address included, is unreachable for a few seconds.
          </p>
        }
        confirmLabel="Restart"
        pending={restart.isPending}
        onConfirm={() => restart.mutate()}
      />
    </Card>
  )
}
