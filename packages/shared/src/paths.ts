import { hasReferences, REFERENCE_RE } from './variables.ts'

/**
 * The rules of an absolute path on the server: a mount's source and target (spec.ts), and a host folder that
 * hostFolders.list looks up (apps/server/src/docker/host-folders.ts). One copy for the browser and the server, so the
 * host folder field asks only for what the server looks up, and both key an answer by the same cleaned path.
 */

/** The longest absolute path a mount takes, and the longest host folder looked up. */
export const ABS_PATH_MAX = 1024

/**
 * What is wrong with an absolute path, in words; null when there is nothing: it starts with `/`, holds no NUL and no
 * `..` segment (a name that only starts with two dots is a name), and has at most ABS_PATH_MAX characters.
 */
export function absPathProblem(path: string): string | null {
  if (!path.startsWith('/')) return 'Use an absolute path starting with /'
  if (path.includes('\0')) return 'A path cannot contain a NUL character'
  if (path.length > ABS_PATH_MAX) return `Use at most ${ABS_PATH_MAX} characters`
  if (path.split('/').includes('..')) return 'Path may not contain ..'
  return null
}

/** A text that starts with a `${{…}}` reference. */
const LEADING_REFERENCE = new RegExp(`^${REFERENCE_RE.source}`)

/**
 * What is written around the `${{…}}` references of a path, to check before it resolves: each reference stands for a
 * name, and a leading one for the start of the path too (`${{global.ROOT}}/media` checks as `/x/media`).
 */
export function pathStandIn(path: string): string {
  const stand = path.replace(REFERENCE_RE, 'x')
  return LEADING_REFERENCE.test(path) ? `/${stand}` : stand
}

/**
 * absPathProblem for a path the settings hold (a mount's source or target), which may have `${{…}}` references: what
 * is written around them (pathStandIn). The path it resolves to is checked with absPathProblem when deploying.
 */
export function pathTemplateProblem(path: string): string | null {
  return absPathProblem(hasReferences(path) ? pathStandIn(path) : path)
}

/**
 * The path Docker uses, as it cleans them: `//srv/./media/` is `/srv/media`, without empty or `.` segments and
 * without a trailing slash; `/` stays. A `..` segment is kept as it is: a path with one has a problem
 * (absPathProblem) and is never cleaned to be used.
 */
export function cleanAbsPath(path: string): string {
  return `/${path
    .split('/')
    .filter((s) => s !== '' && s !== '.')
    .join('/')}`
}

/**
 * Whether the absolute path `path` is `folder` or a path inside it, both as Docker cleans them (cleanAbsPath):
 * `/srv/pg/base` is in `/srv/pg`, `/srv/pg-old` is not. What a host folder mount of a volume's folder is, for the
 * checks that a volume's delete makes (Engine.removeVolume) and the users the Volumes page lists.
 */
export function isInFolder(path: string, folder: string): boolean {
  const p = cleanAbsPath(path)
  const f = cleanAbsPath(folder)
  return p === f || p.startsWith(f === '/' ? '/' : `${f}/`)
}
