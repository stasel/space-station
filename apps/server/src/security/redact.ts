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
