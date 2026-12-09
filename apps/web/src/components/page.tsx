import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { CommandPaletteTrigger } from '@/components/command-palette'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb'
import { Separator } from '@/components/ui/separator'
import { SidebarTrigger } from '@/components/ui/sidebar'
import { cn } from '@/lib/utils'

export interface Crumb {
  label: ReactNode
  to?: string
  params?: Record<string, string>
  /** Shown instead of the label or link: a crumb that is a control of its own, like the project switcher. */
  control?: ReactNode
}

/**
 * The top bar of every page: sidebar toggle, breadcrumbs, a status next to them (the project's staged-changes pill),
 * the command palette's button and page-level actions on the right.
 */
export function PageHeader({
  crumbs,
  status,
  actions,
}: {
  crumbs: Crumb[]
  status?: ReactNode
  actions?: ReactNode
}) {
  return (
    <header className="sticky top-0 z-20 flex h-12 shrink-0 items-center gap-2 border-b bg-background/80 px-3 backdrop-blur">
      <SidebarTrigger className="-ml-1" />
      <Separator
        orientation="vertical"
        className="mr-1 data-vertical:self-center data-[orientation=vertical]:h-4"
      />
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Breadcrumb className="min-w-0">
          <BreadcrumbList className="flex-nowrap">
            {crumbs.map((c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed trail per page, never reordered
              <BreadcrumbFragment key={i} crumb={c} last={i === crumbs.length - 1} />
            ))}
          </BreadcrumbList>
        </Breadcrumb>
        {status}
      </div>
      <CommandPaletteTrigger />
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </header>
  )
}

function BreadcrumbFragment({ crumb, last }: { crumb: Crumb; last: boolean }) {
  return (
    <>
      {/* the trail before the last crumb keeps its width; the last one (the project switcher) truncates */}
      <BreadcrumbItem className={last ? 'min-w-0' : 'shrink-0'}>
        {crumb.control ??
          (last || !crumb.to ? (
            <BreadcrumbPage className="truncate">{crumb.label}</BreadcrumbPage>
          ) : (
            <BreadcrumbLink asChild>
              <Link to={crumb.to} params={crumb.params}>
                {crumb.label}
              </Link>
            </BreadcrumbLink>
          ))}
      </BreadcrumbItem>
      {!last && <BreadcrumbSeparator />}
    </>
  )
}

export function PageBody({
  children,
  className,
  wide,
}: {
  children: ReactNode
  className?: string
  wide?: boolean
}) {
  return (
    <div className={cn('mx-auto w-full flex-1 px-6 py-8', wide ? 'max-w-7xl' : 'max-w-5xl', className)}>
      {children}
    </div>
  )
}

export function PageTitle({
  title,
  description,
  actions,
}: {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
}) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <h1 className="font-semibold text-2xl tracking-tight">{title}</h1>
        {description && <p className="mt-1 text-muted-foreground text-sm">{description}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  )
}

/** The id of the heading of the Section with this `id`: what a link to the section focuses. */
export const sectionTitleId = (id: string) => `${id}-title`

export function Section({
  id,
  title,
  description,
  actions,
  children,
  className,
}: {
  /**
   * For links to the section (`/page#id`). It names the section after its heading, and the heading can take the
   * focus (tabIndex -1, no ring): a link to the section moves the focus there, so the next Tab goes on from it.
   */
  id?: string
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  children: ReactNode
  className?: string
}) {
  const titleId = id && sectionTitleId(id)
  return (
    // a section scrolled to stops below the sticky top bar (h-12), not under it
    <section id={id} aria-labelledby={titleId} className={cn('mb-10 scroll-mt-16', className)}>
      <div className="mb-3 flex items-end justify-between gap-4">
        <div>
          <h2 id={titleId} tabIndex={id ? -1 : undefined} className="font-medium text-base outline-none">
            {title}
          </h2>
          {description && <p className="mt-0.5 text-muted-foreground text-sm">{description}</p>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  )
}
