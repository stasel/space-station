/**
 * A service's actions, shared by the service sheet (the controls and the Danger zone of its General tab) and, later,
 * the service cards' menus: the mutations with their toasts, and the delete dialog. serviceActionState
 * (lib/service-actions.ts) says which of them apply.
 */
import { useMutation, useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/common'
import { Checkbox } from '@/components/ui/checkbox'
import { toastError } from '@/lib/toast-error'
import { trpc } from '@/lib/trpc'

export function useServiceActions(opts: { onDeployment?: (deploymentId: string) => void } = {}) {
  const onError = (e: unknown) => toastError(e)
  const redeploy = useMutation(
    trpc.services.redeploy.mutationOptions({
      onSuccess: (r) => {
        toast.success('Redeploying')
        opts.onDeployment?.(r.deploymentId)
      },
      onError,
    }),
  )
  const restart = useMutation(
    trpc.services.restart.mutationOptions({ onSuccess: () => toast.success('Restarted'), onError }),
  )
  const start = useMutation(trpc.services.start.mutationOptions({ onError }))
  const stop = useMutation(trpc.services.stop.mutationOptions({ onError }))
  /** Takes back a staged deletion. */
  const keep = useMutation(trpc.services.unstageDelete.mutationOptions({ onError }))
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
}: {
  service: { id: string; name: string; slug: string; isNew: boolean; projectSlug: string }
  open: boolean
  onOpenChange: (open: boolean) => void
  onDeleted?: () => void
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
