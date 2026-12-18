/**
 * Whether a variable's name says it holds a secret. The variables editors start a new variable of such a name as a
 * secret, and an import (apps/server/src/import) marks the variables it brings in by it.
 */

/** A word that is a secret's anywhere in it: DB_PASSWORD, CLIENTSECRET, GCP_CREDENTIALS. */
const SECRET_IN_WORD = /PASSWORD|PASSWD|PASSPHRASE|SECRET|CREDENTIAL/
/** Whole words that are a secret's: TOKEN only at a word's end, as TOKENIZERS_PARALLELISM is a setting. */
const SECRET_WORD = /^(PASS|PWD|SALT|CREDS|APIKEY|PRIVATEKEY|\w*TOKENS?)$/
/** The last word of a name that says where a secret is, not what it is: POSTGRES_PASSWORD_FILE, TOKEN_URL. */
const LOCATION_WORD = new Set(['FILE', 'PATH', 'DIR', 'URL'])
/** After KEY: the key's id, not the key (AWS_ACCESS_KEY_ID). */
const NOT_THE_KEY = new Set(['ID', 'NAME'])

/** A name's words, upper-cased: split at `_ - .` and where a lower-case letter or a digit meets a capital (apiKey). */
function nameWords(key: string): string[] {
  return key
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .split(/[^A-Z\d]+/)
    .filter(Boolean)
}

/**
 * Whether a name usually holds a password, a token or a key: a new variable of such a name starts as a secret, in
 * the raw view and in the variable dialog, where the Secret switch follows the name until the user sets it. KEY
 * counts unless it is a public key's or its id; PWD alone is the shell's working directory.
 */
export function looksSecret(key: string): boolean {
  const words = nameWords(key)
  if (words.length > 1 && LOCATION_WORD.has(words.at(-1) ?? '')) return false
  if (key === 'PWD') return false
  return words.some((word, i) => {
    if (SECRET_IN_WORD.test(word) || SECRET_WORD.test(word)) return true
    if (word !== 'KEY' && word !== 'KEYS') return false
    const before = words[i - 1]
    const after = words[i + 1]
    return before !== 'PUBLIC' && before !== 'PUB' && !(after && NOT_THE_KEY.has(after))
  })
}
