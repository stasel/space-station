/** JSON with sorted object keys, so equal values always serialize the same way. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) out[key] = sortKeys((value as Record<string, unknown>)[key])
    return out
  }
  return value
}

export function deepEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b)
}

export function formatBytes(bytes: number | null | undefined, digits = 1): string {
  if (bytes == null || !Number.isFinite(bytes)) return '–'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes
  let u = 0
  while (Math.abs(v) >= 1024 && u < units.length - 1) {
    v /= 1024
    u++
  }
  return `${v.toFixed(u === 0 ? 0 : digits)} ${units[u]}`
}

export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : ''
}

/** Docker Hub style refs: "nginx" → "nginx:latest"; refs with a tag or digest stay as they are. */
export function normalizeImageRef(ref: string): string {
  const trimmed = ref.trim()
  if (trimmed.includes('@')) return trimmed
  const lastSlash = trimmed.lastIndexOf('/')
  const lastColon = trimmed.lastIndexOf(':')
  return lastColon > lastSlash ? trimmed : `${trimmed}:latest`
}

/** An image tag, as Docker's reference grammar allows it. */
export const IMAGE_TAG_RE = /^\w[\w.-]{0,127}$/

/** "ghcr.io/org/app:1.2" → { repository: "ghcr.io/org/app", tag: "1.2" } */
export function splitImageRef(ref: string): {
  repository: string
  tag: string | null
  digest: string | null
} {
  const [nameAndTag = '', digest = null] = ref.split('@') as [string, string | undefined]
  const lastSlash = nameAndTag.lastIndexOf('/')
  const lastColon = nameAndTag.lastIndexOf(':')
  if (lastColon > lastSlash)
    return {
      repository: nameAndTag.slice(0, lastColon),
      tag: nameAndTag.slice(lastColon + 1),
      digest: digest ?? null,
    }
  return { repository: nameAndTag, tag: null, digest: digest ?? null }
}
