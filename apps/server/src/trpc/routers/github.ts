import { githubSourceSchema } from '@space-station/shared'
import { z } from 'zod'
import type { App } from '#/app.ts'
import { audit } from '#/db/audit.ts'
import { GitHubError, getRepo, listBranches, listCommits, listRepos, tokenUser } from '#/github/api.ts'
import { lsRemoteHeads } from '#/github/git.ts'
import { fail, protectedProcedure, router } from '../init.ts'

const repoSchema = githubSourceSchema.shape.repo
const branchSchema = githubSourceSchema.shape.branch

function token(app: App): string | null {
  const sealed = app.settings.get('githubToken')
  return sealed ? app.box.open(sealed) : null
}

/** GitHub errors become readable messages for the browser. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof GitHubError) fail(err.message, err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')
    throw err
  }
}

/** The repository list changes rarely; it is fetched at most once a minute. */
let repoCache: { at: number; key: string; repos: Awaited<ReturnType<typeof listRepos>> } | null = null

export const githubRouter = router({
  status: protectedProcedure.query(({ ctx }) => ({
    connected: ctx.app.settings.get('githubToken') !== null,
    login: ctx.app.settings.get('githubLogin'),
  })),

  /** Stores a fine-grained token (Contents: read, Metadata: read) after checking it with GitHub. */
  connect: protectedProcedure
    .input(z.object({ token: z.string().trim().min(20, 'Paste the whole token').max(400) }))
    .mutation(async ({ ctx, input, signal }) => {
      const { login } = await call(() => tokenUser(input.token, signal))
      ctx.app.settings.set('githubToken', ctx.app.box.seal(input.token))
      ctx.app.settings.set('githubLogin', login)
      repoCache = null
      audit(ctx.app.db, { actor: ctx.user.username, action: 'github.connect', detail: login, ip: ctx.ip })
      ctx.app.bus.change({ kind: 'settings' })
      return { login }
    }),

  disconnect: protectedProcedure.mutation(({ ctx }) => {
    ctx.app.settings.set('githubToken', null)
    ctx.app.settings.set('githubLogin', null)
    repoCache = null
    audit(ctx.app.db, { actor: ctx.user.username, action: 'github.disconnect', ip: ctx.ip })
    ctx.app.bus.change({ kind: 'settings' })
    return { ok: true }
  }),

  repos: protectedProcedure.query(async ({ ctx, signal }) => {
    const t = token(ctx.app)
    if (!t) return []
    const key = ctx.app.settings.get('githubLogin') ?? ''
    if (repoCache && repoCache.key === key && Date.now() - repoCache.at < 60_000) return repoCache.repos
    const repos = await call(() => listRepos(t, signal))
    repoCache = { at: Date.now(), key, repos }
    return repos
  }),

  repo: protectedProcedure
    .input(z.object({ repo: repoSchema }))
    .query(({ ctx, input, signal }) => call(() => getRepo(input.repo, token(ctx.app), signal))),

  /** Branches through the API, or straight from git when the API is unavailable (rate limit, no token). */
  branches: protectedProcedure.input(z.object({ repo: repoSchema })).query(async ({ ctx, input, signal }) => {
    const t = token(ctx.app)
    try {
      return await listBranches(input.repo, t, signal)
    } catch (err) {
      try {
        return await lsRemoteHeads(input.repo, t, signal)
      } catch {
        if (err instanceof GitHubError) fail(err.message, err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')
        throw err
      }
    }
  }),

  commits: protectedProcedure
    .input(z.object({ repo: repoSchema, branch: branchSchema }))
    .query(({ ctx, input, signal }) =>
      call(() => listCommits(input.repo, input.branch, token(ctx.app), signal)),
    ),
})
