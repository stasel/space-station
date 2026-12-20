import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import type { Readable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { type App, DockerUnavailableError } from '#/app.ts'
import { sessionCredentials, validateSession } from '#/auth/sessions.ts'
import { dockerErrorMessage } from '#/docker/client.ts'
import { BackupRefusedError, openVolumeBackup } from '#/docker/volume-backup.ts'

const TOKEN_TTL_MS = 60_000

interface PendingDownload {
  /** The session that asked for it: only that session's cookie may download it. */
  tokenHash: string
  /** The volume's name, as mounts give it: its folder is what is downloaded. */
  volume: string
  filename: string
  expiresAt: number
}

/** Download links handed out by volumes.prepareBackup, per panel. In memory only: they live for a minute. */
const pendingByApp = new WeakMap<App, Map<string, PendingDownload>>()

/** The panel's pending downloads, with the expired ones dropped. */
function pendingDownloads(app: App): Map<string, PendingDownload> {
  let pending = pendingByApp.get(app)
  if (!pending) {
    pending = new Map()
    pendingByApp.set(app, pending)
  }
  const t = Date.now()
  for (const [token, d] of pending) if (d.expiresAt <= t) pending.delete(token)
  return pending
}

/** A single-use token for GET /api/volumes/backup/:token, valid for 60 s and only with the session that asked. */
export function createBackupToken(
  app: App,
  d: { tokenHash: string; volume: string; filename: string },
): string {
  const token = randomBytes(32).toString('base64url')
  pendingDownloads(app).set(token, { ...d, expiresAt: Date.now() + TOKEN_TTL_MS })
  return token
}

/**
 * GET /api/volumes/backup/:token streams a volume's folder as .tar.gz (docker/volume-backup.ts). A plain GET carries
 * the session cookie even when a page on another port of this host starts it (cookies are not isolated by port), so
 * it also takes a token, which only volumes.prepareBackup hands out: a POST that has to come from the panel's own
 * origin. A browser's download sends no session key (packages/shared/src/session.ts), so the token stands in for it:
 * only the panel's own pages were given it, in the answer to a request that did carry the key.
 */
export function registerBackupDownload(fastify: FastifyInstance, app: App): void {
  fastify.get<{ Params: { token: string } }>(
    '/api/volumes/backup/:token',
    // a HEAD request would use up the token and read the whole archive for nothing
    { exposeHeadRoute: false },
    async (req, reply) => {
      const pending = pendingDownloads(app)
      const download = pending.get(req.params.token)
      pending.delete(req.params.token)
      if (!download)
        return reply.code(404).send({ error: 'This download link has expired or was already used' })
      const user = validateSession(app.db, sessionCredentials(req.headers.cookie, undefined), {
        keyProven: true,
      })
      if (!user) return reply.code(401).send({ error: 'Sign in first' })
      if (user.tokenHash !== download.tokenHash)
        return reply.code(403).send({ error: 'This download link belongs to another session' })

      // The headers go out with the first byte; until then a failure can still be a clean JSON error.
      const gone = new AbortController()
      const onClose = () => gone.abort()
      if (reply.raw.destroyed) gone.abort()
      else reply.raw.once('close', onClose)
      let stream: Readable | null = null
      try {
        stream = await openVolumeBackup(app, download.volume)
        await once(stream, 'readable', { signal: gone.signal })
      } catch (err) {
        stream?.destroy()
        if (err instanceof BackupRefusedError) return reply.code(err.status).send({ error: err.message })
        if (err instanceof DockerUnavailableError)
          return reply.code(503).send({ error: `Docker is unavailable: ${err.message}` })
        if (!gone.signal.aborted) req.log.error({ err, volume: download.volume }, 'the volume backup failed')
        return reply.code(500).send({ error: `The backup failed: ${dockerErrorMessage(err)}` })
      } finally {
        reply.raw.off('close', onClose)
      }
      return reply
        .header('content-type', 'application/gzip')
        .header('content-disposition', `attachment; filename="${download.filename}"`)
        .header('cache-control', 'no-store')
        .send(stream)
    },
  )
}
