/**
 * The project page's canvas menu: a right click (or a long press) on the page's empty space offers a new service,
 * from a Docker image or a GitHub repository (the New service dialog on that tab), an import of a Compose file or
 * docker run commands (features/import-dialog.tsx), and the project's settings.
 *
 * Its trigger is a layer under the page's content and nobody's ancestor, so a service card's menu, a link's or a field's
 * browser menu, selected text, and what the page's parts open in portals (their React events bubble to their React
 * ancestors) never reach it. Without services, the page's content over it is `pointer-events-none` where it shows
 * nothing, so a right click there falls through to it. With services, the canvas covers it: the canvas opens it at the
 * pointer from its own empty space (`openCanvasMenu`, features/project-canvas.tsx). A service card has its own menu
 * (features/service-card-menu.tsx). The page header's
 * buttons and the command palette stay the keyboard's way to the same things.
 */
import { useNavigate } from '@tanstack/react-router'
import { Container, FileUp, Settings } from 'lucide-react'
import type { Ref } from 'react'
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
  onImport,
  trigger,
}: {
  project: { slug: string; name: string }
  onNewService: (kind: 'image' | 'github') => void
  /** The Import dialog, for a Compose file or docker run commands. */
  onImport: () => void
  /** The trigger layer, for the canvas over it to open the menu with (openCanvasMenu). */
  trigger?: Ref<HTMLDivElement>
}) {
  const navigate = useNavigate()
  // a right click on empty space leaves the focus on <body>: it goes to the project's heading instead
  const { later, contentProps } = useMenuActions(pageHeading)
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        {/* under the canvas when there is one, which is then what a test right-clicks */}
        <div
          ref={trigger}
          data-testid={trigger ? undefined : 'project-canvas'}
          className="absolute inset-0"
        />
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
        <ContextMenuItem onSelect={() => later(onImport)}>
          <FileUp />
          Import Compose file or docker run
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

/**
 * Opens the canvas menu at a point of the screen: a contextmenu event on its trigger layer, which Radix opens there, as
 * for a right click on the layer itself.
 */
export function openCanvasMenu(trigger: HTMLElement | null, x: number, y: number): void {
  trigger?.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }),
  )
}
