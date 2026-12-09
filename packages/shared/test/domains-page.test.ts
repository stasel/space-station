import { describe, expect, it } from 'vitest'
import {
  DOMAIN_HINT,
  DOMAIN_RE,
  domainNameProblem,
  domainNameSchema,
  subdomainProblem,
  subdomainSchema,
} from '../src/index.ts'

const label63 = 'a'.repeat(63)
// the longest name DOMAIN_RE takes (253 characters), and one character more
const longest = `${label63}.${label63}.${label63}.${'a'.repeat(58)}.io`
const tooLong = `${label63}.${label63}.${label63}.${'a'.repeat(59)}.io`

const valid = [
  'example.com',
  'dev.localhost',
  'a.co',
  'sub.example.co.uk',
  'xn--bcher-kva.de',
  '1password.com',
  'my-app.example.com',
  `${label63}.com`,
  `example.${'b'.repeat(63)}`,
  longest,
]

const problems: [input: string, message: string][] = [
  ['', DOMAIN_HINT],
  ['localhost', 'Use a domain with at least one dot, like dev.localhost or example.com'],
  ['com', 'Use a domain with at least one dot, like dev.localhost or example.com'],
  ['https://example.com', 'Leave out the scheme (https://): only the domain'],
  ['http://example.com/app', 'Leave out the scheme (https://): only the domain'],
  ['example.com/app', 'Leave out the path: only the domain'],
  ['example.com?x=1', 'Leave out the path: only the domain'],
  ['example.com:8443', 'Leave out the port: the proxy serves domains on ports 80 and 443'],
  ['my domain.com', 'Remove the spaces'],
  [' example.com', 'Remove the spaces'],
  ['example.com.', 'Remove the dot at the end'],
  ['.example.com', 'Remove the dot at the start'],
  ['example..com', 'Remove the extra dot'],
  ['Example.com', 'Use lowercase letters'],
  ['*.example.com', 'Leave out "*.": the wildcard certificate covers the subdomains by itself'],
  ['bücher.de', 'Write an international domain in its xn-- form'],
  ['my_app.example.com', 'Use only letters a–z, digits, dashes and dots'],
  [`${'a'.repeat(64)}.com`, 'Each part between dots can be at most 63 characters'],
  [tooLong, 'Use at most 253 characters'],
  ['-app.example.com', 'A part between dots cannot start or end with a dash'],
  ['app-.example.com', 'A part between dots cannot start or end with a dash'],
  ['example.com-', 'A part between dots cannot start or end with a dash'],
  ['192.168.1.10', 'Enter a domain name, not an IP address'],
  ['[::1]', 'Enter a domain name, not an IP address'],
  ['fe80::1', 'Enter a domain name, not an IP address'],
  ['example.123', 'The last part (like com or localhost) must start with a letter'],
  ['example.c', 'The last part (like com or localhost) needs at least two characters'],
]

describe('domainNameProblem', () => {
  it('accepts valid domains', () => {
    expect([longest.length, tooLong.length]).toEqual([253, 254])
    for (const d of valid) expect(domainNameProblem(d), d).toBeNull()
  })

  it.each(problems)('explains %j', (input, message) => {
    expect(domainNameProblem(input)).toBe(message)
  })

  it('agrees with DOMAIN_RE on every sample', () => {
    for (const s of [...valid, ...problems.map(([input]) => input)])
      expect(domainNameProblem(s) === null, s).toBe(DOMAIN_RE.test(s))
  })

  it('agrees with domainNameSchema on what the schema keeps after trimming and lowercasing', () => {
    for (const s of [...valid, ...problems.map(([input]) => input), ' Example.COM ']) {
      const parsed = domainNameSchema.safeParse(s)
      expect(parsed.success, s).toBe(domainNameProblem(s.trim().toLowerCase()) === null)
      if (!parsed.success) expect(parsed.error.issues[0]?.message).toBe(DOMAIN_HINT)
    }
  })
})

describe('subdomainProblem', () => {
  it('says why a subdomain field is refused, and nothing for one the schema takes', () => {
    for (const sub of ['station', '@', 'my-app', 'a1', label63]) {
      expect(subdomainProblem(sub, true), sub).toBeNull()
      expect(subdomainSchema.safeParse(sub).success, sub).toBe(true)
    }
    for (const sub of ['my_station', 'station.lab', '-a', 'a-', 'a'.repeat(64), '@@']) {
      expect(subdomainProblem(sub, false), sub).toBe(
        'One DNS label (letters, digits, dashes), or @ for the domain itself',
      )
      expect(subdomainSchema.safeParse(sub).success, sub).toBe(false)
    }
  })

  it('flags an empty field only once it was left', () => {
    expect(subdomainProblem('', false)).toBeNull()
    expect(subdomainProblem('', true)).toBe('Enter a subdomain, or @ for the domain itself')
  })
})
