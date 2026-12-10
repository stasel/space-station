import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { ChevronsUpDown, FolderKanban, LayoutGrid } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { errorMessage, trpc } from '@/lib/trpc'

/** The pages of a project the switcher leads to: switching projects stays on the same one. */
export type ProjectPageRoute = '/projects/$projectSlug' | '/projects/$projectSlug/settings'

/**
 * The project's crumb in the top bar: its name, and a menu of every project to switch to, with the sidebar's mark
 * for staged changes. The open project is the checked one. Switching keeps the page (`to`): from a project's settings
 * to the other project's settings. An open service sheet or dialog is not carried over: they belong to the project.
 */
export function ProjectSwitcher({
  slug,
  name,
  to = '/projects/$projectSlug',
}: {
  slug: string
  name: string
  to?: ProjectPageRoute
}) {
  const navigate = useNavigate()
  // the sidebar's query: live updates keep the marks current
  const projects = useQuery(trpc.projects.list.queryOptions())
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          className="-ml-2 min-w-0 shrink font-normal text-foreground text-sm"
          aria-label={`${name}, switch project`}
        >
          <span className="truncate">{name}</span>
          <ChevronsUpDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel>Projects</DropdownMenuLabel>
        {projects.data ? (
          <DropdownMenuRadioGroup
            value={slug}
            onValueChange={(next) => void navigate({ to, params: { projectSlug: next } })}
          >
            {projects.data.map((p) => (
              <DropdownMenuRadioItem key={p.id} value={p.slug}>
                <FolderKanban className="text-muted-foreground" />
                <span className="truncate">{p.name}</span>
                {p.staged > 0 && (
                  <>
                    <span aria-hidden className="ml-auto size-1.5 shrink-0 rounded-full bg-staged" />
                    <span className="sr-only">(staged changes)</span>
                  </>
                )}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        ) : (
          <DropdownMenuItem disabled>
            {projects.error ? errorMessage(projects.error) : 'Loading…'}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to="/projects">
            <LayoutGrid />
            All projects
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
