import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { CommandPaletteTrigger } from '@/components/command-palette'
import { InfoTip } from '@/components/common'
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
  /**
   * Shown instead of the label or link: a crumb that is a control of its own, like the project switcher. On a narrow
   * screen it is the crumb that gives way (its name truncates), wherever it is in the trail.
   */
  control?: ReactNode
}

/**
 * The top bar of every page: sidebar toggle, breadcrumbs, a status next to them (the project's staged-changes pill),
 * the command palette's button and page-level actions on the right. It is a container, `header`, and gives way by its
 * own width, which the sidebar takes from too: the actions' labels go first (each page says from which width, 60rem
 * for the project page's many), then the palette's (below `@3xl/header`), then the crumbs before the one that
 * truncates and the pill's word (below `@xl/header`). Labels that go stay for screen readers (`sr-only`). Below
 * `@md/header` the project page leaves out Shared variables, which its settings page has too.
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
  // the crumb that truncates when the trail is too long: the project switcher's where there is one, else the last.
  // In a header narrower than 36rem (a phone) the trail starts there: no room for "Projects ›", which the sidebar has.
  // The header is a container (`@container/header`): what fits depends on its own width, which the sidebar takes
  // from too, not on the window's.
  const control = crumbs.findLastIndex((c) => c.control)
  const shrinking = control >= 0 ? control : crumbs.length - 1
  return (
    <header className="@container/header sticky top-0 z-20 flex h-12 shrink-0 items-center gap-2 border-b bg-background/80 px-3 backdrop-blur">
      <SidebarTrigger className="-ml-1" />
      <Separator
        orientation="vertical"
        className="mr-1 data-vertical:self-center data-[orientation=vertical]:h-4"
      />
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Breadcrumb className="min-w-0">
          <BreadcrumbList className="flex-nowrap">
            {crumbs.map((c, i) => (
              <BreadcrumbFragment
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed trail per page, never reordered
                key={i}
                crumb={c}
                last={i === crumbs.length - 1}
                shrinks={i === shrinking}
                wide={i < shrinking}
              />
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

function BreadcrumbFragment({
  crumb,
  last,
  shrinks,
  wide,
}: {
  crumb: Crumb
  last: boolean
  shrinks: boolean
  /** Shown only in a header of 36rem or more: a crumb before the one that truncates, and its separator. */
  wide: boolean
}) {
  return (
    <>
      {/* one crumb truncates (PageHeader picks it); the others keep their width */}
      <BreadcrumbItem className={cn(shrinks ? 'min-w-0' : 'shrink-0', wide && '@max-xl/header:hidden')}>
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
      {!last && <BreadcrumbSeparator className={cn(wide && '@max-xl/header:hidden')} />}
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

/**
 * The open page's main heading (PageTitle's, the project page's own), which can take the focus: where it goes after
 * the command palette opened another page, so the next Tab goes on from the top of that page, not from the sidebar.
 * Null while the page has none yet (still loading).
 */
export function pageHeading(): HTMLElement | null {
  return document.querySelector<HTMLElement>('main h1[tabindex="-1"]')
}

/**
 * The info button beside a page's or a section's heading (the UI text rules in docs/development.md: an explanation
 * that helps only sometimes is shown on demand). It is the heading's sibling, never its child: inside the heading
 * its name would join the heading's, and the section's, which takes its name from the heading.
 */
function HeadingInfo({ title, info, label }: { title: ReactNode; info: string; label?: string }) {
  return (
    <InfoTip
      label={label ?? (typeof title === 'string' ? `About ${title}` : 'About this section')}
      text={info}
    />
  )
}

export function PageTitle({
  id,
  title,
  description,
  info,
  infoLabel,
  actions,
}: {
  /** For a page that something elsewhere sends the focus to by id (the projects page, after a project is deleted). */
  id?: string
  title: ReactNode
  /** A line under the title, for what the page cannot do without; anything else goes in `info`. */
  description?: ReactNode
  /** What the page is for, behind an info button beside the title. Code goes in backticks (InfoTip). */
  info?: string
  /** The info button's name when the title is not plain text; else "About <title>". */
  infoLabel?: string
  actions?: ReactNode
}) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <div className="flex items-center gap-1">
          {/* it can take the focus (tabIndex -1, no ring), so the next Tab goes on from the top of the page: see
              pageHeading */}
          <h1 id={id} tabIndex={-1} className="font-semibold text-2xl tracking-tight outline-none">
            {title}
          </h1>
          {info && <HeadingInfo title={title} info={info} label={infoLabel} />}
        </div>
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
  info,
  infoLabel,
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
  /** A line under the title, for what the section cannot do without; anything else goes in `info`. */
  description?: ReactNode
  /** What the section is for, behind an info button beside the title. Code goes in backticks (InfoTip). */
  info?: string
  /** The info button's name when the title is not plain text; else "About <title>". */
  infoLabel?: string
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
          <div className="flex items-center gap-1">
            <h2 id={titleId} tabIndex={id ? -1 : undefined} className="font-medium text-base outline-none">
              {title}
            </h2>
            {info && <HeadingInfo title={title} info={info} label={infoLabel} />}
          </div>
          {description && <p className="mt-0.5 text-muted-foreground text-sm">{description}</p>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  )
}
