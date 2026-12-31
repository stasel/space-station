export const REDACTED = '••••••'

/** A word or a number by itself, as long as those are. */
const WORD = /^(?:[A-Za-z]?[a-z]{0,13}|[A-Z]{0,14}|\d{0,6})$/
/** What else a name is made of: small letters and digits (`disk1`), or words joined by their capitals (`sendMessage`). */
const NAME = /^(?:[a-z\d]{0,15}|[A-Z]?[a-z]{2,13}(?:[A-Z][a-z]{2,13})+)$/
/** `${{db.PASSWORD}}`: where a secret is, not what it is. An error names one that does not resolve. */
const REFERENCE = /^\$\{\{[^{}]*\}\}$/

/**
 * How programs write a secret: as it is; percent-encoded, where most encode !'()* too, and some a space as `+`; and
 * escaped as in JSON, which is how Go quotes as well (Docker's errors), and which Go does with & < > too and PHP with /.
 */
function forms(secret: string): string[] {
  const hex = (c: string) => c.charCodeAt(0).toString(16)
  const url = encodeURIComponent(secret)
  const strict = url.replace(/[!'()*]/g, (c) => `%${hex(c).toUpperCase()}`)
  const json = JSON.stringify(secret).slice(1, -1)
  return [
    secret,
    url,
    strict,
    strict.replaceAll('%20', '+'),
    json,
    json.replace(/[&<>]/g, (c) => `\\u00${hex(c)}`),
    json.replaceAll('/', '\\/'),
    // multi-line secrets (keys, certificates) also show up line by line
    ...secret
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length >= 12),
  ]
}

/**
 * What shows up of a secret without the rest of it: the password in an address, which programs print with another scheme
 * or a port added; and the pieces between the characters an address is cut at. A program takes a piece of a password
 * that was not encoded for the port or the host (`invalid port ":Qm7vT2" after host`), and prints the key of a webhook
 * apart from its host. Only what reads as random: a word, or the name of a host, a folder or a user, would be hidden
 * wherever it stands, and can be the reason itself. Text, JSON and what still has a reference in it have no such parts.
 */
function parts(secret: string): string[] {
  if (/[\s"']|\$\{\{/.test(secret)) return []
  // until the `@` before the path, and until the last one, as a password can have a slash in it
  const passwords = [/:\/\/[^/?#:]*:([^/?#]+)@/, /:\/\/[^/?#:]*:(.+)@/]
    .flatMap((login) => login.exec(secret)?.[1] ?? [])
    .filter((password) => !WORD.test(password))
    // the user or the database is called the same
    .filter((password) => secret.indexOf(password) === secret.lastIndexOf(password))
  const pieces = secret
    .split(/[/?#@&=:]/)
    .filter((piece) => piece.length > 4)
    .filter((piece) => piece.split(/[._-]+/).some((word) => !WORD.test(word) && !NAME.test(word)))
  return [...passwords, ...pieces]
}

/**
 * Replaces secret values in log text and error messages, and what programs make of them (forms, parts). Values shorter
 * than 4 characters are skipped: they would mask ordinary words.
 */
export function createRedactor(secrets: Iterable<string>): (text: string) => string {
  const needles = new Set<string>()
  for (const s of secrets) {
    // one that was pasted with its line end is printed without it
    const secret = s.trim()
    if (REFERENCE.test(secret)) continue
    for (const part of [secret, ...parts(secret)])
      if (part.length >= 4) for (const form of forms(part)) needles.add(form)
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
 * Where what to hide begins in the login of an address: after a name and `:`, unless digits and then a path follow,
 * which are its port; or on the web, where a name stands alone, before it, as that is a token.
 */
const LOGIN = /:\/\/[^/?#:[]*:(?!\d{1,5}[/?])|https?:\/\/(?=[^/?#@:[]+@)/i

/**
 * Hides what a URL in a message can carry for access, of any scheme: the password or the token before the host, and the
 * query string, where registries put the signatures of their download links (e.g. `X-Amz-Signature`). Docker's pull
 * errors quote the URLs they failed on, and an app the address of its database. The scheme, host and path stay, so the
 * message still says what failed.
 *
 * A program quotes an address most often when it could not read it, as its password has a character in it that should
 * have been encoded (`pa/ss#1@db`). So a login goes on until the last `@` of the address, which ends at a space, a quote
 * or the next one; its query has all that follows, another address too. On the web a path often has an `@` as well
 * (`/@scope/pkg`): there the last one before the path counts, if there is one. Every character is read once: a long text
 * must not hold up the server.
 */
export function redactUrls(text: string): string {
  return text.replace(/(?:https?)?:\/\/(?:(?!(?:https?)?:\/\/)[^\s"'?])+(?:\?[^\s"']*)?/gi, (address) => {
    const web = /^https?:\/\/[^/?#]*@/i.exec(address)
    const at = web ? web[0].length - 1 : address.lastIndexOf('@')
    const login = LOGIN.exec(address.slice(0, at + 1))
    const safe = login
      ? `${address.slice(0, login.index)}${login[0]}${REDACTED}${address.slice(at)}`
      : address
    return safe.replace(/\?[^#]+/g, `?${REDACTED}`)
  })
}
