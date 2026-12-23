/**
 * A service's actions, shared by the service sheet (the controls, the General section's Duplicate… and the Danger
 * zone of its General tab, the drift banner's fixes) and the service cards' context menus
 * (features/service-card-menu.tsx): the mutations with their toasts, and the dialogs that ask first (Start and Stop
 * when they act on other services too: useStartStop). serviceActionState
 * and serviceMenu (lib/service-actions.ts) say which of them apply.
 */
import { hasReferences, slugify } from '@space-station/shared'
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useId, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog, LabelInfo, LoadError } from '@/components/common'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { useResolvedTexts } from '@/features/reference-text'
import { useForgetOnEdit } from '@/hooks/use-forget-on-edit'
import { useLetGoOnClose } from '@/hooks/use-let-go-on-close'
import { useOnOpen } from '@/hooks/use-on-open'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { type CascadeAction, cascadeText } from '@/lib/dependencies'
import { copyDefaults, copyVolumes } from '@/lib/duplicate-service'
import { serviceSlugProblem } from '@/lib/new-service'
import type { ServiceControl } from '@/lib/service-actions'
import { toastError } from '@/lib/toast-error'
import { errorMessage, trpc } from '@/lib/trpc'

/**
 * The mutation key of a service's control: one per service and control, whichever surface sends it (a card's menu,
 * the sheet's header, its drift banner), so each sees one another started (useRunningControl). Without the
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
 * start over at the top of the sheet). The button names what runs in its description (CONTROL_RUNNING: written beside
 * it on the drift banner, an sr-only span in the header, where the pressed button's spinner shows it), as the
 * card's menu does.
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
  /** Installs what the update check found: a redeploy under its own name (engine/updates.ts). */
  const update = useMutation({
    ...trpc.updates.install.mutationOptions({
      onSuccess: (r) => {
        toast.success('Updating')
        opts.onDeployment?.(r.deploymentId)
      },
      onError,
    }),
    mutationKey: controlKey(serviceId, 'update'),
  })
  /** Takes back a staged deletion. */
  const keep = useMutation(
    trpc.services.unstageDelete.mutationOptions({
      onSuccess: () => toast.success('Deletion no longer staged'),
      onError,
    }),
  )
  return { redeploy, restart, start, stop, update, keep }
}

/**
 * Start and Stop as the controls send them (the sheet's header, its drift banner, a card's menu). When one also acts on
 * other services (services.cascade: the stopped services it depends on, which start first, or the running ones that
 * depend on it, which stop first), `dialog` names them and asks first; otherwise it runs at once, as it always did.
 * Render `dialog` next to the controls.
 */
export function useStartStop(
  service: { id: string; name: string },
  actions: Pick<ReturnType<typeof useServiceActions>, 'start' | 'stop'>,
  opts: { focusFallback?: () => HTMLElement | null | undefined } = {},
) {
  const qc = useQueryClient()
  const [asking, setAsking] = useState<{
    action: CascadeAction
    others: { id: string; name: string }[]
  } | null>(null)
  const run = (action: CascadeAction) => {
    // asked afresh each time: what runs changes without the page knowing
    qc.fetchQuery({ ...trpc.services.cascade.queryOptions({ id: service.id, action }), staleTime: 0 }).then(
      (others) => {
        if (others.length) setAsking({ action, others })
        else actions[action].mutate({ id: service.id })
      },
      (e: unknown) => toastError(e),
    )
  }
  const text = asking ? cascadeText(asking.action, service.name, asking.others) : null
  const dialog = (
    <ConfirmDialog
      open={asking !== null}
      onOpenChange={(o) => {
        if (!o) setAsking(null)
      }}
      title={text?.title ?? ''}
      description={
        text &&
        asking && (
          <>
            <p>{text.lead}</p>
            <ul className="list-disc space-y-0.5 pl-5">
              {asking.others.map((o) => (
                <li key={o.id}>{o.name}</li>
              ))}
            </ul>
            <p>{text.after}</p>
          </>
        )
      }
      confirmLabel={text?.confirmLabel ?? ''}
      destructive={asking?.action === 'stop'}
      focusFallback={opts.focusFallback}
      onConfirm={() => {
        if (asking) actions[asking.action].mutate({ id: service.id })
        setAsking(null)
      }}
    />
  )
  return { run, dialog }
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
        // the staged bar and the card's pill say what is left to do
        toast.success(service.isNew ? 'Service removed' : 'Deletion staged')
        onDeleted?.()
      },
      onError: (e) => toastError(e),
    }),
  )
  // Deleting the service removes the volumes its applied settings mount, not a staged edit's: a volume only staged
  // never held data, and one a staged edit unmounts still does
  const writtenVolumes = [
    ...new Set((detail.data?.spec?.mounts ?? []).flatMap((m) => (m.type === 'volume' ? [m.volume] : []))),
  ]
  // a name with references by the volume it names, once known
  const volumeViews = useResolvedTexts(
    open ? { kind: 'service', serviceId: service.id } : null,
    writtenVolumes,
  )
  const appliedVolumes = [...new Set(writtenVolumes.map((v, i) => volumeViews[i]?.value ?? v))]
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
          <p>The deletion is staged: nothing stops until you deploy.</p>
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
      {/* confirming waits for the service: without it, say why */}
      {detail.error && !detail.data && (
        <LoadError error={detail.error} retrying={detail.isFetching} onRetry={() => void detail.refetch()} />
      )}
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

