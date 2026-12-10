import { githubOwnerSchema, githubSourceSchema } from '@space-station/shared'
import { z } from 'zod'
import type { App } from '#/app.ts'
import { audit } from '#/db/audit.ts'
import {
  type GhRepo,
  GitHubError,
  getRepo,
  listBranches,
  listCommits,
  listOwnerRepos,
  listRepos,
  tokenUser,
} from '#/github/api.ts'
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
let repoCache: { at: number; key: string; repos: GhRepo[] } | null = null

/** How long an owner's repositories are reused, and for how many owners at most. */
export const OWNER_CACHE_MS = 5 * 60_000
export const OWNER_CACHE_MAX = 50

/**
 * Owners' repositories for the Repository field's suggestions. The field asks once per owner typed, and anonymous
 * calls are limited to 60 an hour, so the answers are kept: by owner (GitHub ignores case) and whether a token
 * asked, oldest first, so the oldest goes when the cache is full. Connecting or disconnecting a token clears it.
 */
const ownerCache = new Map<string, { at: number; repos: GhRepo[] }>()

function clearCaches(): void {
  repoCache = null
  ownerCache.clear()
}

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
      clearCaches()
      audit(ctx.app.db, { actor: ctx.user.username, action: 'github.connect', detail: login, ip: ctx.ip })
      ctx.app.bus.change({ kind: 'settings' })
      return { login }
    }),

  disconnect: protectedProcedure.mutation(({ ctx }) => {
    ctx.app.settings.set('githubToken', null)
    ctx.app.settings.set('githubLogin', null)
    clearCaches()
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

  /** The public repositories of a user or organisation, for suggestions once "owner/" is typed. */
  ownerRepos: protectedProcedure
    .input(z.object({ owner: githubOwnerSchema }))
    .query(async ({ ctx, input, signal }) => {
      const t = token(ctx.app)
      const key = `${input.owner.toLowerCase()}:${t ? 'token' : 'anonymous'}`
      const hit = ownerCache.get(key)
      if (hit && Date.now() - hit.at < OWNER_CACHE_MS) return hit.repos
      const repos = await call(() => listOwnerRepos(input.owner, t, signal))
      // set again, so it counts as the newest
      ownerCache.delete(key)
      ownerCache.set(key, { at: Date.now(), repos })
      for (const old of ownerCache.keys()) {
        if (ownerCache.size <= OWNER_CACHE_MAX) break
        ownerCache.delete(old)
      }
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
