import { X509Certificate } from 'node:crypto'

/** A certificate file from Caddy's storage (/data/caddy/certificates/<issuer>/<name>/<name>.crt). */
export interface StoredCert {
  path: string
  /** Storage folder of the issuer: `local` for the internal CA, e.g. acme-v02.api.letsencrypt.org-directory. */
  issuerKey: string
  names: string[]
  notAfter: number
  issuer: string
}

const SAFE_REPLACE: Record<string, string> = { ' ': '_', '+': '_plus_', '*': 'wildcard_', ':': '-', '..': '' }

/**
 * certmagic's storage name (KeyBuilder.Safe) for a certificate name or an issuer key: `*.example.com` →
 * `wildcard_.example.com`, `ca.internal:9000-directory` → `ca.internal-9000-directory`.
 */
export function storageName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/ |\+|\*|:|\.\./g, (m) => SAFE_REPLACE[m] ?? '')
    .replace(/[^\w@.-]/g, '')
}

export function parseStoredCert(path: string, pem: string): StoredCert | null {
  try {
    const x = new X509Certificate(pem)
    const names = (x.subjectAltName ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.startsWith('DNS:'))
      .map((s) => s.slice(4).toLowerCase())
    const issuerKey = path.split('/certificates/')[1]?.split('/')[0] ?? ''
    const notAfter = x.validToDate?.getTime() ?? Date.parse(x.validTo)
    const issuer = x.issuer.split('\n').find((l) => l.startsWith('O=') || l.startsWith('CN=')) ?? x.issuer
    return { path, issuerKey, names, notAfter, issuer: issuer.replace(/^(O|CN)=/, '') }
  } catch {
    return null
  }
}

/** The newest certificate for a name (`*.example.com`, or the bare `example.com`) from the given issuer, or null. */
export function certFor(certs: StoredCert[], name: string, issuerKey: string): StoredCert | null {
  const want = name.toLowerCase()
  return (
    certs
      .filter((c) => c.issuerKey === issuerKey && c.names.includes(want))
      .sort((a, b) => b.notAfter - a.notAfter)[0] ?? null
  )
}

interface CaddyLogEntry {
  level?: string
  ts?: number
  logger?: string
  msg?: string
  error?: string
  identifier?: string
}

/** What certmagic logs when it got a certificate: the first one, or a renewal. Either replaces an earlier error. */
const SUCCESS = new Set(['certificate obtained successfully', 'certificate renewed successfully'])

/** The latest error of each certificate name that no success replaced yet, the most recent last. */
export type OpenCertErrors = Map<string, { at: number; message: string }>

/**
 * The latest certificate error Caddy logged for these names (e.g. `*.example.com` and `example.com`) that no later
 * success for the same name replaced, ignoring lines logged before `since` (ms): from before the domain or its DNS
 * key last changed. Caddy logs JSON lines such as {"level":"error","logger":"tls.obtain","msg":"could not get
 * certificate from issuer","identifier":"*.example.com","error":"…"}, or "will retry" with "[*.example.com] Renew: …"
 * in its error.
 * The lines are only the end of the log, so `open` carries the errors from one call to the next (with the same
 * `since`): one whose line newer lines have pushed out still counts until a success. It loses the names no longer
 * asked for.
 */
export function certErrorFrom(
  lines: string[],
  names: string[],
  since = 0,
  open: OpenCertErrors = new Map(),
): { at: number; message: string } | null {
  const wanted = names.map((n) => n.toLowerCase())
  for (const name of open.keys()) if (!wanted.includes(name)) open.delete(name)
  for (const line of lines) {
    if (!line.startsWith('{')) continue
    let e: CaddyLogEntry
    try {
      e = JSON.parse(line) as CaddyLogEntry
    } catch {
      continue
    }
    if (!e.logger?.startsWith('tls')) continue
    const at = Math.round((e.ts ?? 0) * 1000)
    if (at < since) continue
    const id = e.identifier?.toLowerCase()
    const name = id && wanted.includes(id) ? id : wanted.find((n) => e.error?.includes(`[${n}]`))
    if (!name) continue
    if (e.msg && SUCCESS.has(e.msg)) open.delete(name)
    else if (e.level === 'error') {
      const detail = e.error ?? ''
      const message = detail ? `${e.msg ?? 'error'}: ${detail}` : (e.msg ?? 'error')
      // the latest last, so it is the one reported
      open.delete(name)
      open.set(name, { at, message: message.slice(0, 800) })
    }
  }
  return [...open.values()].at(-1) ?? null
}

/** The useful line of a failed `caddy validate` / `caddy reload` / start, without the JSON info logs around it. */
export function caddyErrorText(output: string): string {
  const lines = output
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const error = lines.find((l) => l.startsWith('Error:'))
  if (error) return error.replace(/^Error:\s*/, '').slice(0, 800)
  for (const l of [...lines].reverse()) {
    if (!l.startsWith('{')) return l.slice(0, 800)
    try {
      const e = JSON.parse(l) as CaddyLogEntry
      if (e.level === 'error' || e.level === 'fatal')
        return `${e.msg ?? ''}${e.error ? `: ${e.error}` : ''}`.slice(0, 800)
    } catch {
      // not JSON after all
    }
  }
  return lines.at(-1)?.slice(0, 800) ?? 'unknown error'
}
