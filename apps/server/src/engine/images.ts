import { normalizeImageRef } from '@space-station/shared'
import type Docker from 'dockerode'
import { dockerErrorMessage, isNotFound } from '#/docker/client.ts'

export interface ImageInfo {
  id: string
  repoDigest: string | null
  exposedPorts: { port: number; protocol: 'tcp' | 'udp' }[]
  hasHealthcheck: boolean
  user: string
  entrypoint: string[] | null
  cmd: string[] | null
  volumes: string[]
}

export async function inspectImage(docker: Docker, ref: string): Promise<ImageInfo | null> {
  try {
    const i = await docker.getImage(ref).inspect()
    const repo =
      normalizeImageRef(ref)
        .split('@')[0]
        ?.replace(/:[^/:]+$/, '') ?? ''
    const digests = (i.RepoDigests ?? []) as string[]
    const cfg = (i.Config ?? {}) as {
      ExposedPorts?: Record<string, object> | null
      Healthcheck?: { Test?: string[] } | null
      User?: string
      Entrypoint?: string[] | null
      Cmd?: string[] | null
      Volumes?: Record<string, object> | null
    }
    return {
      id: i.Id,
      repoDigest: digests.find((d) => d.startsWith(`${repo}@`)) ?? digests[0] ?? null,
      exposedPorts: Object.keys(cfg.ExposedPorts ?? {}).map((k) => {
        const [port, proto] = k.split('/')
        return { port: Number(port), protocol: proto === 'udp' ? 'udp' : 'tcp' }
      }),
      hasHealthcheck: !!cfg.Healthcheck?.Test?.length && cfg.Healthcheck.Test[0] !== 'NONE',
      user: cfg.User ?? '',
      entrypoint: cfg.Entrypoint ?? null,
      cmd: cfg.Cmd ?? null,
      volumes: Object.keys(cfg.Volumes ?? {}),
    }
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
}

interface PullEvent {
  status?: string
  id?: string
  progress?: string
  progressDetail?: { current?: number; total?: number }
  error?: string
  errorDetail?: { message?: string }
}

/**
 * Pulls an image and reports progress as readable lines: one per layer state change, not every byte tick.
 * Rejects with the registry's error message (e.g. "manifest unknown").
 */
export function pullImage(
  docker: Docker,
  ref: string,
  onLine: (line: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const full = normalizeImageRef(ref)
  return new Promise((resolve, reject) => {
    docker.pull(full, {}, (err: Error | null, stream: NodeJS.ReadableStream | undefined) => {
      if (err || !stream) return reject(new Error(dockerErrorMessage(err)))
      const lastStatus = new Map<string, string>()
      let lastPercentLog = 0
      const onAbort = () => {
        ;(stream as unknown as { destroy?: () => void }).destroy?.()
        reject(new Error('Cancelled'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      docker.modem.followProgress(
        stream,
        (finalErr: Error | null, output: PullEvent[]) => {
          signal?.removeEventListener('abort', onAbort)
          const failed = output?.find((e) => e.error)
          if (finalErr || failed)
            return reject(
              new Error(failed?.errorDetail?.message ?? failed?.error ?? dockerErrorMessage(finalErr)),
            )
          resolve()
        },
        (e: PullEvent) => {
          if (e.error) return
          const status = e.status ?? ''
          if (!e.id || status.startsWith('Pulling from')) {
            if (status) onLine(e.id ? `${e.id}: ${status}` : status)
            return
          }
          if (status === 'Downloading' || status === 'Extracting') {
            const now = Date.now()
            const key = `${e.id}:${status}`
            if (lastStatus.get(e.id) !== status || now - lastPercentLog > 3000) {
              const d = e.progressDetail
              const pct = d?.total ? ` ${Math.floor(((d.current ?? 0) / d.total) * 100)}%` : ''
              onLine(`${e.id}: ${status}${pct}`)
              lastPercentLog = now
              lastStatus.set(e.id, status)
              void key
            }
            return
          }
          if (lastStatus.get(e.id) !== status) {
            lastStatus.set(e.id, status)
            onLine(`${e.id}: ${status}`)
          }
        },
      )
    })
  })
}

/** Pulls only when the image is not present locally. */
export async function ensureImage(
  docker: Docker,
  ref: string,
  onLine: (line: string) => void = () => {},
): Promise<ImageInfo> {
  const existing = await inspectImage(docker, normalizeImageRef(ref))
  if (existing) return existing
  await pullImage(docker, ref, onLine)
  const info = await inspectImage(docker, normalizeImageRef(ref))
  if (!info) throw new Error(`Image ${ref} is missing after the pull`)
  return info
}
