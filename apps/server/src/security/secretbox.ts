import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { syncPath } from '#/db/migrate.ts'
import type { Settings } from '#/db/settings.ts'

const PREFIX = 'v1.'

/** AES-256-GCM for values stored in the DB: variables, DNS tokens, the GitHub token, the channels' tokens. */
export class SecretBox {
  readonly #key: Buffer

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('The master key must be 32 bytes')
    this.#key = key
  }

  seal(plain: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv)
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return `${PREFIX}${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`
  }

  open(sealed: string): string {
    if (!sealed.startsWith(PREFIX)) throw new Error('Not a sealed value')
    const [iv, tag, ct] = sealed.slice(PREFIX.length).split('.')
    if (iv === undefined || tag === undefined || ct === undefined) throw new Error('Malformed sealed value')
    const decipher = createDecipheriv('aes-256-gcm', this.#key, Buffer.from(iv, 'base64url'))
    decipher.setAuthTag(Buffer.from(tag, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8')
  }

  isSealed(value: string): boolean {
    return value.startsWith(PREFIX)
  }
}

/** Reads the master key file; null when there is none, 'damaged' when it holds no 32-byte base64 key. */
export function loadMasterKey(file: string): Buffer | 'damaged' | null {
  if (!existsSync(file)) return null
  const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64')
  return key.length === 32 ? key : 'damaged'
}

/**
 * Writes a new random master key (mode 0600). Never replaces an existing file. It is on the disk before this returns:
 * the caller seals values with it next, and a power loss must not leave them without their key.
 */
export function createMasterKey(file: string): Buffer {
  mkdirSync(dirname(file), { recursive: true })
  const key = randomBytes(32)
  writeFileSync(file, `${key.toString('base64')}\n`, { mode: 0o600, flag: 'wx' })
  chmodSync(file, 0o600)
  syncPath(file)
  try {
    syncPath(dirname(file))
  } catch {
    // a file system that cannot sync a folder: the key is written, only its name may not survive a power loss
  }
  return key
}

/** The master key file is missing, damaged or does not belong to the database: the panel must not start. */
export class MasterKeyError extends Error {
  override name = 'MasterKeyError'
}

const KEY_CHECK = 'space-station master key check'
const RESTORE_HINT =
  'Put back the master.key that belongs to this database (see Troubleshooting in docs/server-setup.md).'

/**
 * The SecretBox for this database. It refuses to start rather than ever seal with a second key, which would leave
 * values that no single key opens:
 * - the key file is only created while the database has no settings.keyCheck (a first run), and the check is sealed
 *   with it then, before any other value;
 * - a key file that is there must hold a key, and open the check. A damaged one is never replaced here, not even while
 *   nothing was sealed with it (a first start cut short): the file could be a key put at the wrong place.
 */
export function openSecretBox(file: string, settings: Settings): { box: SecretBox; created: boolean } {
  const check = settings.get('keyCheck')
  let key = loadMasterKey(file)
  if (key === 'damaged')
    throw new MasterKeyError(
      `The master key ${file} is damaged: it does not contain a 32-byte base64 key. ${
        check
          ? RESTORE_HINT
          : 'This database has nothing encrypted with it yet. If you have the right key, put it in this file; otherwise move the file away, and the next start creates a new key.'
      }`,
    )
  const created = !key
  if (!key) {
    if (check)
      throw new MasterKeyError(
        `The master key ${file} is missing, but this database holds values encrypted with it. ${RESTORE_HINT}`,
      )
    key = createMasterKey(file)
  }
  const box = new SecretBox(key)
  if (check) {
    try {
      box.open(check)
    } catch {
      throw new MasterKeyError(
        `The master key ${file} does not belong to this database: it cannot decrypt the values stored in it. ${RESTORE_HINT}`,
      )
    }
  }
  if (!check) settings.set('keyCheck', box.seal(KEY_CHECK))
  return { box, created }
}
