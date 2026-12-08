import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Settings } from '#/db/settings.ts'
import type { Db } from '#/db/sqlite.ts'

const PREFIX = 'v1.'

/** AES-256-GCM for values stored in the DB: variables, DNS tokens, the GitHub token. */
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

/** Reads the master key file; null when there is none. */
export function loadMasterKey(file: string): Buffer | null {
  if (!existsSync(file)) return null
  const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64')
  if (key.length !== 32) throw new Error(`${file} does not contain a 32-byte base64 key`)
  return key
}

/** Writes a new random master key (mode 0600). Never replaces an existing file. */
export function createMasterKey(file: string): Buffer {
  mkdirSync(dirname(file), { recursive: true })
  const key = randomBytes(32)
  writeFileSync(file, `${key.toString('base64')}\n`, { mode: 0o600, flag: 'wx' })
  chmodSync(file, 0o600)
  return key
}

/** The master key file is missing or does not belong to the database: the panel must not start. */
export class MasterKeyError extends Error {
  override name = 'MasterKeyError'
}

const KEY_CHECK = 'space-station master key check'
const RESTORE_HINT =
  'Put back the master.key that belongs to this database (see Troubleshooting in docs/server-setup.md).'

/** Any value sealed in the database, for a database from before settings.keyCheck. */
function storedSealedValue(db: Db): string | null {
  const vars = (table: string, column: string, path: string) =>
    `SELECT json_extract(j.value, '$.value') FROM ${table} t, json_each(t.${column}, '${path}') j WHERE t.${column} IS NOT NULL`
  const row = db.get<{ v: string }>(
    `SELECT v FROM (
       SELECT json_extract(value, '$') AS v FROM settings WHERE key = 'githubToken'
       UNION ALL SELECT token FROM dns_credentials
       UNION ALL SELECT env FROM deployments WHERE env IS NOT NULL
       UNION ALL ${vars('projects', 'shared_vars', '$')}
       UNION ALL ${vars('projects', 'shared_vars_draft', '$')}
       UNION ALL ${vars('services', 'spec', '$.variables')}
       UNION ALL ${vars('services', 'draft', '$.variables')}
       UNION ALL ${vars('deployments', 'spec', '$.variables')}
     ) WHERE v GLOB '${PREFIX}*' LIMIT 1`,
  )
  return row?.v ?? null
}

/**
 * The SecretBox for this database. It refuses to start rather than ever seal with a second key, which would leave
 * values that no single key opens:
 * - the key file is only created while the database holds no sealed value (a first run);
 * - the key must open settings.keyCheck or, on an install from before that check, a value already sealed in it.
 * The check is written once the key is known to belong to the database.
 */
export function openSecretBox(
  file: string,
  db: Db,
  settings: Settings,
): { box: SecretBox; created: boolean } {
  const check = settings.get('keyCheck')
  const probe = check ?? storedSealedValue(db)
  let key = loadMasterKey(file)
  const created = !key
  if (!key) {
    if (probe)
      throw new MasterKeyError(
        `The master key ${file} is missing, but this database holds values encrypted with it. ${RESTORE_HINT}`,
      )
    key = createMasterKey(file)
  }
  const box = new SecretBox(key)
  if (probe) {
    try {
      box.open(probe)
    } catch {
      throw new MasterKeyError(
        `The master key ${file} does not belong to this database: it cannot decrypt the values stored in it. ${RESTORE_HINT}`,
      )
    }
  }
  if (!check) settings.set('keyCheck', box.seal(KEY_CHECK))
  return { box, created }
}
