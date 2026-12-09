export const REDACTED = '••••••'

/**
 * Replaces secret values (and their URL-encoded form) in log text and error messages.
 * Values shorter than 4 characters are skipped: they would mask ordinary words.
 */
export function createRedactor(secrets: Iterable<string>): (text: string) => string {
  const needles = new Set<string>()
  for (const s of secrets) {
    if (s.length < 4) continue
    needles.add(s)
    const enc = encodeURIComponent(s)
    if (enc !== s) needles.add(enc)
    // multi-line secrets (keys, certificates) also show up line by line
    for (const line of s.split('\n')) if (line.trim().length >= 12) needles.add(line.trim())
  }
  if (needles.size === 0) return (t) => t
  const sorted = [...needles].sort((a, b) => b.length - a.length)
  return (text: string) => {
    let out = text
    for (const n of sorted) if (out.includes(n)) out = out.split(n).join(REDACTED)
    return out
  }
}

/**
 * Hides what a URL in a message can carry for access: the password before the host, and the query string, where
 * registries put the signatures of their download links (e.g. `X-Amz-Signature`). Docker's pull errors quote the URLs
 * they failed on. The scheme, host and path stay, so the message still says what failed.
 */
export function redactUrls(text: string): string {
  return text.replace(
    /\b(https?:\/\/)(?:([^\s"'/?#@:]*):[^\s"'/?#@]*@)?([^\s"'?#]*)(\?[^\s"'#]*)?/gi,
    (_m, scheme: string, user: string | undefined, rest: string, query: string | undefined) =>
      `${scheme}${user === undefined ? '' : `${user}:${REDACTED}@`}${rest}${query ? `?${REDACTED}` : ''}`,
  )
}
