import { useNavigate } from '@tanstack/react-router'
import { CircleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useProjectPageSlug } from '@/hooks/use-project-page'
import { plural } from '@/lib/format'

/**
 * The top bar's pill for a project's staged changes, on its page and its settings page. It counts what the bar at the
 * bottom of the project counts (projects.get stagedCount) and opens the review. Nothing while nothing is staged.
 */
export function StagedPill({
  projectSlug,
  count,
  errors,
}: {
  projectSlug: string
  count: number
  errors: number
}) {
  const navigate = useNavigate()
  const pageSlug = useProjectPageSlug()
  if (count === 0) return null
  const label = `Review ${plural(count, 'staged change')}${errors > 0 ? `, ${plural(errors, 'problem')}` : ''}`
  return (
    <Button
      size="xs"
      variant="outline"
      className="shrink-0 rounded-full border-staged/40 bg-staged/10 text-staged hover:bg-staged/20 hover:text-staged dark:border-staged/40 dark:bg-staged/10 dark:hover:bg-staged/20"
      aria-label={label}
      title={label}
      onClick={() =>
        void navigate({
          to: '/projects/$projectSlug',
          params: { projectSlug },
          search: (prev) => ({ ...prev, review: true }),
          // on that project's page, the page stays where it is scrolled to; from its settings, it opens at the top
          resetScroll: pageSlug !== projectSlug,
        })
      }
    >
      <span aria-hidden className="size-1.5 rounded-full bg-staged" />
      {count}
      {/* "staged" in a header of 36rem or more (components/page.tsx): the dot and the colour say it on a phone, the
          label (aria-label, title) in full */}
      <span className="@max-xl/header:hidden"> staged</span>
      {errors > 0 && (
        <span className="inline-flex items-center gap-0.5 text-destructive">
          <CircleAlert />
          {errors}
        </span>
      )}
    </Button>
  )
}
