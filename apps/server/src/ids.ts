import { randomBytes } from 'node:crypto'

/** Short random ids, URL-safe. 15 bytes = 120 bits. */
export function newId(): string {
  return randomBytes(15).toString('base64url')
}