/** The copy is staged: its slug, and the slug of the project it is in (the original's, or the one chosen). */
export type OnDuplicated = (slug: string, projectSlug: string) => void

/**
 * Stages a copy of a service (`services.duplicate`): the settings its sheet shows (the staged ones, else the applied
 * ones), its variables with their secret values, its port mappings and HTTP addresses (the review says which ones
 * the original still holds) and its mounts. It asks for the project (the original's by default), and the copy's name
 * and slug, suggested from the original's (lib/duplicate-service.ts copyDefaults: in another project the original's
 * own when free there); the slug follows the name once the name is edited, until it is edited itself. The copy never
 * shares the original's volumes, whose files a second service would read and write too: it gets new empty ones, named
 * after its slug and never a volume the server has, which the dialog lists. Host folders are mounted as they are, and
 * so is a volume whose name has references, which cannot be renamed: the dialog says the copy shares it.
 * Edits in the sheet that are not staged yet are not copied (`unstagedEdits`): it says so. The page then opens the
 * copy, in its project (`onDuplicated`), unless the dialog was closed while it saved: the copy is staged all the same.
 */
export function DuplicateServiceDialog({
  service,
  open,
  onOpenChange,
  onDuplicated,
  unstagedEdits = false,
}: {
  service: { id: string; name: string; slug: string; projectSlug: string }
  open: boolean
  onOpenChange: (open: boolean) => void
  onDuplicated?: OnDuplicated
  /** The sheet holds edits of this service that are not staged yet. */
  unstagedEdits?: boolean
}) {
  const id = useId()
  const returnFocus = useReturnFocus()
  const detail = useQuery({ ...trpc.services.get.queryOptions({ id: service.id }), enabled: open })
  const projects = useQuery({ ...trpc.projects.list.queryOptions(), enabled: open })
  // null: the original's project
  const [targetSlug, setTargetSlug] = useState<string | null>(null)
  const target = targetSlug ?? service.projectSlug
  const elsewhere = target !== service.projectSlug
  const project = useQuery({ ...trpc.projects.get.queryOptions({ slug: target }), enabled: open })
  const targetName = projects.data?.find((p) => p.slug === target)?.name ?? target
  const volumeNames = [
    ...new Set(
      (detail.data?.effective?.mounts ?? []).flatMap((m) => (m.type === 'volume' ? [m.volume] : [])),
    ),
  ]
  const mounted = volumeNames.filter((v) => !hasReferences(v))
  const sharedTemplates = volumeNames.filter(hasReferences)
  const volumes = useQuery({ ...trpc.volumes.list.queryOptions(), enabled: open && mounted.length > 0 })
  // null: the suggestion, which follows the project's services as they load
  const [name, setName] = useState<string | null>(null)
  const [slug, setSlug] = useState<string | null>(null)
  const duplicate = useMutation(
    trpc.services.duplicate.mutationOptions({
      // the copy's sheet opens, and the staged bar is on screen
      onSuccess: () => toast.success('Duplicate staged'),
    }),
  )
  const { reset } = duplicate
  useLetGoOnClose(open, duplicate)
  // what the user chose, not the suggestions, which follow the project's services
  useForgetOnEdit(reset, [targetSlug, name, slug], duplicate.isPending)
  useOnOpen(
    open,
    useCallback(() => {
      setTargetSlug(null)
      setName(null)
      setSlug(null)
      reset()
    }, [reset]),
  )
  const others = project.data?.services ?? []
  const slugs = new Set(others.map((s) => s.slug))
  const suggested = copyDefaults(service, { names: new Set(others.map((s) => s.name)), slugs }, !elsewhere)
  const shownName = name ?? suggested.name
  const shownSlug = slug ?? (name !== null ? slugify(name) : suggested.slug)
  const slugProblem = serviceSlugProblem(shownSlug, {
    taken: slugs.has(shownSlug),
    project: elsewhere ? targetName : 'This project',
    required: shownName.trim() !== '' || slug !== null,
  })
  const slugOk = shownSlug !== '' && slugProblem === null
  const renames = copyVolumes(
    mounted,
    service.slug,
    shownSlug,
    new Set((volumes.data ?? []).map((v) => v.volume)),
  )
  const newVolumes = mounted.map((v) => renames[v] ?? v)
  // the new names are checked against the server's volumes before they are staged (unless those cannot be loaded)
  const ready = !!detail.data && !!project.data && !(mounted.length > 0 && volumes.isPending)
  // what the copy cannot be made without; a query with data keeps it when a refetch fails
  const failed = [detail, project].filter((q) => q.error && !q.data)
  const canSubmit = ready && shownName.trim() !== '' && slugOk && !duplicate.isPending
  const submit = () => {
    if (!canSubmit) return
    duplicate.mutate(
      {
        id: service.id,
        name: shownName.trim(),
        slug: shownSlug,
        volumes: renames,
        ...(elsewhere && project.data ? { projectId: project.data.id } : {}),
      },
      {
        onSuccess: (r) => {
          onOpenChange(false)
          onDuplicated?.(r.slug, r.projectSlug)
        },
      },
    )
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent {...returnFocus}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <DialogHeader>
            <DialogTitle>Duplicate {service.name}</DialogTitle>
            {/* the secrets and the staged changes that go with it, and edits that do not, stay on screen */}
            <DialogDescription>
              Stages a copy with the same settings, secret values included.
              {detail.data?.staged && !detail.data.isNew && ' Its staged changes are part of the copy.'}
              {unstagedEdits && ' Edits not staged yet are not copied.'} Nothing runs until you deploy.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-5">
            <Field>
              <FieldLabel htmlFor={`${id}-project`}>Project</FieldLabel>
              <Select
                value={target}
                onValueChange={(next) => setTargetSlug(next === service.projectSlug ? null : next)}
              >
                <SelectTrigger id={`${id}-project`} className="w-full">
                  {/* the name, also while the list of projects loads */}
                  <SelectValue>{targetName}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {/* the original's project first, then the others as the Projects page lists them */}
                  {[...(projects.data ?? [])]
                    .sort(
                      (a, b) =>
                        Number(b.slug === service.projectSlug) - Number(a.slug === service.projectSlug),
                    )
                    .map((p) => (
                      <SelectItem key={p.id} value={p.slug}>
                        {p.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
              <Input
                id={`${id}-name`}
                autoFocus
                maxLength={64}
                value={shownName}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field data-invalid={!!slugProblem}>
              <LabelInfo
                htmlFor={`${id}-slug`}
                label="Slug"
                info={`Other services reach it as \`${shownSlug || '…'}\` or \`${shownSlug || '…'}.${target}.internal\`. It cannot change later.`}
                descriptionId={`${id}-slug-hint`}
              />
              <Input
                id={`${id}-slug`}
                className="font-mono"
                aria-invalid={!!slugProblem}
                aria-describedby={slugProblem ? `${id}-slug-problem ${id}-slug-hint` : `${id}-slug-hint`}
                value={shownSlug}
                onChange={(e) => setSlug(e.target.value)}
              />
              {slugProblem && <FieldError id={`${id}-slug-problem`}>{slugProblem}</FieldError>}
            </Field>
            {mounted.length > 0 && (
              <p className="text-muted-foreground text-sm">
                It gets new empty volumes:{' '}
                <span className="break-all font-mono text-foreground">{newVolumes.join(', ')}</span>.
              </p>
            )}
            {sharedTemplates.length > 0 && (
              <p className="text-sm text-warning">
                It mounts the same <span className="break-all font-mono">{sharedTemplates.join(', ')}</span>:
                a volume name with references is copied as written. Change it in the copy's settings to give
                the copy its own.
              </p>
            )}
            {failed[0] && (
              <LoadError
                error={failed[0].error}
                retrying={failed.some((q) => q.isFetching)}
                onRetry={() => {
                  for (const q of failed) void q.refetch()
                }}
              />
            )}
            {duplicate.error && (
              <FieldError className="whitespace-pre-line">{errorMessage(duplicate.error)}</FieldError>
            )}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {(duplicate.isPending || (open && !ready && failed.length === 0)) && <Spinner />}
              Stage duplicate
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
