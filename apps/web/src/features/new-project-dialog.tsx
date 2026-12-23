import { SLUG_HINT, SLUG_RE, slugify } from '@space-station/shared'
import { useMutation } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useCallback, useState } from 'react'
import { toast } from 'sonner'
import { LabelInfo } from '@/components/common'
import { Button } from '@/components/ui/button'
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
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { useForgetOnEdit } from '@/hooks/use-forget-on-edit'
import { useLetGoOnClose } from '@/hooks/use-let-go-on-close'
import { useOnOpen } from '@/hooks/use-on-open'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { errorMessage, trpc } from '@/lib/trpc'

/**
 * Creates a project and opens it. The projects page and the command palette both use it; neither is a trigger of its
 * own, so closing it gives the focus back to what opened it (useReturnFocus). It stays mounted while closed, so each
 * opening clears what the last one left: its text, and why its project was refused. Closed while it saves, the project
 * is still created (the toast says so), but not opened.
 */
export function NewProjectDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
}) {
  const navigate = useNavigate()
  const returnFocus = useReturnFocus()
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [description, setDescription] = useState('')
  const effectiveSlug = slugTouched ? slug : slugify(name)
  const slugOk = SLUG_RE.test(effectiveSlug)
  /**
   * The rule the slug breaks, shown while it does. An empty slug breaks it too once there is a name (a name in a
   * script slugify drops gives none) or the field was cleared, so a disabled Create always has its reason on screen.
   */
  const slugProblem = slugOk ? null : effectiveSlug || name.trim() || slugTouched ? `${SLUG_HINT}.` : null
  const create = useMutation(
    trpc.projects.create.mutationOptions({
      onSuccess: () => toast.success('Project created'),
    }),
  )
  const { reset } = create
  useLetGoOnClose(open, create)
  useForgetOnEdit(reset, [name, effectiveSlug, description], create.isPending)
  useOnOpen(
    open,
    useCallback(() => {
      setName('')
      setSlug('')
      setSlugTouched(false)
      setDescription('')
      reset()
    }, [reset]),
  )
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent {...returnFocus}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!name.trim() || !slugOk) return
            create.mutate(
              { name: name.trim(), slug: effectiveSlug, description },
              {
                onSuccess: (r) => {
                  onOpenChange(false)
                  void navigate({ to: '/projects/$projectSlug', params: { projectSlug: r.slug } })
                },
              },
            )
          }}
        >
          <DialogHeader>
            <DialogTitle>New project</DialogTitle>
            {/* the dialog's accessible description; on screen the form speaks for itself */}
            <DialogDescription className="sr-only">
              Services in a project reach each other by name, like db or api.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-5">
            <Field>
              <FieldLabel htmlFor="p-name">Name</FieldLabel>
              <Input
                id="p-name"
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Home automation"
              />
            </Field>
            <Field data-invalid={!!slugProblem}>
              {/* what the slug is used for, on demand; the rule it breaks shows only while it does */}
              <LabelInfo
                htmlFor="p-slug"
                label="Slug"
                info={`Used in container, network and DNS names (\`service.${effectiveSlug || 'slug'}.internal\`). It cannot change later.`}
                descriptionId="p-slug-hint"
              />
              <Input
                id="p-slug"
                className="font-mono"
                aria-invalid={!!slugProblem}
                aria-describedby={slugProblem ? 'p-slug-problem p-slug-hint' : 'p-slug-hint'}
                value={effectiveSlug}
                onChange={(e) => {
                  setSlugTouched(true)
                  setSlug(e.target.value)
                }}
              />
              {slugProblem && <FieldError id="p-slug-problem">{slugProblem}</FieldError>}
            </Field>
            <Field>
              <FieldLabel htmlFor="p-desc">Description</FieldLabel>
              <Textarea
                id="p-desc"
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </Field>
            {create.error && (
              <FieldError className="whitespace-pre-line">{errorMessage(create.error)}</FieldError>
            )}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name.trim() || !slugOk || create.isPending}>
              {create.isPending && <Spinner />}
              Create project
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
