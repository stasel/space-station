import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ArrowUp, FileUp, FolderPlus, Plus } from 'lucide-react'
import { useState } from 'react'
import { LoadError, Loading } from '@/components/common'
import { PageBody, PageHeader, PageTitle } from '@/components/page'
import { Dot } from '@/components/status'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { ImportDialog } from '@/features/import-dialog'
import { NewProjectDialog } from '@/features/new-project-dialog'
import { plural } from '@/lib/format'
import { ServiceIcon } from '@/lib/icons'
import { trpc } from '@/lib/trpc'

/** The page's heading: where the focus goes after a project is deleted (pages/project-settings.tsx). */
export const PROJECTS_TITLE_ID = 'projects-title'

export function ProjectsPage() {
  const projects = useQuery(trpc.projects.list.queryOptions())
  const [creating, setCreating] = useState(false)
  const [importing, setImporting] = useState(false)
  return (
    <>
      <PageHeader
        crumbs={[{ label: 'Projects' }]}
        actions={
          <>
            {/* a Compose file or docker run commands, as a new project; just its icon in a header narrower than 36rem
                (a phone, components/page.tsx), where the label would leave "Projects" no room. New project keeps its
                label down to 24rem */}
            <Button size="sm" variant="ghost" onClick={() => setImporting(true)}>
              <FileUp />
              <span className="sr-only @xl/header:not-sr-only">Import</span>
            </Button>
            <Button size="sm" onClick={() => setCreating(true)}>
              <Plus />
              <span className="sr-only @sm/header:not-sr-only">New project</span>
            </Button>
          </>
        }
      />
      <PageBody wide>
        <PageTitle
          id={PROJECTS_TITLE_ID}
          title="Projects"
          info="A project groups services that talk to each other over a private network."
        />
        {projects.isPending ? (
          <Loading />
        ) : !projects.data ? (
          // failed before it ever loaded; a failed refetch keeps what is on screen
          <LoadError
            error={projects.error}
            retrying={projects.isFetching}
            onRetry={() => void projects.refetch()}
          />
        ) : projects.data.length === 0 ? (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FolderPlus />
              </EmptyMedia>
              <EmptyTitle>No projects yet</EmptyTitle>
            </EmptyHeader>
            <EmptyContent className="flex-row justify-center">
              <Button onClick={() => setCreating(true)}>
                <Plus />
                New project
              </Button>
              <Button variant="outline" onClick={() => setImporting(true)}>
                <FileUp />
                Import
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {projects.data.map((p) => (
              <Link key={p.id} to="/projects/$projectSlug" params={{ projectSlug: p.slug }} className="group">
                <Card className="h-full gap-4 p-5 transition-colors group-hover:border-primary/40 group-hover:bg-accent/30">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate font-medium">{p.name}</div>
                      <div className="mt-0.5 line-clamp-2 min-h-5 text-muted-foreground text-sm">
                        {p.description || <span className="font-mono text-xs">{p.slug}</span>}
                      </div>
                    </div>
                    {p.staged > 0 && (
                      <span className="shrink-0 rounded-full border border-staged/30 bg-staged/15 px-2 py-0.5 text-[11px] text-staged">
                        {p.staged} staged
                      </span>
                    )}
                  </div>
                  <div className="flex -space-x-1.5">
                    {p.icons.map((s) => (
                      <ServiceIcon
                        key={s.id}
                        icon={s.icon}
                        seed={s.slug}
                        color={s.iconColor}
                        size="sm"
                        className="ring-2 ring-card"
                      />
                    ))}
                    {p.services === 0 && <span className="text-muted-foreground text-xs">No services</span>}
                  </div>
                  <div className="mt-auto flex items-center gap-4 text-muted-foreground text-xs">
                    <span className="inline-flex items-center gap-1.5">
                      <Dot tone={p.failing > 0 ? 'danger' : p.online > 0 ? 'success' : 'muted'} />
                      {p.online}/{p.services} online
                    </span>
                    {p.failing > 0 && <span className="text-destructive">{p.failing} failing</span>}
                    {p.updates > 0 && (
                      <span className="inline-flex items-center gap-1 text-primary">
                        <ArrowUp className="size-3" strokeWidth={2.5} />
                        {plural(p.updates, 'update')}
                      </span>
                    )}
                  </div>
                </Card>
              </Link>
            ))}
          </div>
        )}
      </PageBody>
      <NewProjectDialog open={creating} onOpenChange={setCreating} />
      <ImportDialog open={importing} onOpenChange={setImporting} />
    </>
  )
}
