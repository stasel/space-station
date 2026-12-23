/**
 * What the New service dialog (features/new-service-dialog.tsx) works out: its mounts (the folders its image declares,
 * each on a volume of its own by default, and what "Change" then Continue keeps of them), and why its slug cannot be
 * used, which the Duplicate dialog (features/service-actions.tsx) says the same way. Pure, so the unit tests import it
 * (no imports from the web app).
 */
import { type Mount, RESERVED_SERVICE_SLUGS, SLUG_HINT, SLUG_RE, slugify } from '@space-station/shared'

/**
 * Why a new service cannot have this slug, said at the field while it holds, or null: the rules of the server's
 * newServiceSlugProblem (core/slugs.ts) that the browser can check, which leaves out a clash with the container names
 * of another project's service. `taken`: a service of the project has it; `project`: what the line calls that project.
 *
 * An empty slug says the rule only once one is `required`: there is a name (one in a script slugify drops gives no
 * slug), or the field was cleared, so a disabled button has its reason. Until then it is null, though an empty slug
 * can never be sent.
 */
export function serviceSlugProblem(
  slug: string,
  { taken, project, required }: { taken: boolean; project: string; required: boolean },
): string | null {
  if (!slug) return required ? `${SLUG_HINT}.` : null
  if (taken) return `${project} already has a service called ${slug}.`
  if (RESERVED_SERVICE_SLUGS.has(slug)) return `"${slug}" is reserved for \${{${slug}.KEY}} references.`
  return SLUG_RE.test(slug) ? null : `${SLUG_HINT}.`
}

/** A mount of the dialog; `auto` is the image folder's name while the volume keeps its default name. */
export interface MountRow {
  mount: Mount
  auto: string | null
}

/**
 * The mounts for an image that declares `folders` (none for a repository, or an image that was not read), after the
 * dialog showed `before` for one that declared `foldersBefore`. A default mount nobody touched goes with the image it
 * came from. One the user added or changed (its volume, its path, read-only) stays, in place of the default for the
 * same path: two mounts on one path are refused. One the user removed, or moved to another path, comes back when the
 * image declares its folder: a missing volume loses data, an extra one is easy to remove.
 */
export function mountRowsFor(
  folders: readonly string[],
  before: readonly MountRow[] = [],
  foldersBefore: readonly string[] = [],
): MountRow[] {
  const kept = before.filter(
    (r) => r.auto === null || r.mount.readOnly || !foldersBefore.includes(r.mount.target),
  )
  const taken = new Set(kept.map((r) => r.mount.target))
  const defaults = folders
    .filter((target) => !taken.has(target))
    .map((target): MountRow => {
      const folder = slugify(target.split('/').filter(Boolean).pop() ?? 'data') || 'data'
      return { mount: { type: 'volume', volume: folder, target, readOnly: false }, auto: folder }
    })
  return [...defaults, ...kept]
}
