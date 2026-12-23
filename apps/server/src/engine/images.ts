import { normalizeImageRef, splitImageRef } from '@space-station/shared'
import type Docker from 'dockerode'
import { dockerErrorMessage, isNotFound } from '#/docker/client.ts'
import { canonicalRef } from '#/docker/hub.ts'
import { redactUrls } from '#/security/redact.ts'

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

/** Whether the config of an image, or of a container made from it, has a HEALTHCHECK (`HEALTHCHECK NONE` is none). */
export function hasHealthcheck(
  config: { Healthcheck?: { Test?: string[] } | null } | null | undefined,
): boolean {
  const test = config?.Healthcheck?.Test
  return !!test?.length && test[0] !== 'NONE'
}

export async function inspectImage(docker: Docker, ref: string): Promise<ImageInfo | null> {
  try {
    const i = await docker.getImage(ref).inspect()
    // as Docker lists it: the image may be known under other repositories too, each with a digest of its own
    const repo = splitImageRef(canonicalRef(ref)).repository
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
      hasHealthcheck: hasHealthcheck(cfg),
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

/** A layer of an image being pulled, as Docker last reported it: what a progress bar is made of. */
export interface PullLayer {
  id: string
  /** Docker's words, e.g. "Waiting", "Downloading", "Extracting", "Pull complete", "Already exists". */
  status: string
  /** Bytes done in the current step (downloading or extracting), when Docker says. */
  current: number | null
  /** The layer's size in bytes once Docker has said it, kept through the later steps. */
  total: number | null
}

export interface PullOptions {
  /** Readable lines, for a deploy log: one per layer state change, not every byte tick. */
  onLine?: (line: string) => void
  /** Every progress event of a layer, for a progress bar. */
  onLayer?: (layer: PullLayer) => void
  /** Aborting it ends the request to Docker (which stops the pull) and rejects with "Cancelled". */
  signal?: AbortSignal
}

/**
 * Pulls an image and reports progress, as lines and per layer. Rejects with the registry's error message (e.g.
 * "manifest unknown"), with what a URL in it may carry for access hidden (`redactUrls`).
 */
export function pullImage(docker: Docker, ref: string, opts: PullOptions = {}): Promise<void> {
  const { onLine = () => {}, onLayer, signal } = opts
  const full = normalizeImageRef(ref)
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Cancelled'))
    // the signal also ends the request itself, while Docker has not answered yet (a registry that hangs); an
    // undefined option would still reach Docker's query string
    const options = signal ? { abortSignal: signal } : {}
    docker.pull(full, options, (err: Error | null, stream: NodeJS.ReadableStream | undefined) => {
      const destroy = () => (stream as unknown as { destroy?: () => void } | undefined)?.destroy?.()
      if (signal?.aborted) {
        destroy()
        return reject(new Error('Cancelled'))
      }
      if (err || !stream) return reject(new Error(redactUrls(dockerErrorMessage(err))))
      const lastStatus = new Map<string, string>()
      const layers = new Map<string, PullLayer>()
      let lastPercentLog = 0
      const onAbort = () => {
        destroy()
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
              new Error(
                redactUrls(failed?.errorDetail?.message ?? failed?.error ?? dockerErrorMessage(finalErr)),
              ),
            )
          resolve()
        },
        (e: PullEvent) => {
          if (e.error) return
          const status = e.status ?? ''
          // "Pulling from library/nginx" names the tag as its id: no layer
          if (!e.id || status.startsWith('Pulling from')) {
            if (status) onLine(e.id ? `${e.id}: ${status}` : status)
            return
          }
          if (onLayer) {
            const d = e.progressDetail
            const layer: PullLayer = {
              id: e.id,
              status,
              current: d?.current ?? null,
              total: d?.total ?? layers.get(e.id)?.total ?? null,
            }
            layers.set(e.id, layer)
            onLayer({ ...layer })
          }
          if (status === 'Downloading' || status === 'Extracting') {
            const now = Date.now()
            if (lastStatus.get(e.id) !== status || now - lastPercentLog > 3000) {
              const d = e.progressDetail
              const pct = d?.total ? ` ${Math.floor(((d.current ?? 0) / d.total) * 100)}%` : ''
              onLine(`${e.id}: ${status}${pct}`)
              lastPercentLog = now
              lastStatus.set(e.id, status)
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

/** Why `pullOrLocal` has no image: the pull failed with no local copy, was cancelled, or left no image behind. */
export class PullError extends Error {
  readonly kind: 'failed' | 'cancelled' | 'missing'

  constructor(message: string, kind: PullError['kind']) {
    super(message)
    this.name = 'PullError'
    this.kind = kind
  }
}

export interface PulledImage {
  info: ImageInfo
  /** The registry's message when the pull failed and the copy Docker already had is used instead; else null. */
  fallback: string | null
  /**
   * The pull brought an image Docker did not have under this reference (none before, or another one). False for a
   * fallback, and for a pull that found the image up to date: an image someone pulled for other work stays theirs,
   * and the cleanup never counts it among those Space station pulled.
   */
  fetched: boolean
}

/**
 * The pull rule of deploys and of the New service dialog: pull the image; when that fails (the registry is down or
 * rate limited, or the tag was only ever built on this server), use the copy Docker already has, with the registry's
 * message as `fallback`. A cancelled pull never falls back. Without a local copy it fails (PullError 'failed') with
 * the registry's message. `fetched` tells a pull that brought an image from one that found it up to date. An update
 * takes a fallback only when it is the image it is for (the engine's #resolveImage).
 */
export async function pullOrLocal(docker: Docker, ref: string, opts: PullOptions = {}): Promise<PulledImage> {
  const full = normalizeImageRef(ref)
  // what the reference named before: a pull that leaves it on the same image fetched nothing
  const before = await inspectImage(docker, full)
  try {
    await pullImage(docker, full, opts)
  } catch (err) {
    const message = (err as Error).message
    if (opts.signal?.aborted) throw new PullError(message, 'cancelled')
    const local = await inspectImage(docker, full)
    if (!local) throw new PullError(message, 'failed')
    return { info: local, fallback: message, fetched: false }
  }
  const info = await inspectImage(docker, full)
  if (!info) throw new PullError(`Image ${full} is missing after the pull`, 'missing')
  return { info, fallback: null, fetched: before?.id !== info.id }
}

/** Pulls only when the image is not present locally. */
export async function ensureImage(
  docker: Docker,
  ref: string,
  onLine: (line: string) => void = () => {},
): Promise<ImageInfo> {
  const existing = await inspectImage(docker, normalizeImageRef(ref))
  if (existing) return existing
  await pullImage(docker, ref, { onLine })
  const info = await inspectImage(docker, normalizeImageRef(ref))
  if (!info) throw new Error(`Image ${ref} is missing after the pull`)
  return info
}
