import * as crypto from 'node:crypto'

/**
 * Password hashing in PHC string format: argon2id via node:crypto when available (Node ≥ 24.7), scrypt otherwise.
 * Verification picks the algorithm from the stored hash, so a later switch keeps old hashes working.
 */

const ARGON = { memory: 65_536, passes: 3, parallelism: 4, tagLength: 32 }
const SCRYPT = { ln: 15, r: 8, p: 1, keylen: 32 }

type Argon2Fn = (
  algorithm: 'argon2id',
  params: {
    message: Buffer
    nonce: Buffer
    parallelism: number
    tagLength: number
    memory: number
    passes: number
  },
  cb: (err: Error | null, key: Buffer) => void,
) => void

const argon2 = (crypto as unknown as { argon2?: Argon2Fn }).argon2

const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '')
const unb64 = (s: string) => Buffer.from(s, 'base64')

function argon2id(message: Buffer, nonce: Buffer, p: typeof ARGON): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (!argon2) return reject(new Error('argon2 unavailable'))
    argon2('argon2id', { message, nonce, ...p }, (err, key) => (err ? reject(err) : resolve(key)))
  })
}

function scrypt(
  password: Buffer,
  salt: Buffer,
  ln: number,
  r: number,
  p: number,
  keylen: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, keylen, { N: 2 ** ln, r, p, maxmem: 256 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  )
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16)
  const message = Buffer.from(password.normalize('NFC'), 'utf8')
  if (argon2) {
    const hash = await argon2id(message, salt, ARGON)
    return `$argon2id$v=19$m=${ARGON.memory},t=${ARGON.passes},p=${ARGON.parallelism}$${b64(salt)}$${b64(hash)}`
  }
  const hash = await scrypt(message, salt, SCRYPT.ln, SCRYPT.r, SCRYPT.p, SCRYPT.keylen)
  return `$scrypt$ln=${SCRYPT.ln},r=${SCRYPT.r},p=${SCRYPT.p}$${b64(salt)}$${b64(hash)}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$')
  const message = Buffer.from(password.normalize('NFC'), 'utf8')
  try {
    if (parts[1] === 'argon2id' && parts.length === 6) {
      const params = Object.fromEntries((parts[3] ?? '').split(',').map((kv) => kv.split('='))) as Record<
        string,
        string
      >
      const expected = unb64(parts[5] ?? '')
      const actual = await argon2id(message, unb64(parts[4] ?? ''), {
        memory: Number(params.m),
        passes: Number(params.t),
        parallelism: Number(params.p),
        tagLength: expected.length,
      })
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
    }
    if (parts[1] === 'scrypt' && parts.length === 5) {
      const params = Object.fromEntries((parts[2] ?? '').split(',').map((kv) => kv.split('='))) as Record<
        string,
        string
      >
      const expected = unb64(parts[4] ?? '')
      const actual = await scrypt(
        message,
        unb64(parts[3] ?? ''),
        Number(params.ln),
        Number(params.r),
        Number(params.p),
        expected.length,
      )
      return crypto.timingSafeEqual(actual, expected)
    }
  } catch {
    return false
  }
  return false
}

/** A hash to verify against when the user does not exist, so timing does not reveal valid usernames. */
let dummyHash: Promise<string> | undefined
export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(crypto.randomBytes(16).toString('hex'))
  return dummyHash
}
