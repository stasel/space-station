/**
 * The Domains page's certificate modes and the rules of its DNS key fields: which mode needs a key, when the key form
 * can be sent, and which key the domain dialogs' key select shows. Pure, so the unit tests import it (no imports from
 * the web app).
 */

/** The server's `domains` certificate modes (`certModeSchema` in apps/server/src/trpc/routers/domains.ts). */
export type CertMode = 'dns01' | 'internal' | 'http'

export interface CertModeInfo {
  value: CertMode
  label: string
  hint: string
  /** Proves the domain through a DNS provider's API, so the domain needs one of the saved DNS keys. */
  needsKey: boolean
}

export const CERT_MODES: readonly CertModeInfo[] = [
  {
    value: 'dns01',
    label: "Let's Encrypt via DNS (recommended)",
    hint: 'One wildcard certificate per domain, proven through your DNS provider. Works on a LAN-only server; subdomains never appear in public certificate logs.',
    needsKey: true,
  },
  {
    value: 'internal',
    label: 'Local certificate authority',
    hint: "Caddy's own CA. Browsers warn until you trust its root certificate. For LAN-only or test domains.",
    needsKey: false,
  },
  { value: 'http', label: 'Plain HTTP', hint: 'No TLS at all. Only for trusted networks.', needsKey: false },
]

export function certModeNeedsKey(mode: CertMode): boolean {
  return CERT_MODES.find((m) => m.value === mode)?.needsKey ?? false
}

/**
 * Whether the key form can be sent: a label, and a whole token for a new key. Rotating an existing key's token is
 * optional (empty keeps the current one); the server checks a new one's length too.
 */
export function keyFormReady(form: { label: string; token: string; editing: boolean }): boolean {
  if (!form.label.trim()) return false
  return form.editing || form.token.trim().length >= 10
}

/**
 * The key a domain dialog's select shows, given the ids in the keys list as it is rendered now: a key just saved
 * from the dialog once the list has it, else the current choice while it is still in the list (another tab may have
 * deleted it), else the first key, or none. A saved key that the list does not have yet is never chosen: the select
 * would show an empty value, and the check that the choice exists would replace it with the first key.
 */
export function pickKey(ids: readonly string[], current: string, saved: string | null): string {
  if (saved && ids.includes(saved)) return saved
  if (ids.includes(current)) return current
  return ids[0] ?? ''
}
