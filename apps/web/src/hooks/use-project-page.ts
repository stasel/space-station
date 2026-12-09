import { useMatch } from '@tanstack/react-router'

/**
 * The slug of the project whose page (`/projects/$projectSlug`) is open, or undefined anywhere else, that project's
 * settings page included (it has the same `projectSlug` parameter). A link to the project page that only changes its
 * search (a service sheet, the review, the shared variables) keeps the page where it is scrolled to when it is open
 * already; from any other page, the project page opens at the top.
 */
export function useProjectPageSlug(): string | undefined {
  return useMatch({
    from: '/app/projects/$projectSlug',
    shouldThrow: false,
    select: (m) => m.params.projectSlug,
  })
}
