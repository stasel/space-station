/**
 * Mounts as their editor holds them (features/mounts-editor.tsx): what one row cannot be beside the others, as the
 * server checks it (serviceSpecSchema), said while typing. Pure, so the unit tests import it (no imports from the web
 * app).
 */
import { cleanAbsPath, type Mount, pathTemplateProblem } from '@space-station/shared'

/** The path in the container as Docker uses it; null for one that is not filled in or not a path yet. */
const targetPath = (m: Pick<Mount, 'target'> | undefined) =>
  m && pathTemplateProblem(m.target) === null ? cleanAbsPath(m.target) : null

/**
 * Why mount `i` cannot be staged beside the others, or null: a path in the container that an earlier row already
 * mounts, `/config/` the same as `/config`. A path that is none yet shows on its field instead. Left to the server:
 * the temporary folders, which another section edits, paths that only their references make the same, and `/`, which
 * Docker mounts nothing on (every path starts with it while it is typed).
 */
export function mountProblem(mounts: readonly Pick<Mount, 'target'>[], i: number): string | null {
  const path = targetPath(mounts[i])
  if (path === null || path === '/') return null
  return mounts.slice(0, i).some((m) => targetPath(m) === path) ? `${path} is mounted twice` : null
}
