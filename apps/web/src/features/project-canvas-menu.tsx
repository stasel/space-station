/**
 * The project page's canvas menu: a right click (or a long press) on the page's empty space offers a new service,
 * from a Docker image or a GitHub repository (the New service dialog on that tab), and the project's settings.
 *
 * Its trigger is a layer under the page's content, which lets the pointer through where it shows nothing (the
 * project page's `pointer-events-none`): the trigger is no ancestor of anything, so a service card's menu, a link's
 * or a field's browser menu, selected text, and what the page's parts open in portals (their React events bubble to
 * their React ancestors) never reach it. A service card has its own menu (features/service-card-menu.tsx). The page
 * header's buttons and the command palette stay the keyboard's way to the same things.
 */
import { useNavigate } from '@tanstack/react-router'
import { Container, Settings } from 'lucide-react'
import { pageHeading } from '@/components/page'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import { useMenuActions } from '@/hooks/use-menu-actions'
import { GithubIcon } from '@/lib/icons'

export function ProjectCanvasMenu({
  project,
  onNewService,
}: {
  project: { slug: string; name: string }
  onNewService: (kind: 'image' | 'github') => void
}) {
  const navigate = useNavigate()
  // a right click on empty space leaves the focus on <body>: it goes to the project's heading instead
  const { later, contentProps } = useMenuActions(pageHeading)
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div data-testid="project-canvas" className="absolute inset-0" />
      </ContextMenuTrigger>
      <ContextMenuContent className="w-72" aria-label={`${project.name} actions`} {...contentProps}>
        <ContextMenuItem onSelect={() => later(() => onNewService('image'))}>
          <Container />
          New service from Docker image
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => later(() => onNewService('github'))}>
          <GithubIcon />
          New service from GitHub repository
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={() =>
            later(
              () =>
                void navigate({
                  to: '/projects/$projectSlug/settings',
                  params: { projectSlug: project.slug },
                }),
            )
          }
        >
          <Settings />
          Project settings
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
