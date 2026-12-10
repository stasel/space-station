/**
 * A service's actions, shared by the service sheet (the controls and the Danger zone of its General tab, the drift
 * banner's fixes) and the service cards' context menus (features/service-card-menu.tsx): the mutations with their
 * toasts, and the dialogs that ask first. serviceActionState and serviceMenu (lib/service-actions.ts) say which of
 * them apply.
 */
import { useMutation, useMutationState, useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/common'
import { Checkbox } from '@/components/ui/checkbox'
import type { ServiceControl } from '@/lib/service-actions'
import { toastError } from '@/lib/toast-error'
import { trpc } from '@/lib/trpc'

/**
 * The mutation key of a service's control: one per service and control, whichever surface sends it (a card's menu,
 * the sheet's General tab, its drift banner), so each sees one another started (useRunningControl). Without the
 * control: all of the service's. The tRPC call does not go by the key: it keeps its own procedure.
 */
const controlKey = (serviceId: string, control?: ServiceControl): readonly string[] =>
  control ? ['service-control', serviceId, control] : ['service-control', serviceId]

/**
 * The control running on a service now (stop, start, restart, redeploy), or null, wherever it was started: a card and
 * its menu, the sheet's controls and its drift banner each have their own mutations (useServiceActions), and each
 * shows this one and holds its controls while it runs (`heldControl`), so a second one is not sent from another (two
 * restarts, two toasts).
 */
export function useRunningControl(serviceId: string): ServiceControl | null {
  const running = useMutationState({
    filters: { mutationKey: controlKey(serviceId), status: 'pending' },
    select: (m) => m.options.mutationKey?.[2] as ServiceControl,
  })
  return running[0] ?? null
}

/**
 * A sheet's control button while a control runs on its service (useRunningControl): `aria-disabled` and no click, not
 * `disabled`, which makes the browser drop the focus of the button just pressed (a keyboard user's next Tab would
 * start over at the top of the sheet). The button names what runs in its description (CONTROL_RUNNING, written beside
 * it), as the card's menu does.
 */
export function heldControl(held: boolean, onClick: () => void) {
  return {
    'aria-disabled': held || undefined,
    className: held ? 'opacity-50' : undefined,
    onClick: () => !held && onClick(),
  }
}

export function useServiceActions(
  serviceId: string,
  opts: { onDeployment?: (deploymentId: string) => void } = {},
) {
  const onError = (e: unknown) => toastError(e)
  const redeploy = useMutation({
    ...trpc.services.redeploy.mutationOptions({
      onSuccess: (r) => {
        toast.success('Redeploying')
        opts.onDeployment?.(r.deploymentId)
      },
      onError,
    }),
    mutationKey: controlKey(serviceId, 'redeploy'),
  })
  const restart = useMutation({
    ...trpc.services.restart.mutationOptions({ onSuccess: () => toast.success('Restarted'), onError }),
    mutationKey: controlKey(serviceId, 'restart'),
  })
  // Said in a toast too, as are Keep service and staging a deletion: a card's menu has closed by the time they are
  // done, and a screen reader hears the toast
  const start = useMutation({
    ...trpc.services.start.mutationOptions({ onSuccess: () => toast.success('Started'), onError }),
    mutationKey: controlKey(serviceId, 'start'),
  })
  const stop = useMutation({
    ...trpc.services.stop.mutationOptions({ onSuccess: () => toast.success('Stopped'), onError }),
    mutationKey: controlKey(serviceId, 'stop'),
  })
  /** Takes back a staged deletion. */
  const keep = useMutation(
    trpc.services.unstageDelete.mutationOptions({
      onSuccess: () => toast.success('Deletion no longer staged'),
      onError,
    }),
  )
  return { redeploy, restart, start, stop, keep }
}

/**
 * Stages a service's deletion (or removes a never-deployed one at once), typed to confirm. The volumes its applied
 * settings mount can go too: it loads the service for them (the card has none), and confirming waits for that.
 */
export function DeleteServiceDialog({
  service,
  open,
  onOpenChange,
  onDeleted,
  focusFallback,
}: {
  service: { id: string; name: string; slug: string; isNew: boolean; projectSlug: string }
  open: boolean
  onOpenChange: (open: boolean) => void
  onDeleted?: () => void
  /** Where the focus goes when the dialog closes and what opened it is gone (a new service's card, removed). */
  focusFallback?: () => HTMLElement | null | undefined
}) {
  const [withVolumes, setWithVolumes] = useState(false)
  // every opening starts with the volumes kept
  useEffect(() => {
    if (open) setWithVolumes(false)
  }, [open])
  const detail = useQuery({ ...trpc.services.get.queryOptions({ id: service.id }), enabled: open })
  const stageDelete = useMutation(
    trpc.services.stageDelete.mutationOptions({
      onSuccess: () => {
        onOpenChange(false)
        toast.success(service.isNew ? 'Service removed' : 'Deletion staged', {
          description: service.isNew ? undefined : 'Deploy the staged changes to remove it.',
        })
        onDeleted?.()
      },
      onError: (e) => toastError(e),
    }),
  )
  // Deleting the service removes the volumes its applied settings mount, not a staged edit's: a volume only staged
  // never held data, and one a staged edit unmounts still does
  const appliedVolumes = [
    ...new Set((detail.data?.spec?.mounts ?? []).flatMap((m) => (m.type === 'volume' ? [m.volume] : []))),
  ]
  // the dialog offers to delete the volumes only for these; a choice made earlier is never sent unseen
  const offerVolumes = !service.isNew && appliedVolumes.length > 0
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Delete ${service.name}?`}
      description={
        service.isNew ? (
          <p>The service was never deployed; it is removed right away.</p>
        ) : (
          <p>The deletion is staged. Nothing stops until you deploy the staged changes.</p>
        )
      }
      typeToConfirm={service.slug}
      confirmLabel={service.isNew ? 'Remove' : 'Stage deletion'}
      pending={stageDelete.isPending}
      confirmDisabled={!detail.data}
      focusFallback={focusFallback}
      onConfirm={(typed) =>
        stageDelete.mutate({ id: service.id, withVolumes: offerVolumes && withVolumes, confirm: typed })
      }
    >
      {offerVolumes && (
        <label className="flex items-start gap-2.5 rounded-lg border border-destructive/30 p-3 text-sm">
          <Checkbox
            className="mt-0.5"
            checked={withVolumes}
            onCheckedChange={(v) => setWithVolumes(v === true)}
          />
          <span>
            Also delete its volumes
            <span className="block font-mono text-xs">{appliedVolumes.join(', ')}</span>
            <span className="block text-muted-foreground text-xs">
              Their folders are deleted, and the data in them is gone for good. A volume another service
              mounts, of this project or another, is kept.
            </span>
          </span>
        </label>
      )}
    </ConfirmDialog>
  )
}

/**
 * Throws away a deployed service's staged changes (`services.discard`, as the review's Discard does): its settings
 * go back to what runs now, and a staged deletion is taken back too. Asked first, as nothing brings the changes back.
 */
export function DiscardStagedDialog({
  service,
  open,
  onOpenChange,
}: {
  service: { id: string; name: string; pendingDelete: number }
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const discard = useMutation(
    trpc.services.discard.mutationOptions({
      onSuccess: () => {
        onOpenChange(false)
        toast.success('Staged changes discarded')
      },
      onError: (e) => toastError(e),
    }),
  )
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Discard the staged changes of ${service.name}?`}
      description={
        <p>
          {`Its settings go back to what runs now${service.pendingDelete > 0 ? ', and its deletion is no longer staged' : ''}.`}{' '}
          The changes cannot be brought back.
        </p>
      }
      confirmLabel="Discard"
      pending={discard.isPending}
      onConfirm={() => discard.mutate({ id: service.id })}
    />
  )
}
