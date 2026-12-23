const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })

export function timeAgo(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return 'never'
  const diff = Math.round((ms - now) / 1000)
  const abs = Math.abs(diff)
  if (abs < 45) return diff <= 0 ? 'just now' : 'in a moment'
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute')
  if (abs < 86_400) return rtf.format(Math.round(diff / 3600), 'hour')
  if (abs < 30 * 86_400) return rtf.format(Math.round(diff / 86_400), 'day')
  return new Date(ms).toLocaleDateString()
}

export function dateTime(ms: number | null | undefined): string {
  if (!ms) return '–'
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

export function duration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return '–'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

/** "a", "a and b", "a, b and c". */
export function listText(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

const COUNT_UNITS = [
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'K'],
] as const

/**
 * A count in a few characters, for numbers that only need their size, like an image's pulls: 999 → "999",
 * 1234 → "1.2K", 10_000_000 → "10M". One decimal under 10 of a unit, where it still tells images apart, none above.
 * A count that rounds up to the next unit takes it (999_960 → "1M", not "1000K").
 */
export function compactCount(n: number): string {
  for (const [i, [size, unit]] of COUNT_UNITS.entries()) {
    if (n < size) continue
    const v = n / size
    const shown = v < 10 ? Math.round(v * 10) / 10 : Math.round(v)
    // 999_960 is 999.96K, which rounds to 1000K: the unit above says it in fewer characters
    const above = COUNT_UNITS[i - 1]
    if (above && shown >= 1000) return `${Math.round((n / above[0]) * 10) / 10}${above[1]}`
    return `${shown}${unit}`
  }
  return String(Math.round(n))
}
