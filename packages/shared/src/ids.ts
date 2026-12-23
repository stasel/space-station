import { z } from 'zod'

/** Slugs name projects, services, shared networks and volumes. They end up in container, network and DNS names. */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
export const SLUG_HINT = '1–32 lowercase letters, digits or dashes; no dash at the start or end'

export const slugSchema = z.string().regex(SLUG_RE, SLUG_HINT)

/**
 * Project slugs Space station keeps for itself: its own objects are named after its prefix (space-station-caddy,
 * space-station-edge, …), and p- and s- start the project and shared networks.
 */
export const RESERVED_PROJECT_SLUGS: ReadonlySet<string> = new Set(['space-station', 'p', 's'])

/**
 * Service slugs that would read as something else in a variable reference: ${{shared.KEY}} is a shared variable,
 * ${{global.KEY}} a server-wide one.
 */
export const RESERVED_SERVICE_SLUGS: ReadonlySet<string> = new Set(['shared', 'global'])

export const idSchema = z.string().regex(/^[A-Za-z0-9_-]{8,40}$/, 'Invalid id')

export function slugify(input: string, max = 32): string {
  return input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, max)
    .replace(/-+$/, '')
}

/** The `n`th name to try for `base`: itself, then `base-2`, `base-3`, …, shortened to stay a slug of at most 32 characters. */
export function numberedSlug(base: string, n: number): string {
  if (n < 2) return base
  const suffix = `-${n}`
  return `${base.slice(0, 32 - suffix.length).replace(/-+$/, '')}${suffix}`
}

/** `base`, or, when it is taken, the first free `base-2`, `base-3`, … (numberedSlug). */
export function uniqueSlug(base: string, taken: ReadonlySet<string>): string {
  let n = 1
  while (taken.has(numberedSlug(base, n))) n++
  return numberedSlug(base, n)
}

/**
 * A default volume name that no volume has (uniqueSlug). Volumes are the server's, so a default name (the New
 * service dialog's, a duplicate's new volumes) must not land on a volume another service, of any project, already
 * keeps its data in: two databases would share one folder.
 */
export function uniqueVolumeName(base: string, taken: ReadonlySet<string>): string {
  return uniqueSlug(base, taken)
}

/** Portable variable names. Names outside this pattern still work in Docker but get a warning in the UI. */
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
/** What the panel accepts at all: Docker allows almost anything, apps like Elasticsearch use dots (discovery.type). */
export const LOOSE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/
/** Longest variable name the panel stores. */
export const ENV_KEY_MAX = 255
/** Longest variable value, counted in characters of the plain text (stored values are sealed, and longer). */
export const VARIABLE_VALUE_MAX = 65_536
/** Would set an object's prototype instead of a property wherever variables are kept in plain objects. */
export const RESERVED_ENV_KEY = '__proto__'
export const envKeySchema = z
  .string()
  .max(ENV_KEY_MAX, `Use at most ${ENV_KEY_MAX} characters`)
  .regex(LOOSE_ENV_KEY_RE, 'Start with a letter or _, then letters, digits, _ . or -')
  .refine((k) => k !== RESERVED_ENV_KEY, `${RESERVED_ENV_KEY} is a reserved name`)

/** One DNS label, e.g. the "app" in app.example.com. */
export const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
export const DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/
export const DOMAIN_HINT = 'Enter a domain like example.com'
export const domainNameSchema = z.string().trim().toLowerCase().regex(DOMAIN_RE, DOMAIN_HINT)

const ipv4 = z.ipv4()
const ipv6 = z.ipv6()
const isIp = (s: string) => ipv4.safeParse(s).success || ipv6.safeParse(s.replace(/^\[(.*)\]$/, '$1')).success

/**
 * Why `input` is not a domain DOMAIN_RE accepts, in words for the person typing it; null exactly when DOMAIN_RE
 * matches. Like the regex, it takes the input as it is: domainNameSchema trims and lowercases first.
 */
export function domainNameProblem(input: string): string | null {
  if (DOMAIN_RE.test(input)) return null
  if (input === '') return DOMAIN_HINT
  if (isIp(input)) return 'Enter a domain name, not an IP address'
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) return 'Leave out the scheme (https://): only the domain'
  if (/\s/.test(input)) return 'Remove the spaces'
  if (/[/?#]/.test(input)) return 'Leave out the path: only the domain'
  if (/^[^:]*:\d+$/.test(input)) return 'Leave out the port: the proxy serves domains on ports 80 and 443'
  if (input.startsWith('*.'))
    return 'Leave out "*.": the wildcard certificate covers the subdomains by itself'
  if (/[A-Z]/.test(input)) return 'Use lowercase letters'
  if (/\P{ASCII}/u.test(input)) return 'Write an international domain in its xn-- form'
  if (/[^a-z0-9.-]/.test(input)) return 'Use only letters a–z, digits, dashes and dots'
  if (input.endsWith('.')) return 'Remove the dot at the end'
  if (input.startsWith('.')) return 'Remove the dot at the start'
  if (!input.includes('.')) return 'Use a domain with at least one dot, like dev.localhost or example.com'
  if (input.includes('..')) return 'Remove the extra dot'
  const labels = input.split('.')
  if (labels.some((l) => l.length > 63)) return 'Each part between dots can be at most 63 characters'
  if (input.length > 253) return 'Use at most 253 characters'
  if (labels.some((l) => l.startsWith('-') || l.endsWith('-')))
    return 'A part between dots cannot start or end with a dash'
  const tld = labels.at(-1) ?? ''
  if (!/^[a-z]/.test(tld)) return 'The last part (like com or localhost) must start with a letter'
  if (tld.length < 2) return 'The last part (like com or localhost) needs at least two characters'
  return DOMAIN_HINT
}

/** "@" is the bare domain itself. */
export const APEX = '@'
export const subdomainSchema = z.union([
  z.literal(APEX),
  z.string().regex(LABEL_RE, 'One DNS label: letters, digits and dashes'),
])

/**
 * Why a subdomain field's value is not one subdomainSchema takes, in words for the person typing it, or null. Both
 * subdomain fields show it (a service's HTTP addresses, Space station's own address), so neither turns red without
 * saying why. An empty field is only flagged once it was left (`touched`).
 */
export function subdomainProblem(subdomain: string, touched: boolean): string | null {
  if (subdomain === '') return touched ? 'Enter a subdomain, or @ for the domain itself' : null
  if (subdomain !== APEX && !LABEL_RE.test(subdomain))
    return 'One DNS label (letters, digits, dashes), or @ for the domain itself'
  return null
}

export function hostnameFor(subdomain: string, domain: string): string {
  return subdomain === APEX ? domain : `${subdomain}.${domain}`
}
