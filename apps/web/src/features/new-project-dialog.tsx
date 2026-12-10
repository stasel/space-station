import { SLUG_HINT, SLUG_RE, slugify } from '@space-station/shared'
import { useMutation } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { errorMessage, trpc } from '@/lib/trpc'

/**
 * Creates a project and opens it. The projects page and the command palette both use it; neither is a trigger of its
 * own, so closing it gives the focus back to what opened it (useReturnFocus).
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
  const create = useMutation(
    trpc.projects.create.mutationOptions({
      onSuccess: async (r) => {
        onOpenChange(false)
        setName('')
        setSlug('')
        setSlugTouched(false)
        setDescription('')
        toast.success('Project created')
        await navigate({ to: '/projects/$projectSlug', params: { projectSlug: r.slug } })
      },
    }),
  )
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent {...returnFocus}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (name.trim() && slugOk) create.mutate({ name: name.trim(), slug: effectiveSlug, description })
          }}
        >
          <DialogHeader>
            <DialogTitle>New project</DialogTitle>
            <DialogDescription>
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
            <Field data-invalid={!!effectiveSlug && !slugOk}>
              <FieldLabel htmlFor="p-slug">Slug</FieldLabel>
              <Input
                id="p-slug"
                className="font-mono"
                aria-invalid={!!effectiveSlug && !slugOk}
                aria-describedby="p-slug-hint"
                value={effectiveSlug}
                onChange={(e) => {
                  setSlugTouched(true)
                  setSlug(e.target.value)
                }}
              />
              <FieldDescription id="p-slug-hint">
                Used in container, network and DNS names (
                <span className="font-mono">service.{effectiveSlug || 'slug'}.internal</span>). It cannot
                change later. {SLUG_HINT}.
              </FieldDescription>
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
