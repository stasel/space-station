import { ABS_PATH_MAX, absPathProblem, cleanAbsPath } from '@space-station/shared'
import { z } from 'zod'
import { DockerUnavailableError } from '#/app.ts'
import { dockerErrorMessage } from '#/docker/client.ts'
import { HostFoldersBusyError, listHostFolders } from '#/docker/host-folders.ts'
import { fail, protectedProcedure, router } from '../init.ts'

/**
 * A path on the server to look up: the rules of a mount's source (packages/shared paths.ts, which the browser checks
 * too), then cleaned (`/srv//media/` is `/srv/media`).
 */
const hostPathSchema = z
  .string()
  .max(ABS_PATH_MAX)
  .superRefine((path, ctx) => {
    const problem = absPathProblem(path)
    if (problem) ctx.addIssue({ code: 'custom', message: problem })
  })
  .transform(cleanAbsPath)

export const hostFoldersRouter = router({
  /**
   * The sub-folders of a folder on the server, as Docker sees it, for the host folder field's suggestions
   * (docker/host-folders.ts): read by a short-lived helper container that mounts it read-only, so Space station in a
   * container sees the server's folders, not its own. Says whether the path is a folder, missing (Docker creates a
   * missing host folder as root when a service mounts it; a lookup never does), a file, a folder it may not read, or
   * one Docker cannot mount. At most 500 names, sorted, with `truncated` when there are more. It changes nothing, so
   * it is not audited. Too many lookups at once are refused with TOO_MANY_REQUESTS, which the browser retries.
   */
  list: protectedProcedure.input(z.object({ path: hostPathSchema })).query(async ({ ctx, input }) => {
    try {
      return await listHostFolders(ctx.app, input.path)
    } catch (err) {
      // the procedure's middleware turns it into PRECONDITION_FAILED, as everywhere else
      if (err instanceof DockerUnavailableError) throw err
      if (err instanceof HostFoldersBusyError) fail(err.message, 'TOO_MANY_REQUESTS')
      fail(`Cannot list the folders of ${input.path}: ${dockerErrorMessage(err)}`)
    }
  }),
})
