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
  return (text: string) => {
    // each is looked for in the text as it came: replaced one after the other, one that overlaps the next would leave
    // the rest of that readable
    const found: [from: number, to: number][] = []
    for (const n of needles)
      for (let at = text.indexOf(n); at !== -1; at = text.indexOf(n, at + 1)) found.push([at, at + n.length])
    let out = ''
    let end = 0
    for (const [from, to] of found.sort((a, b) => a[0] - b[0])) {
      if (from >= end) out += text.slice(end, from) + REDACTED
      end = Math.max(end, to)
    }
    return out + text.slice(end)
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
