/**
 * The updates of a service, the last part of its Source section on the General tab: what the last update check found
 * for the deployed source (engine/updates.ts on the server), the Update button, the "Update automatically" switch and
 * Check now. What a check looks at and what Update does are behind the info button; the state line, an error and the
 * newer versions beyond the tag show while they hold. Update is a control like the redeploy (useServiceActions): it
 * waits for one running, and the others wait for it.
 */
import { normalizeImageRef, splitImageRef } from '@space-station/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { CircleArrowUp, RefreshCw } from 'lucide-react'
import { useId } from 'react'
import { BlockedButton, InfoTip } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { useRunningControl, useServiceActions } from '@/features/service-actions'
import type { ServiceDetail } from '@/features/service-settings'
import { UpdateArrow } from '@/features/update-arrows'
import { timeAgo } from '@/lib/format'
import { CONTROL_RUNNING, serviceActionState } from '@/lib/service-actions'
import { toastError } from '@/lib/toast-error'
import { trpc } from '@/lib/trpc'
import { autoWhen, CHECK_INTERVALS, newerText, updateState } from '@/lib/updates'

/** Why Update cannot run now, as the card menu says it for the redeploy; null when it can. */
function blockedReason(s: ServiceDetail, running: ReturnType<typeof useRunningControl>): string | null {
  if (running) return CONTROL_RUNNING[running]
  if (s.pendingDelete > 0) return 'Deletion staged: keep the service first'
  if (s.status === 'recovering') return 'Recovering after a Space station restart'
  if (!serviceActionState(s).canRedeploy) return 'A deployment is under way'
  return null
}

/** Whether the service has updates to show: it was deployed, with settings the server reports updates for. */
export function hasUpdates(s: ServiceDetail): boolean {
  return !s.isNew && !!s.update && !!s.spec
}

export function ServiceUpdates({
  service: s,
  onDeployment,
}: {
  service: ServiceDetail
  onDeployment: (id: string) => void
}) {
  const id = useId()
  const u = s.update
  const settings = useQuery(trpc.updates.settings.queryOptions())
  const { update } = useServiceActions(s.id, { onDeployment })
  const running = useRunningControl(s.id)
  const check = useMutation(trpc.updates.check.mutationOptions({ onError: (e) => toastError(e) }))
  const setAuto = useMutation(trpc.updates.setAuto.mutationOptions({ onError: (e) => toastError(e) }))
  const source = s.spec?.source
  if (!hasUpdates(s) || !u || !source) return null

  // an image name with references by the one it resolves to, which is what the registry is asked about
  const tag =
    source.type === 'image'
      ? (splitImageRef(u.ref ?? normalizeImageRef(source.image)).tag ?? 'latest')
      : source.branch
  const state = updateState(u, tag)
  const newer = newerText(u)
  const hours = settings.data?.checkHours
  const every =
    hours === undefined
      ? ''
      : hours === 0
        ? ' when you press Check now'
        : ` ${CHECK_INTERVALS.find((i) => i.hours === hours)?.label.toLowerCase() ?? `every ${hours} hours`}`
  const info =
    source.type === 'image'
      ? `Space station asks the registry${every} whether the tag \`${tag}\` names a newer image, without pulling it. Update pulls it and redeploys, with the health check and rollback of any deploy. A version beyond the tag takes a change of the tag. Private images are not checked.`
      : `Space station looks${every} for a newer commit on the branch \`${tag}\`. Update builds it and deploys it, with the health check and rollback of any deploy.`
  const blocked = blockedReason(s, running)
  const detail = [state.state, state.running, u.checkedAt ? `checked ${timeAgo(u.checkedAt)}` : null].filter(
    Boolean,
  )
  // an update within the tag and the versions beyond it, each beside its arrow
  const labels = [
    state.update && { tone: 'available' as const, text: state.update },
    newer && { tone: 'newer' as const, text: newer },
  ].filter((l) => !!l)

  return (
    <section className="space-y-3 text-sm" aria-labelledby={`${id}-title`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1">
            <h4 id={`${id}-title`} className="font-medium">
              Updates
            </h4>
            {!u.pinned && <InfoTip label="About Updates" text={info} />}
          </div>
          {detail.length > 0 && <p className="text-muted-foreground">{detail.join(' · ')}</p>}
        </div>
        {!u.pinned && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={check.isPending}
              onClick={() => check.mutate({ id: s.id })}
            >
              {check.isPending ? <Spinner /> : <RefreshCw />}
              Check now
            </Button>
            {u.available && (
              <BlockedButton size="sm" blocked={blocked} onClick={() => update.mutate({ id: s.id })}>
                {running === 'update' ? <Spinner /> : <CircleArrowUp />}
                Update
              </BlockedButton>
            )}
          </div>
        )}
      </div>
      {labels.length > 0 && (
        <ul className="flex flex-col items-start gap-2">
          {labels.map((l) => (
            <li
              key={l.tone}
              className="inline-flex items-center gap-2 rounded-md border bg-background/40 px-2.5 py-1.5"
            >
              <UpdateArrow tone={l.tone} />
              <span>{l.text}</span>
            </li>
          ))}
        </ul>
      )}
      {!u.pinned && u.error && <p className="text-warning text-xs">Could not check: {u.error}</p>}
      {!u.pinned && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <div className="flex items-center gap-2">
            <Switch
              id={`${id}-auto`}
              checked={u.auto}
              disabled={setAuto.isPending}
              aria-describedby={`${id}-auto-when`}
              onCheckedChange={(enabled) => setAuto.mutate({ id: s.id, enabled })}
            />
            <Label htmlFor={`${id}-auto`}>Update automatically</Label>
          </div>
          {settings.data && (
            <span id={`${id}-auto-when`} className="text-muted-foreground text-xs">
              {settings.data.scheduled
                ? autoWhen(settings.data.autoHour, settings.data.timeZone)
                : 'This start runs no automatic updates'}
            </span>
          )}
        </div>
      )}
    </section>
  )
}
